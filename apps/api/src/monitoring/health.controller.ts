import { Controller, Get, Headers, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { env } from '../common/env';
import { CryptoService } from '../common/crypto.service';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '../auth/auth.types';
import { PrismaService } from '../common/prisma.service';
import { RedisService } from '../common/redis.service';
import { QueueService } from '../sync/queue.service';

@Controller()
export class HealthController {
  private readonly log = new Logger('Health');
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly queues: QueueService,
    private readonly crypto: CryptoService,
  ) {}

  @Public()
  @SkipThrottle()
  @Get('health')
  async health() {
    try {
      await this.prisma.$queryRawUnsafe('SELECT 1');
      await this.redis.client.ping();
    } catch (e) {
      this.log.warn(`Health check failed: ${(e as Error).message}`);
      throw new ServiceUnavailableException({ ok: false }); // no internals to anonymous callers
    }
    return { ok: true };
  }

  /** Prometheus text format: queue depth and job states, for alerting. */
  @Public()
  @SkipThrottle()
  @Get('metrics')
  async metrics(@Headers('authorization') auth?: string) {
    // Not public: needs METRICS_TOKEN as a bearer token. Disabled (404) when no token is configured.
    const token = env().METRICS_TOKEN;
    const given = auth?.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!token || !this.crypto.safeEqualHex(this.crypto.sha256(given), this.crypto.sha256(token))) throw new NotFoundException();
    const now = Date.now();
    const [counts, jobs, perTenant, oldest, cursors, hooks, conns] = await Promise.all([
      this.queues.sync.getJobCounts('waiting', 'active', 'delayed', 'failed'),
      this.prisma.syncJob.groupBy({ by: ['status'], _count: true }),
      this.prisma.syncJob.groupBy({ by: ['tenantId', 'status'], where: { status: { in: ['FAILED', 'DEAD', 'WAITING_DEPENDENCY'] } }, _count: true }),
      this.prisma.syncJob.findFirst({ where: { status: 'PENDING', nextRunAt: { lte: new Date() } }, orderBy: { nextRunAt: 'asc' }, select: { nextRunAt: true } }),
      this.prisma.syncCursor.findMany({ where: { feed: 'bills' }, select: { tenantId: true, updatedAt: true, pendingSince: true } }),
      this.prisma.webhookEvent.groupBy({ by: ['tenantId'], where: { receivedAt: { gte: new Date(now - 3600_000) } }, _count: true }),
      Promise.all([
        this.prisma.cliniceaConnection.findMany({ where: { status: 'ERROR' }, select: { tenantId: true } }),
        this.prisma.wafeqConnection.findMany({ where: { status: 'ERROR' }, select: { tenantId: true } }),
      ]),
    ]);
    // SCAN, not KEYS: KEYS blocks Redis while it walks every key (BullMQ's included).
    const circuits: string[] = [];
    let cursor = '0';
    do {
      const [next, batch] = await this.redis.client.scan(cursor, 'MATCH', 'circuit:*', 'COUNT', 500);
      cursor = next;
      circuits.push(...batch);
    } while (cursor !== '0');
    const lines = [
      '# HELP cw_queue_entries BullMQ entries by state',
      '# TYPE cw_queue_entries gauge',
      ...Object.entries(counts).map(([k, v]) => `cw_queue_entries{state="${k}"} ${v}`),
      '# HELP cw_sync_jobs Sync jobs by status (all tenants)',
      '# TYPE cw_sync_jobs gauge',
      ...jobs.map((j) => `cw_sync_jobs{status="${j.status}"} ${j._count}`),
      '# HELP cw_tenant_jobs_attention Jobs needing a person, per tenant (alert when DEAD or FAILED > 0)',
      '# TYPE cw_tenant_jobs_attention gauge',
      ...perTenant.map((j) => `cw_tenant_jobs_attention{tenant="${j.tenantId}",status="${j.status}"} ${j._count}`),
      '# HELP cw_oldest_due_job_seconds How long the oldest due job has waited (alert if it keeps growing: workers stuck or down)',
      '# TYPE cw_oldest_due_job_seconds gauge',
      `cw_oldest_due_job_seconds ${oldest ? Math.round((now - oldest.nextRunAt.getTime()) / 1000) : 0}`,
      '# HELP cw_tenant_last_poll_seconds Seconds since the bills poll last saved progress, per tenant',
      '# TYPE cw_tenant_last_poll_seconds gauge',
      ...cursors.map((c) => `cw_tenant_last_poll_seconds{tenant="${c.tenantId}"} ${Math.round((now - c.updatedAt.getTime()) / 1000)}`),
      '# HELP cw_tenant_poll_catching_up 1 while a tenant has an unfinished catch-up poll',
      '# TYPE cw_tenant_poll_catching_up gauge',
      ...cursors.map((c) => `cw_tenant_poll_catching_up{tenant="${c.tenantId}"} ${c.pendingSince ? 1 : 0}`),
      '# HELP cw_tenant_webhooks_last_hour Webhooks received in the last hour (0 for a busy clinic = webhook setup broken)',
      '# TYPE cw_tenant_webhooks_last_hour gauge',
      ...hooks.map((h) => `cw_tenant_webhooks_last_hour{tenant="${h.tenantId}"} ${h._count}`),
      '# HELP cw_tenant_connection_error 1 when a tenant connection failed (credentials rejected or unreachable)',
      '# TYPE cw_tenant_connection_error gauge',
      ...conns[0].map((c) => `cw_tenant_connection_error{tenant="${c.tenantId}",vendor="clinicea"} 1`),
      ...conns[1].map((c) => `cw_tenant_connection_error{tenant="${c.tenantId}",vendor="wafeq"} 1`),
      '# HELP cw_tenant_circuit_open 1 while a tenant is paused after repeated failures',
      '# TYPE cw_tenant_circuit_open gauge',
      ...circuits.map((k) => `cw_tenant_circuit_open{tenant="${k.slice('circuit:'.length)}"} 1`),
    ];
    return lines.join('\n') + '\n';
  }
}
