import { withLogContext } from '../common/logger';
import { RetentionService } from './retention.service';
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Worker } from 'bullmq';
import { writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';

/** Touched by the worker's liveness check; docker-compose's worker healthcheck reads its age. */
export const LIVENESS_FILE = join(tmpdir(), 'clinic-sync-worker-alive');
import { env } from '../common/env';
import { PrismaService } from '../common/prisma.service';
import { RedisService } from '../common/redis.service';
import { ReconciliationService } from '../reconciliation/reconciliation.service';
import { JobsService } from './jobs.service';
import { localDate } from './classify';
import { PollingService } from './polling.service';
import { QueueService, SCHEDULER_QUEUE, SYNC_QUEUE } from './queue.service';
import { WafeqMonitorService } from './wafeq-monitor.service';
import { InventoryService } from './inventory.service';

/**
 * Starts the BullMQ workers and registers the repeatable schedules:
 *   sweep      every minute   (lost queue entries, stuck jobs, old dependency waits)
 *   poll       every 5 min    (each tenant polled at its own interval, default 60 min)
 *   monitor    every 2 hours  (Wafeq read-back drift checks)
 *   reconcile  hourly; each clinic reconciles its previous day once its own clock passes 02:00
 *   inventory  hourly; each clinic's closed days of stock movements become Wafeq journals
 *   retention  daily 00:15 UTC (data minimisation; the hour doesn't matter to any clinic)
 *
 * Schedules run in UTC: no clinic's timezone is special, whatever country it is in.
 */
export const RECONCILE_LOCAL_HOUR = 2;

function localHour(now: Date, timezone: string): number {
  return Number(new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', hourCycle: 'h23' }).format(now));
}

/**
 * The day a clinic should reconcile now, or null when nothing is due. Once the clinic's local time
 * is past RECONCILE_LOCAL_HOUR, its local "yesterday" is due unless it was already reconciled.
 * Checked hourly, so a run missed while the workers were down is caught up on the next tick.
 */
export function reconcileDue(now: Date, timezone: string, lastDone: string | null): string | null {
  const today = localDate(now.toISOString(), timezone);
  if (!today || localHour(now, timezone) < RECONCILE_LOCAL_HOUR) return null;
  const yesterday = new Date(Date.parse(today + 'T00:00:00Z') - 86_400_000).toISOString().slice(0, 10);
  return lastDone && lastDone >= yesterday ? null : yesterday;
}
@Injectable()
export class WorkerService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('Worker');
  private workers: Worker[] = [];

  constructor(
    private readonly redis: RedisService,
    private readonly queues: QueueService,
    private readonly jobs: JobsService,
    private readonly polling: PollingService,
    private readonly monitor: WafeqMonitorService,
    private readonly recon: ReconciliationService,
    private readonly prisma: PrismaService,
    private readonly retention: RetentionService,
    private readonly inventory: InventoryService,
  ) {}

  private liveness?: NodeJS.Timeout;

  async onApplicationBootstrap() {
    if (env().RUN_WORKERS === 'true') {
      this.startSyncWorker();
      this.startLiveness();
    }
    if (env().RUN_SCHEDULERS === 'true') await this.startSchedulers();
  }

  /**
   * Liveness for a process that serves no HTTP. Every 30 s: Redis and MySQL must answer within 10 s
   * and the queue worker must be running. Each success touches LIVENESS_FILE (the container
   * healthcheck reads its age). After 5 minutes without one the process exits, so Docker's restart
   * policy starts a fresh worker instead of a hung one sitting there unnoticed.
   */
  private startLiveness() {
    let lastOk = Date.now();
    const check = async () => {
      const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out after 10 s')), 10_000).unref());
      try {
        await Promise.race([Promise.all([this.redis.client.ping(), this.prisma.$queryRaw`SELECT 1`]), timeout]);
        if (!this.workers.every((w) => w.isRunning())) throw new Error('queue worker stopped');
        lastOk = Date.now();
        await writeFile(LIVENESS_FILE, String(lastOk)).catch(() => undefined);
      } catch (e) {
        const down = Math.round((Date.now() - lastOk) / 1000);
        this.log.error({ msg: `Worker liveness check failed (${down} s since the last good one): ${(e as Error).message}` });
        if (Date.now() - lastOk > 5 * 60_000) {
          this.log.error({ msg: 'Worker stuck for 5 minutes: exiting so it is restarted' });
          process.exit(1);
        }
      }
    };
    void check();
    this.liveness = setInterval(() => void check(), 30_000);
    this.liveness.unref();
  }

  startSyncWorker() {
    const w = new Worker(
      SYNC_QUEUE,
      async (job) => {
        await this.jobs.process(job.data.syncJobId as string);
      },
      { connection: this.redis.duplicate({ blocking: true }), concurrency: env().WORKER_CONCURRENCY },
    );
    w.on('failed', (job, err) => this.log.error({ msg: `Queue entry ${job?.id} crashed`, err, jobId: job?.data?.syncJobId }));
    w.on('error', (err) => this.log.error({ msg: 'Sync worker error (Redis?)', err }));
    w.on('stalled', (id) => this.log.warn({ msg: `Queue entry ${id} stalled (worker died mid-job); BullMQ re-delivers it` }));
    this.workers.push(w);
    this.log.log(`Sync worker started (concurrency ${env().WORKER_CONCURRENCY})`);
  }

  async startSchedulers() {
    const q = this.queues.scheduler;
    // Finished runs are pruned: without this every run (the sweep alone runs 1,440 times a day) left
    // its job record in Redis for good.
    const keep = { removeOnComplete: { count: 50 }, removeOnFail: { count: 200 } };
    await q.upsertJobScheduler('sweep', { every: 60_000 }, { name: 'sweep', opts: keep });
    await q.upsertJobScheduler('poll', { every: 5 * 60_000 }, { name: 'poll', opts: keep });
    await q.upsertJobScheduler('monitor', { every: 2 * 3600_000 }, { name: 'monitor', opts: keep });
    await q.upsertJobScheduler('reconcile', { pattern: '30 * * * *', tz: 'UTC' }, { name: 'reconcile', opts: keep });
    await q.upsertJobScheduler('inventory', { pattern: '45 * * * *', tz: 'UTC' }, { name: 'inventory', opts: keep });
    await q.upsertJobScheduler('retention', { pattern: '15 0 * * *', tz: 'UTC' }, { name: 'retention', opts: keep });
    const w = new Worker(
      SCHEDULER_QUEUE,
      async (job) => {
        switch (job.name) {
          case 'sweep':
            return this.jobs.sweep();
          case 'poll': {
            // Logged every run, also when nothing is due, so "is the scheduler running?" has an answer.
            const due = await this.polling.dueTenants();
            this.log.log({ msg: `Scheduled poll: ${due.length} clinic(s) due`, task: 'poll', due: due.length });
            for (const t of due) await this.safe(`poll ${t}`, () => this.polling.pollTenant(t));
            return;
          }
          case 'monitor':
            for (const t of await this.activeTenants()) await this.safe(`monitor ${t}`, () => this.monitor.checkTenant(t));
            return;
          case 'retention':
            return this.safe('retention', () => this.retention.run());
          case 'inventory': {
            const ts = await this.prisma.tenant.findMany({ where: { id: { in: await this.activeTenants() }, settings: { syncInventory: true } }, select: { id: true } });
            for (const t of ts) await this.safe(`inventory ${t.id}`, () => this.inventory.postClosedDays(t.id));
            return;
          }
          case 'reconcile': {
            // "Yesterday" in each clinic's own timezone, once that clinic's day has closed.
            const ts = await this.prisma.tenant.findMany({ where: { id: { in: await this.activeTenants() } }, select: { id: true, timezone: true } });
            for (const t of ts) {
              const key = `recon:done:${t.id}`;
              const day = reconcileDue(new Date(), t.timezone, await this.redis.client.get(key));
              if (!day) continue;
              await this.safe(`reconcile ${t.id}`, async () => {
                await this.recon.run(t.id, day);
                await this.redis.client.set(key, day, 'EX', 7 * 86_400);
              });
            }
            return;
          }
        }
      },
      { connection: this.redis.duplicate({ blocking: true }), concurrency: 1 },
    );
    w.on('error', (err) => this.log.error({ msg: 'Scheduler worker error (Redis?)', err }));
    this.workers.push(w);
    this.log.log('Schedulers registered');
  }

  /** One tenant's failure must not stop the loop for the others. */
  private async safe(label: string, fn: () => Promise<unknown>) {
    const [task, tenantId] = label.split(' ');
    const started = Date.now();
    return withLogContext({ task, ...(tenantId ? { tenantId } : {}) }, async () => {
      try {
        await fn();
        this.log.debug({ msg: `${label} done`, durationMs: Date.now() - started });
      } catch (e) {
        this.log.error({ msg: `${label} failed`, err: e as Error, durationMs: Date.now() - started });
      }
    });
  }

  private async activeTenants() {
    const ts = await this.prisma.tenant.findMany({ where: { status: 'ACTIVE', settings: { syncEnabled: true }, wafeq: { status: 'CONNECTED' } }, select: { id: true } });
    return ts.map((t) => t.id);
  }

  async onModuleDestroy() {
    if (this.liveness) clearInterval(this.liveness);
    await Promise.allSettled(this.workers.map((w) => w.close()));
  }
}
