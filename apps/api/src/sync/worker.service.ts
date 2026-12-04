import { withLogContext } from '../common/logger';
import { RetentionService } from './retention.service';
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { Worker } from 'bullmq';
import { env } from '../common/env';
import { PrismaService } from '../common/prisma.service';
import { RedisService } from '../common/redis.service';
import { ReconciliationService } from '../reconciliation/reconciliation.service';
import { JobsService } from './jobs.service';
import { localDate } from './classify';
import { PollingService } from './polling.service';
import { QueueService, SCHEDULER_QUEUE, SYNC_QUEUE } from './queue.service';
import { WafeqMonitorService } from './wafeq-monitor.service';

/**
 * Starts the BullMQ workers and registers the repeatable schedules:
 *   sweep      every minute   (lost queue entries, stuck jobs, old dependency waits)
 *   poll       every 5 min    (each tenant polled at its own interval, default 60 min)
 *   monitor    every 2 hours  (Wafeq read-back drift checks)
 *   reconcile  daily 02:30 Asia/Dubai (yesterday's control totals)
 */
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
  ) {}

  async onApplicationBootstrap() {
    if (env().RUN_WORKERS === 'true') this.startSyncWorker();
    if (env().RUN_SCHEDULERS === 'true') await this.startSchedulers();
  }

  startSyncWorker() {
    const w = new Worker(
      SYNC_QUEUE,
      async (job) => {
        await this.jobs.process(job.data.syncJobId as string);
      },
      { connection: this.redis.duplicate(), concurrency: env().WORKER_CONCURRENCY },
    );
    w.on('failed', (job, err) => this.log.error({ msg: `Queue entry ${job?.id} crashed`, err, jobId: job?.data?.syncJobId }));
    w.on('error', (err) => this.log.error({ msg: 'Sync worker error (Redis?)', err }));
    w.on('stalled', (id) => this.log.warn({ msg: `Queue entry ${id} stalled (worker died mid-job); BullMQ re-delivers it` }));
    this.workers.push(w);
    this.log.log(`Sync worker started (concurrency ${env().WORKER_CONCURRENCY})`);
  }

  async startSchedulers() {
    const q = this.queues.scheduler;
    await q.upsertJobScheduler('sweep', { every: 60_000 }, { name: 'sweep' });
    await q.upsertJobScheduler('poll', { every: 5 * 60_000 }, { name: 'poll' });
    await q.upsertJobScheduler('monitor', { every: 2 * 3600_000 }, { name: 'monitor' });
    await q.upsertJobScheduler('reconcile', { pattern: '30 2 * * *', tz: 'Asia/Dubai' }, { name: 'reconcile' });
    await q.upsertJobScheduler('retention', { pattern: '15 4 * * *', tz: 'Asia/Dubai' }, { name: 'retention' });
    const w = new Worker(
      SCHEDULER_QUEUE,
      async (job) => {
        switch (job.name) {
          case 'sweep':
            return this.jobs.sweep();
          case 'poll':
            for (const t of await this.polling.dueTenants()) await this.safe(`poll ${t}`, () => this.polling.pollTenant(t));
            return;
          case 'monitor':
            for (const t of await this.activeTenants()) await this.safe(`monitor ${t}`, () => this.monitor.checkTenant(t));
            return;
          case 'retention':
            return this.safe('retention', () => this.retention.run());
          case 'reconcile': {
            // "Yesterday" in each clinic's own timezone (the job runs at 02:30 Dubai, still the previous day in UTC).
            const ts = await this.prisma.tenant.findMany({ where: { id: { in: await this.activeTenants() } }, select: { id: true, timezone: true } });
            for (const t of ts) {
              const today = localDate(new Date().toISOString(), t.timezone)!;
              const y = new Date(Date.parse(today + 'T00:00:00Z') - 86_400_000).toISOString().slice(0, 10);
              await this.safe(`reconcile ${t.id}`, () => this.recon.run(t.id, y));
            }
            return;
          }
        }
      },
      { connection: this.redis.duplicate(), concurrency: 1 },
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
    await Promise.allSettled(this.workers.map((w) => w.close()));
  }
}
