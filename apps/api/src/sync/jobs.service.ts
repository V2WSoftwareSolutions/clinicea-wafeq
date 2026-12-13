import { withLogContext } from '../common/logger';
import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Actor, AuditService } from '../audit/audit.service';
import { env } from '../common/env';
import { asSyncError, DependencyError, NotCaughtUpError, SyncError } from '../common/errors';
import { toFils } from '../common/money';
import { PrismaService, SyncJob } from '../common/prisma.service';
import { RedisService } from '../common/redis.service';
import { redact } from '../common/redact';
import { ConnectionsService } from '../integrations/connections.service';
import { backlogPriority, QueueService } from './queue.service';
import { SyncContext } from './sync-context';
import { PurchaseEngine } from './purchase-engine.service';
import { SyncEngine } from './sync-engine.service';

type Entity = 'BILL' | 'PAYMENT' | 'DELETED_BILL' | 'VOUCHER';
type Trigger = 'WEBHOOK' | 'POLL' | 'MANUAL' | 'DEPENDENCY';

const MAX_DEPENDENCY_WAITS = 3;
/** Clinicea lagging its own webhook: read again after 30 s, 60 s, 90 s... (about 7.5 min in all), then leave it to the poll. */
const MAX_CATCH_UP_WAITS = 5;
const CATCH_UP_WAIT_MS = 30_000;
/** A RUNNING job's worker refreshes heartbeatAt this often. */
export const HEARTBEAT_MS = 30_000;
/** No heartbeat for this long (4 missed beats) means the worker died and the job can run again. */
export const STALE_HEARTBEAT_MS = 2 * 60_000;

@Injectable()
export class JobsService {
  private readonly log = new Logger('Jobs');

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly engine: SyncEngine,
    private readonly purchases: PurchaseEngine,
    private readonly connections: ConnectionsService,
    private readonly redis: RedisService,
    private readonly audit: AuditService,
  ) {}

  /**
   * One live job per Clinicea record (unique activeLock). A second trigger while a job is live
   * marks it to run once more after it finishes, instead of creating a duplicate.
   */
  async enqueue(tenantId: string, entity: Entity, cliniceaId: string, trigger: Trigger, opts: { reference?: string; context?: Record<string, unknown>; delayMs?: number } = {}, depth = 0): Promise<{ job: SyncJob; created: boolean }> {
    try {
      const job = await this.prisma.syncJob.create({
        data: { tenantId, entity, cliniceaId, trigger, reference: opts.reference, context: (opts.context ?? {}) as object, ...(opts.delayMs ? { nextRunAt: new Date(Date.now() + opts.delayMs) } : {}) },
      });
      await this.wake(job.id, tenantId, job.nextRunAt);
      return { job, created: true };
    } catch (e) {
      if (!String((e as Error).message).match(/Unique constraint|P2002|Duplicate entry/i)) throw e;
      const live = await this.prisma.syncJob.findFirst({ where: { tenantId, entity, cliniceaId, activeLock: '1' } });
      // The live job finished between the insert and this read: try once more (bounded).
      if (!live) {
        if (depth >= 3) throw new Error(`Could not queue ${entity} ${cliniceaId}: it keeps changing; the next poll will pick it up`);
        return this.enqueue(tenantId, entity, cliniceaId, trigger, opts, depth + 1);
      }
      const merged = { ...((live.context as object) ?? {}), ...(opts.context ?? {}) } as object;
      await this.prisma.syncJob.update({ where: { id: live.id }, data: { rerun: live.status === 'RUNNING' ? true : live.rerun, context: merged } });
      return { job: live, created: false };
    }
  }

  /** Called by the BullMQ worker. Every log line inside carries the job's IDs. */
  async process(syncJobId: string): Promise<void> {
    const job = await this.loadJob(syncJobId);
    if (!job || job.status !== 'PENDING') return;
    return withLogContext({ jobId: job.id, tenantId: job.tenantId, entity: job.entity, cliniceaId: job.cliniceaId, reference: job.reference ?? undefined, attempt: job.attempts + 1 }, () => this.processJob(job));
  }

  private async processJob(job: NonNullable<Awaited<ReturnType<JobsService['loadJob']>>>): Promise<void> {
    if (job.nextRunAt.getTime() > Date.now() + 1000) {
      await this.wake(job.id, job.tenantId, job.nextRunAt, 'early');
      return;
    }

    const tenant = job.tenant;
    if (tenant.status !== 'ACTIVE' || !tenant.settings?.syncEnabled) {
      return this.defer(job.id, job.tenantId, job.attempts, 15 * 60_000, 'TENANT_PAUSED', 'Tenant is paused or sync is switched off');
    }
    const paused = await this.redis.client.pttl(`circuit:${job.tenantId}`);
    if (paused > 0) return this.defer(job.id, job.tenantId, job.attempts, paused, 'CIRCUIT_OPEN', 'Paused after repeated failures; resumes automatically');
    const conns = await this.prisma.$transaction([
      this.prisma.cliniceaConnection.findUnique({ where: { tenantId: job.tenantId } }),
      this.prisma.wafeqConnection.findUnique({ where: { tenantId: job.tenantId } }),
    ]);
    if (conns.some((c) => !c || c.status !== 'CONNECTED')) {
      return this.defer(job.id, job.tenantId, job.attempts, 15 * 60_000, 'CONNECTION_ERROR', 'A connection needs attention (test it on the tenant page)');
    }

    const claimed = await this.prisma.syncJob.updateMany({ where: { id: job.id, status: 'PENDING' }, data: { status: 'RUNNING', attempts: { increment: 1 }, heartbeatAt: new Date() } });
    if (claimed.count === 0) return;

    const heartbeat = this.startHeartbeat(job.id);
    try {
      await this.runClaimed(job);
    } finally {
      clearInterval(heartbeat);
    }
  }

  /**
   * Keeps heartbeatAt fresh while the job runs, so the sweeper can tell a slow job (still beating)
   * from one whose worker died (silent), and never hands a live job to a second worker.
   */
  private startHeartbeat(jobId: string): NodeJS.Timeout {
    const timer = setInterval(() => {
      this.prisma.syncJob
        .updateMany({ where: { id: jobId, status: 'RUNNING' }, data: { heartbeatAt: new Date() } })
        .then((r) => {
          if (r.count === 0) this.log.warn({ msg: 'Heartbeat found the job no longer RUNNING (recovered by the sweeper?)', jobId });
        })
        .catch((e) => this.log.warn({ msg: `Heartbeat failed: ${(e as Error).message}`, jobId }));
    }, HEARTBEAT_MS);
    timer.unref();
    return timer;
  }

  private async runClaimed(job: NonNullable<Awaited<ReturnType<JobsService['loadJob']>>>): Promise<void> {
    const started = Date.now();
    const ctx: Pick<SyncContext, 'steps' | 'warnings'> & Partial<SyncContext> = { steps: [], warnings: [] };
    let done: { summary: string; rerun: boolean; context: unknown } | null = null;
    try {
      Object.assign(ctx, await this.buildContext(job.tenantId, (job.context as Record<string, unknown>) ?? {}));
      const outcome =
        job.entity === 'BILL'
          ? await this.engine.runBill(ctx as SyncContext, job.cliniceaId)
          : job.entity === 'VOUCHER'
            ? await this.purchases.runVoucher(ctx as SyncContext, job.cliniceaId)
          : job.entity === 'DELETED_BILL'
            ? await this.engine.runDeleteEvent(ctx as SyncContext, job.cliniceaId)
            : await this.engine.runPayment(ctx as SyncContext, job.cliniceaId);

      await this.prisma.syncAttempt.create({ data: { jobId: job.id, outcome: outcome.status, durationMs: Date.now() - started, steps: redact(ctx.steps) as object } });
      const after = await this.prisma.syncJob.update({
        where: { id: job.id },
        data: {
          status: outcome.status,
          activeLock: null,
          finishedAt: new Date(),
          heartbeatAt: null,
          reference: outcome.reference ?? job.reference,
          wafeqRef: outcome.wafeqRef,
          result: { summary: outcome.summary },
          warnings: ctx.warnings.length ? ctx.warnings : undefined,
          errorClass: null,
          errorCode: null,
          lastError: null,
        },
      });
      this.log.log({ msg: `${job.entity} ${job.reference ?? job.cliniceaId}: ${outcome.status}`, outcome: outcome.status, wafeqRef: outcome.wafeqRef, durationMs: Date.now() - started, warnings: ctx.warnings.length || undefined });
      done = { summary: outcome.summary, rerun: after.rerun, context: after.context };
    } catch (raw) {
      const err = asSyncError(raw);
      const lastStep = ctx.steps[ctx.steps.length - 1]?.action;
      const fields = { msg: `${job.entity} ${job.reference ?? job.cliniceaId} failed: ${err.code}`, errorClass: err.errorClass, errorCode: err.code, error: err.message, lastStep, durationMs: Date.now() - started };
      if (err.code === 'UNEXPECTED') this.log.error({ ...fields, err: raw instanceof Error ? raw : undefined }); // a bug: full stack
      else if (err.retryable || err.errorClass === 'DEPENDENCY') this.log.warn(fields);
      else this.log.error(fields);
      await this.prisma.syncAttempt.create({
        data: {
          jobId: job.id,
          outcome: err.errorClass,
          durationMs: Date.now() - started,
          steps: redact(ctx.steps) as object,
          error: redact(`${err.code}: ${err.message}${err.code === 'UNEXPECTED' && raw instanceof Error && raw.stack ? '\n' + raw.stack.split('\n').slice(1, 12).join('\n') : ''}`),
        },
      });
      await this.onError(job.id, job.tenantId, job.attempts + 1, job.maxAttempts, (job.context as Record<string, unknown>) ?? {}, err, ctx.warnings);
    }
    if (!done) return;
    // Housekeeping after success, outside the try above: the document is already in Wafeq and the job
    // is finished, so a hiccup here must never re-open the job (and re-run it) as if the sync failed.
    try {
      await this.redis.client.del(`failures:${job.tenantId}`);
      await this.closeSuperseded(job.id, job.tenantId, job.entity, job.cliniceaId, done.summary);
      await this.releaseDependents(job.tenantId, job.entity, job.cliniceaId);
      // A change arrived while this ran: run again with the context as it is NOW (merged by the trigger),
      // not the one loaded at the start, so the newer payload/hints are used.
      if (done.rerun) await this.enqueue(job.tenantId, job.entity, job.cliniceaId, 'DEPENDENCY', { reference: job.reference ?? undefined, context: (done.context as Record<string, unknown>) ?? undefined });
    } catch (e) {
      // The sweeper releases dependents and re-queues lost work; this only delays them.
      this.log.error({ msg: `Clean-up after a successful sync failed: ${(e as Error).message}`, jobId: job.id });
    }
  }

  private async onError(jobId: string, tenantId: string, attempt: number, maxAttempts: number, loaded: Record<string, unknown>, err: SyncError, warnings: string[]) {
    // A trigger may have merged newer hints into the row while this ran: keep them (never write back the
    // context as it was loaded at the start).
    const fresh = await this.prisma.syncJob.findUnique({ where: { id: jobId }, select: { context: true } }).catch(() => null);
    const context = { ...loaded, ...((fresh?.context as Record<string, unknown> | null) ?? {}) };
    const base = { errorClass: err.errorClass, errorCode: err.code, lastError: err.message, warnings: warnings.length ? warnings : undefined, result: err.details ? ({ details: redact(err.details) } as object) : undefined };

    if (err instanceof DependencyError) {
      const waits = Number(context.dependencyWaits ?? 0) + 1;
      if (waits > MAX_DEPENDENCY_WAITS) {
        await this.finish(jobId, 'FAILED', { ...base, errorClass: 'BUSINESS', lastError: `${err.message}, and it still isn't there after ${MAX_DEPENDENCY_WAITS} tries` });
        return;
      }
      const dep = err.dependency;
      await this.prisma.syncJob.update({
        where: { id: jobId },
        data: { ...base, status: 'WAITING_DEPENDENCY', dependsOn: `${dep.entity}:${dep.cliniceaId}`, attempts: { decrement: 1 }, context: { ...context, dependencyWaits: waits } as object },
      });
      // The bill was read again after the first wait and is still deliberately not synced (before the
      // start date, excluded clinic, ...): more waiting cannot help, so say why now instead of failing
      // later with "not in Wafeq yet".
      if (waits > 1) {
        const last = await this.prisma.syncJob.findFirst({ where: { tenantId, entity: dep.entity, cliniceaId: dep.cliniceaId, activeLock: null }, orderBy: { finishedAt: 'desc' } });
        if (last?.status === 'SKIPPED') {
          const why = (last.result as { summary?: string } | null)?.summary ?? 'it is not synced';
          await this.finish(jobId, 'FAILED', {
            ...base,
            errorClass: 'BUSINESS',
            errorCode: 'BILL_NOT_SYNCED',
            lastError: `This payment is for bill ${last.reference ?? dep.cliniceaId}, which is not sent to Wafeq (${why}). Record the payment in Wafeq by hand, or change the setting and click Retry.`,
          });
          return;
        }
      }
      const r = await this.enqueue(tenantId, dep.entity, dep.cliniceaId, 'DEPENDENCY');
      if (!r.created && ['SUCCEEDED', 'SKIPPED'].includes(r.job.status)) await this.releaseDependents(tenantId, dep.entity, dep.cliniceaId);
      return;
    }
    if (err instanceof NotCaughtUpError) {
      // Clinicea's API lagging its own webhook: wait and read again. Not a fault, so it uses no retry
      // attempt and doesn't count towards the circuit breaker. If it never catches up, the scheduled
      // poll is the safety net: it reads the change feed and queues the record again.
      const waits = Number(context.catchUpWaits ?? 0) + 1;
      if (waits > MAX_CATCH_UP_WAITS) {
        this.log.warn({ msg: 'Clinicea still not caught up; leaving it to the scheduled poll', errorCode: err.code });
        await this.prisma.syncJob.update({
          where: { id: jobId },
          data: { ...base, status: 'SKIPPED', activeLock: null, finishedAt: new Date(), heartbeatAt: null, result: { summary: `${err.message}. The scheduled poll will pick it up.` } },
        });
        return;
      }
      const at = new Date(Date.now() + CATCH_UP_WAIT_MS * waits);
      await this.prisma.syncJob.update({ where: { id: jobId }, data: { ...base, status: 'PENDING', attempts: { decrement: 1 }, nextRunAt: at, context: { ...context, catchUpWaits: waits } as object } });
      await this.wake(jobId, tenantId, at);
      return;
    }
    if (err.errorClass === 'RATE_LIMITED') {
      const at = new Date(Date.now() + (err.retryAfterMs ?? 60_000));
      await this.prisma.syncJob.update({ where: { id: jobId }, data: { ...base, status: 'PENDING', attempts: { decrement: 1 }, nextRunAt: at } });
      await this.wake(jobId, tenantId, at);
      return;
    }
    if (err.errorClass === 'AUTH') {
      const vendor = err.code.startsWith('WAFEQ') ? 'wafeq' : 'clinicea';
      const data = { status: 'ERROR' as const, lastError: err.message };
      if (vendor === 'wafeq') await this.prisma.wafeqConnection.updateMany({ where: { tenantId }, data });
      else await this.prisma.cliniceaConnection.updateMany({ where: { tenantId }, data });
      await this.audit.record('connection.auth_failed', { tenantId, details: { vendor, error: err.message } });
      // Auto-resumes once the connection is fixed and re-tested.
      const at = new Date(Date.now() + 15 * 60_000);
      await this.prisma.syncJob.update({ where: { id: jobId }, data: { ...base, status: 'PENDING', nextRunAt: at } });
      await this.wake(jobId, tenantId, at);
      return;
    }
    if (err.errorClass === 'TRANSIENT') {
      // Waiting on our own data (credit not booked yet, a record locked by another job) says nothing
      // about Clinicea or Wafeq being down, so it must not pause the whole clinic.
      const waitingOnOwnData = ['REFUND_CREDIT_NOT_READY', 'LOCK_BUSY'].includes(err.code);
      if (!waitingOnOwnData) await this.tripCircuit(tenantId);
      if (attempt >= maxAttempts) {
        if (err.code === 'REFUND_CREDIT_NOT_READY') {
          // Typically an advance taken before the sync start date, or booked in Wafeq by hand.
          await this.finish(jobId, 'FAILED', { ...base, errorClass: 'BUSINESS', lastError: `${err.message} The advance it refunds is not in Wafeq (taken before the sync start date, or booked by hand). Record this refund in Wafeq by hand, then dismiss this item.` });
          return;
        }
        await this.finish(jobId, 'DEAD', base);
        return;
      }
      const schedule = env().RETRY_BACKOFF_SECONDS.split(',').map(Number);
      const baseMs = (schedule[Math.min(attempt - 1, schedule.length - 1)] ?? 60) * 1000;
      const delay = Math.round(baseMs * (0.8 + Math.random() * 0.4));
      const at = new Date(Date.now() + delay);
      await this.prisma.syncJob.update({ where: { id: jobId }, data: { ...base, status: 'PENDING', nextRunAt: at } });
      await this.wake(jobId, tenantId, at);
      return;
    }
    // CONFIGURATION, VALIDATION, BUSINESS: a person has to act. Never dropped: visible in the monitor.
    await this.finish(jobId, 'FAILED', base);
  }

  private loadJob(id: string) {
    return this.prisma.syncJob.findUnique({ where: { id }, include: { tenant: { include: { settings: true } } } });
  }

  private async finish(jobId: string, status: 'FAILED' | 'DEAD', data: Record<string, unknown>) {
    // Needs a person: logged at error level so log-based alerts can fire on it.
    this.log.error({ msg: `Job ${status}: ${String(data.errorCode ?? '')} ${String(data.lastError ?? '')}`.trim(), status, errorClass: data.errorClass, errorCode: data.errorCode });
    await this.prisma.syncJob.update({ where: { id: jobId }, data: { ...data, status, activeLock: null, finishedAt: new Date(), heartbeatAt: null } });
  }

  private async defer(jobId: string, tenantId: string, _attempt: number, delayMs: number, code: string, message: string) {
    const at = new Date(Date.now() + delayMs);
    await this.prisma.syncJob.update({ where: { id: jobId }, data: { nextRunAt: at, errorCode: code, lastError: message } });
    await this.wake(jobId, tenantId, at);
  }

  /**
   * Puts a wake-up on the queue. If Redis is unreachable the job row is still PENDING in MySQL,
   * and the sweeper re-queues it when Redis is back, so callers (e.g. the webhook receiver) don't fail.
   *
   * Fairness: the entry's priority grows with the tenant's backlog, so a clinic catching up on
   * thousands of records doesn't hold up another clinic's next bill.
   */
  private async wake(jobId: string, tenantId: string, at: Date, tag = '', priority?: number) {
    try {
      await this.queue.enqueue(jobId, tenantId, at, tag, priority ?? (await this.tenantPriority(tenantId)));
    } catch (e) {
      this.log.warn(`Queue unavailable, job ${jobId} left for the sweeper: ${(e as Error).message}`);
    }
  }

  private async tenantPriority(tenantId: string): Promise<number> {
    try {
      return backlogPriority(await this.prisma.syncJob.count({ where: { tenantId, status: 'PENDING' } }));
    } catch {
      return backlogPriority(0);
    }
  }

  /** CIRCUIT_THRESHOLD consecutive transient failures pause that tenant (only) for a while. */
  private async tripCircuit(tenantId: string) {
    const n = await this.redis.client.incr(`failures:${tenantId}`);
    await this.redis.client.pexpire(`failures:${tenantId}`, 30 * 60_000);
    if (n >= env().CIRCUIT_THRESHOLD) {
      const pauseMs = env().CIRCUIT_PAUSE_MINUTES * 60_000;
      await this.redis.client.set(`circuit:${tenantId}`, '1', 'PX', pauseMs);
      await this.redis.client.del(`failures:${tenantId}`);
      this.log.warn(`Circuit opened for tenant ${tenantId}`);
      await this.audit.record('sync.circuit_opened', { tenantId, details: { pauseMinutes: env().CIRCUIT_PAUSE_MINUTES } });
    }
  }

  /**
   * The record is now in Wafeq: earlier failed attempts at it (e.g. a second job a waiting payment
   * created for its bill) no longer need anyone. Left FAILED they inflate the failure count and
   * invite a pointless retry, so they are closed as skipped, pointing at the job that succeeded.
   */
  private async closeSuperseded(jobId: string, tenantId: string, entity: Entity, cliniceaId: string, summary: string) {
    const r = await this.prisma.syncJob.updateMany({
      where: { tenantId, entity, cliniceaId, status: { in: ['FAILED', 'DEAD'] }, NOT: { id: jobId } },
      data: { status: 'SKIPPED', activeLock: null, result: { summary: `Superseded: a later job synced this record (${summary})`, supersededBy: jobId }, finishedAt: new Date() },
    });
    if (r.count) this.log.log({ msg: `Closed ${r.count} earlier failed job(s) for ${entity} ${cliniceaId}`, count: r.count });
  }

  private async releaseDependents(tenantId: string, entity: Entity, cliniceaId: string) {
    const waiting = await this.prisma.syncJob.findMany({ where: { tenantId, status: 'WAITING_DEPENDENCY', dependsOn: `${entity === 'DELETED_BILL' ? 'BILL' : entity}:${cliniceaId}` } });
    for (const w of waiting) {
      const at = new Date();
      await this.prisma.syncJob.update({ where: { id: w.id }, data: { status: 'PENDING', nextRunAt: at } });
      await this.wake(w.id, tenantId, at);
    }
    // Dependents that gave up waiting (FAILED after too many waits) run again now that their bill is in Wafeq.
    const gaveUp = await this.prisma.syncJob.findMany({ where: { tenantId, status: 'FAILED', dependsOn: `${entity === 'DELETED_BILL' ? 'BILL' : entity}:${cliniceaId}` }, take: 100 });
    for (const w of gaveUp) {
      const live = await this.prisma.syncJob.findFirst({ where: { tenantId, entity: w.entity, cliniceaId: w.cliniceaId, activeLock: '1', NOT: { id: w.id } } });
      if (live) continue;
      const at = new Date();
      await this.prisma.syncJob.update({
        where: { id: w.id },
        data: { status: 'PENDING', activeLock: '1', attempts: 0, nextRunAt: at, finishedAt: null, trigger: 'DEPENDENCY', context: { ...((w.context as object) ?? {}), dependencyWaits: 0 } },
      });
      await this.wake(w.id, tenantId, at);
    }
  }

  async buildContext(tenantId: string, hints: Record<string, unknown>): Promise<SyncContext> {
    const [tenant, clinics, taxes, income, paymentModes, expenseAccounts, purchaseTaxes] = await Promise.all([
      this.prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, include: { settings: true } }),
      this.prisma.clinicMapping.findMany({ where: { tenantId } }),
      this.prisma.taxMapping.findMany({ where: { tenantId } }),
      this.prisma.incomeAccountMapping.findMany({ where: { tenantId } }),
      this.prisma.paymentModeMapping.findMany({ where: { tenantId } }),
      this.prisma.expenseAccountMapping.findMany({ where: { tenantId } }),
      this.prisma.purchaseTaxMapping.findMany({ where: { tenantId } }),
    ]);
    return {
      tenantId,
      timezone: tenant.timezone,
      currency: tenant.currency,
      country: tenant.country,
      settings: {
        syncStartDate: tenant.settings?.syncStartDate ?? null,
        finalizeInvoices: tenant.settings?.finalizeInvoices ?? true,
        reissueOnEdit: tenant.settings?.reissueOnEdit ?? false,
        toleranceFils: toFils(tenant.settings?.totalsTolerance ?? 0.01),
        syncPurchases: tenant.settings?.syncPurchases ?? false,
        writeOffAccountId: tenant.settings?.writeOffAccountId ?? null,
        inventoryAccountId: tenant.settings?.syncInventory ? (tenant.settings.inventoryAccountId ?? null) : null,
      },
      purchases: {
        expenseAccounts,
        purchaseTaxes: purchaseTaxes.map((t) => ({ ...t, ratePercent: Number(t.ratePercent) })),
      },
      mappings: {
        clinics,
        taxes: taxes.map((t) => ({ ...t, ratePercent: Number(t.ratePercent) })),
        income,
        paymentModes,
      },
      clinicea: await this.connections.clinicea(tenantId),
      wafeq: await this.connections.wafeq(tenantId),
      steps: [],
      warnings: [],
      hints,
    };
  }

  // ------------------------------------------------------------- manual operations

  async retry(tenantIds: string[] | null, jobId: string, actor: Actor) {
    const job = await this.prisma.syncJob.findUnique({ where: { id: jobId } });
    if (!job || (tenantIds && !tenantIds.includes(job.tenantId))) throw new NotFoundException('This item no longer exists. Refresh the page.');
    // SKIPPED too: a record skipped on purpose (start date, not synced) can be re-run once the reason is fixed.
    if (!['FAILED', 'DEAD', 'WAITING_DEPENDENCY', 'PENDING', 'SKIPPED'].includes(job.status)) return { ok: false, message: `Job is ${job.status.toLowerCase()}` };
    const live = await this.prisma.syncJob.findFirst({ where: { tenantId: job.tenantId, entity: job.entity, cliniceaId: job.cliniceaId, activeLock: '1', NOT: { id: job.id } } });
    if (live) return { ok: false, message: 'Another job for this record is already queued' };
    const at = new Date();
    await this.prisma.syncJob.update({
      where: { id: job.id },
      data: { status: 'PENDING', activeLock: '1', attempts: 0, nextRunAt: at, finishedAt: null, trigger: 'MANUAL', context: { ...((job.context as object) ?? {}), dependencyWaits: 0 } },
    });
    await this.wake(job.id, job.tenantId, at);
    await this.audit.record('sync.job_retried', { tenantId: job.tenantId, actor, target: job.id, details: { entity: job.entity, cliniceaId: job.cliniceaId } });
    return { ok: true };
  }

  /**
   * Closes a job that needs no sync: a junk event, or a record booked in Wafeq by hand. Kept (as
   * SKIPPED, with who and why) so the record's trace still explains what happened.
   */
  async dismiss(tenantIds: string[] | null, jobId: string, reason: string, actor: Actor) {
    const job = await this.prisma.syncJob.findUnique({ where: { id: jobId } });
    if (!job || (tenantIds && !tenantIds.includes(job.tenantId))) throw new NotFoundException('This item no longer exists. Refresh the page.');
    if (!['FAILED', 'DEAD', 'WAITING_DEPENDENCY', 'PENDING'].includes(job.status)) return { ok: false, message: `Job is ${job.status.toLowerCase()}` };
    const who = actor.email ?? 'a user';
    await this.prisma.syncJob.update({
      where: { id: job.id },
      data: { status: 'SKIPPED', activeLock: null, finishedAt: new Date(), heartbeatAt: null, errorClass: null, errorCode: null, lastError: null, result: { summary: `Dismissed by ${who}: ${reason}` } },
    });
    await this.audit.record('sync.job_dismissed', { tenantId: job.tenantId, actor, target: job.id, details: { entity: job.entity, cliniceaId: job.cliniceaId, reason } });
    return { ok: true };
  }

  async retryMany(tenantIds: string[] | null, filter: { tenantId?: string; status?: string; errorCode?: string; errorClass?: string; entity?: string; from?: string; to?: string; q?: string }, actor: Actor) {
    const where: Record<string, unknown> = { status: { in: filter.status ? [filter.status] : ['FAILED', 'DEAD'] } };
    if (filter.tenantId) where.tenantId = filter.tenantId;
    if (tenantIds) where.tenantId = filter.tenantId && tenantIds.includes(filter.tenantId) ? filter.tenantId : { in: tenantIds };
    if (filter.errorCode) where.errorCode = filter.errorCode;
    if (filter.errorClass) where.errorClass = filter.errorClass;
    // The same filters as the Sync monitor list (see MonitoringController.list).
    if (filter.entity) where.entity = filter.entity;
    if (filter.from || filter.to) where.createdAt = { ...(filter.from ? { gte: new Date(filter.from + 'T00:00:00Z') } : {}), ...(filter.to ? { lte: new Date(filter.to + 'T23:59:59Z') } : {}) };
    if (filter.q) where.OR = [{ reference: { contains: filter.q } }, { cliniceaId: { contains: filter.q } }, { wafeqRef: { contains: filter.q } }, { errorCode: { contains: filter.q } }];
    const jobs = await this.prisma.syncJob.findMany({ where, take: 500, orderBy: { createdAt: 'asc' } });
    let ok = 0;
    for (const j of jobs) if ((await this.retry(tenantIds, j.id, actor)).ok) ok++;
    return { retried: ok, matched: jobs.length };
  }

  /**
   * Re-runs records that were skipped for a reason that has just been removed (an earlier sync start
   * date, a clinic switched back on). Only each record's latest job; records synced since are left alone.
   */
  async retrySkipped(tenantId: string, reason: string) {
    const skipped = await this.prisma.syncJob.findMany({
      where: { tenantId, status: 'SKIPPED', result: { path: '$.summary', string_contains: reason } },
      orderBy: { createdAt: 'desc' },
      take: 2000,
    });
    const seen = new Set<string>();
    let queued = 0;
    for (const j of skipped) {
      const k = `${j.entity}:${j.cliniceaId}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const newer = await this.prisma.syncJob.findFirst({ where: { tenantId, entity: j.entity, cliniceaId: j.cliniceaId, createdAt: { gt: j.createdAt } }, select: { id: true } });
      if (newer) continue;
      if ((await this.retry([tenantId], j.id, { email: 'system' } as Actor)).ok) queued++;
    }
    if (queued) this.log.log({ msg: `Re-queued ${queued} records skipped as "${reason}"`, tenantId, count: queued });
    return queued;
  }

  /** Re-queues jobs whose BullMQ entry was lost (e.g. Redis flushed) and re-checks old dependency waits. */
  async sweep() {
    // Safe to run every minute: an entry that is still queued has the same ID and is ignored.
    const stale = await this.prisma.syncJob.findMany({ where: { status: 'PENDING', nextRunAt: { lt: new Date(Date.now() - 2 * 60_000) } }, take: 500, orderBy: { nextRunAt: 'asc' } });
    const backlog = stale.length
      ? new Map((await this.prisma.syncJob.groupBy({ by: ['tenantId'], where: { status: 'PENDING', tenantId: { in: [...new Set(stale.map((j) => j.tenantId))] } }, _count: true })).map((g) => [g.tenantId, g._count]))
      : new Map<string, number>();
    for (const j of stale) await this.wake(j.id, j.tenantId, j.nextRunAt, '', backlogPriority(backlog.get(j.tenantId) ?? 0));
    if (stale.length) this.log.warn({ msg: `Sweeper re-queued ${stale.length} overdue jobs (queue lost them or Redis was down)`, count: stale.length });
    const waiting = await this.prisma.syncJob.findMany({ where: { status: 'WAITING_DEPENDENCY', updatedAt: { lt: new Date(Date.now() - 15 * 60_000) } }, take: 200 });
    for (const w of waiting) {
      const at = new Date();
      await this.prisma.syncJob.update({ where: { id: w.id }, data: { status: 'PENDING', nextRunAt: at } });
      await this.wake(w.id, w.tenantId, at);
    }
    // RUNNING with a silent heartbeat means its worker died mid-job; the job is safe to run again.
    // A slow job that is still working keeps beating and is left alone.
    const staleBeat = new Date(Date.now() - STALE_HEARTBEAT_MS);
    const stuck = await this.prisma.syncJob.findMany({
      where: { status: 'RUNNING', OR: [{ heartbeatAt: { lt: staleBeat } }, { heartbeatAt: null, updatedAt: { lt: new Date(Date.now() - 10 * 60_000) } }] },
      take: 100,
    });
    let recovered = 0;
    for (const s of stuck) {
      const at = new Date();
      // Only if the heartbeat is still the one we saw: a beat that lands in between wins.
      const r = await this.prisma.syncJob.updateMany({
        where: { id: s.id, status: 'RUNNING', heartbeatAt: s.heartbeatAt },
        data: { status: 'PENDING', nextRunAt: at, heartbeatAt: null, lastError: 'Worker stopped during the job (no heartbeat); re-queued' },
      });
      if (r.count === 0) continue;
      recovered++;
      await this.wake(s.id, s.tenantId, at);
    }
    if (recovered) this.log.warn({ msg: `Recovered ${recovered} jobs whose worker stopped (no heartbeat)`, count: recovered });
    return { requeued: stale.length, released: waiting.length, recovered };
  }
}
