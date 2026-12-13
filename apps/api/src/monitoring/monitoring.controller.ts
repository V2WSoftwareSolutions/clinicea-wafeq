import { BadRequestException, Body, Controller, Get, NotFoundException, Param, Post, Query, Req } from '@nestjs/common';
import { IsIn, IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator';
import { accessibleTenantIds, actorOf, AuthedRequest, AuthUser, CurrentUser, RequirePermission } from '../auth/auth.types';
import { PrismaService } from '../common/prisma.service';
import { JobsService } from '../sync/jobs.service';

const JOB_ENTITIES = ['BILL', 'PAYMENT', 'DELETED_BILL', 'VOUCHER'];

class BulkRetryDto {
  @IsOptional() @IsString() tenantId?: string;
  @IsOptional() @IsIn(['FAILED', 'DEAD', 'WAITING_DEPENDENCY']) status?: string;
  @IsOptional() @IsString() errorCode?: string;
  /** The Sync monitor's other filters, so "Retry all" retries exactly what the list shows. */
  @IsOptional() @IsIn(JOB_ENTITIES) entity?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) from?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) to?: string;
  @IsOptional() @IsString() @MaxLength(100) q?: string;
}

class DismissDto {
  @IsString() @Length(3, 300) reason: string;
}

function scope(user: AuthUser, tenantId?: string) {
  const ids = accessibleTenantIds(user);
  if (tenantId) {
    if (ids && !ids.includes(tenantId)) throw new NotFoundException('This clinic was not found, or you don’t have access to it.');
    return { tenantId };
  }
  return ids ? { tenantId: { in: ids } } : {};
}

@Controller('api')
export class MonitoringController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
  ) {}

  /** Every number on the overview screen comes from here. */
  @Get('dashboard')
  async dashboard(@CurrentUser() user: AuthUser, @Query('tenantId') tenantId?: string) {
    const where = scope(user, tenantId);
    const tenantWhere = 'tenantId' in where ? (typeof where.tenantId === 'string' ? { id: where.tenantId } : { id: where.tenantId }) : {};
    const since7 = new Date(Date.now() - 7 * 86400_000);
    const startToday = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z');
    const [tenants, clinicea, wafeq, links7, linksToday, byStatus, lastOk, recent, events24] = await Promise.all([
      this.prisma.tenant.groupBy({ by: ['status'], where: tenantWhere, _count: true }),
      this.prisma.cliniceaConnection.count({ where: { ...('tenantId' in where ? { tenantId: where.tenantId } : {}), status: 'CONNECTED' } }),
      this.prisma.wafeqConnection.count({ where: { ...('tenantId' in where ? { tenantId: where.tenantId } : {}), status: 'CONNECTED' } }),
      this.prisma.externalLink.groupBy({ by: ['entityType'], where: { ...where, createdAt: { gte: since7 }, NOT: { cliniceaId: { contains: ':superseded' } } }, _count: true }),
      this.prisma.externalLink.groupBy({ by: ['entityType'], where: { ...where, createdAt: { gte: startToday }, NOT: { cliniceaId: { contains: ':superseded' } } }, _count: true }),
      this.prisma.syncJob.groupBy({ by: ['status'], where, _count: true }),
      this.prisma.syncJob.findFirst({ where: { ...where, status: 'SUCCEEDED' }, orderBy: { finishedAt: 'desc' }, select: { finishedAt: true } }),
      this.prisma.syncJob.findMany({ where, orderBy: { updatedAt: 'desc' }, take: 10, include: { tenant: { select: { name: true } } } }),
      this.prisma.webhookEvent.count({ where: { ...where, receivedAt: { gte: new Date(Date.now() - 86400_000) } } }),
    ]);
    const totals = await this.prisma.externalLink.groupBy({ by: ['entityType'], where: { ...where, OR: [{ wafeqStatus: null }, { wafeqStatus: { notIn: ['DELETED', 'SUPERSEDED'] } }] }, _count: true });
    const n = (rows: { entityType?: string; status?: string; _count: number }[], key: string) => rows.filter((r) => (r.entityType ?? r.status) === key).reduce((s, r) => s + r._count, 0);
    return {
      tenants: { total: tenants.reduce((s, t) => s + t._count, 0), active: tenants.filter((t) => t.status === 'ACTIVE').reduce((s, t) => s + t._count, 0) },
      connections: { clinicea, wafeq },
      synced: {
        invoices: { total: n(totals, 'INVOICE'), today: n(linksToday, 'INVOICE'), last7Days: n(links7, 'INVOICE') },
        payments: { total: n(totals, 'PAYMENT'), today: n(linksToday, 'PAYMENT'), last7Days: n(links7, 'PAYMENT') },
        creditNotes: { total: n(totals, 'CREDIT_NOTE'), today: n(linksToday, 'CREDIT_NOTE'), last7Days: n(links7, 'CREDIT_NOTE') },
        contacts: { total: n(totals, 'CONTACT') },
      },
      jobs: {
        pending: ['PENDING', 'RUNNING', 'WAITING_DEPENDENCY'].reduce((s, k) => s + n(byStatus, k), 0),
        failed: n(byStatus, 'FAILED'),
        dead: n(byStatus, 'DEAD'),
        succeeded: n(byStatus, 'SUCCEEDED'),
      },
      webhooksLast24h: events24,
      lastSuccessAt: lastOk?.finishedAt ?? null,
      recent: recent.map((j) => ({
        id: j.id,
        tenant: j.tenant.name,
        entity: j.entity,
        reference: j.reference,
        status: j.status,
        summary: (j.result as { summary?: string } | null)?.summary ?? j.lastError,
        at: j.updatedAt,
      })),
    };
  }

  @Get('jobs')
  async list(
    @CurrentUser() user: AuthUser,
    @Query('tenantId') tenantId?: string,
    @Query('status') status?: string,
    @Query('entity') entity?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('q') q?: string,
    @Query('page') page = '1',
  ) {
    const where: Record<string, unknown> = { ...scope(user, tenantId) };
    if (status) {
      const s = status.split(',').filter((x) => ['PENDING', 'RUNNING', 'WAITING_DEPENDENCY', 'SUCCEEDED', 'SKIPPED', 'FAILED', 'DEAD'].includes(x));
      if (s.length) where.status = { in: s };
    }
    if (entity && JOB_ENTITIES.includes(entity)) where.entity = entity;
    const created: Record<string, Date> = {};
    if (from) created.gte = new Date(from + 'T00:00:00Z');
    if (to) created.lte = new Date(to + 'T23:59:59Z');
    if (from || to) where.createdAt = created;
    if (q) where.OR = [{ reference: { contains: q } }, { cliniceaId: { contains: q } }, { wafeqRef: { contains: q } }, { errorCode: { contains: q } }];
    const take = 50;
    const p = Math.max(1, parseInt(page, 10) || 1);
    const [rows, total] = await Promise.all([
      this.prisma.syncJob.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (p - 1) * take, take, include: { tenant: { select: { name: true } } } }),
      this.prisma.syncJob.count({ where }),
    ]);
    return {
      total,
      page: p,
      pageSize: take,
      rows: rows.map((j) => ({
        id: j.id,
        tenantId: j.tenantId,
        tenant: j.tenant.name,
        entity: j.entity,
        cliniceaId: j.cliniceaId,
        reference: j.reference,
        wafeqRef: j.wafeqRef,
        status: j.status,
        trigger: j.trigger,
        attempts: j.attempts,
        errorClass: j.errorClass,
        errorCode: j.errorCode,
        lastError: j.lastError,
        warnings: j.warnings,
        summary: (j.result as { summary?: string } | null)?.summary ?? null,
        nextRunAt: j.nextRunAt,
        createdAt: j.createdAt,
        updatedAt: j.updatedAt,
      })),
    };
  }

  @Get('jobs/:id')
  async detail(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    const job = await this.prisma.syncJob.findUnique({ where: { id }, include: { attemptsLog: { orderBy: { startedAt: 'desc' } }, tenant: { select: { name: true } } } });
    const ids = accessibleTenantIds(user);
    if (!job || (ids && !ids.includes(job.tenantId))) throw new NotFoundException('This item no longer exists. Refresh the page.');
    const [snapshot, links, events] = await Promise.all([
      this.prisma.sourceSnapshot.findUnique({ where: { tenantId_kind_cliniceaId: { tenantId: job.tenantId, kind: job.entity === 'PAYMENT' ? 'PAYMENT' : 'BILL', cliniceaId: job.cliniceaId } } }),
      this.prisma.externalLink.findMany({ where: { tenantId: job.tenantId, OR: [{ cliniceaId: job.cliniceaId }, { cliniceaId: { startsWith: job.cliniceaId + ':' } }] } }),
      this.prisma.webhookEvent.findMany({ where: { tenantId: job.tenantId, cliniceaId: job.cliniceaId }, orderBy: { receivedAt: 'desc' }, take: 10, select: { id: true, module: true, operation: true, status: true, receivedAt: true } }),
    ]);
    const { context, ...rest } = job;
    return { ...rest, hasPayloadHint: !!(context as { payload?: unknown } | null)?.payload, source: snapshot?.raw ?? null, links, events };
  }

  /**
   * Support's first stop: "what happened to bill INV-1042?". Accepts a Clinicea bill/payment ID,
   * an invoice or receipt number, or a Wafeq document ID, and returns one timeline: webhooks
   * received, jobs and every attempt (steps, errors), and the Wafeq documents created.
   */
  @Get('trace')
  async trace(@CurrentUser() user: AuthUser, @Query('tenantId') tenantId: string, @Query('q') q: string) {
    if (!tenantId || !q?.trim()) throw new BadRequestException('Choose a clinic and type what to search for.');
    const where = scope(user, tenantId) as { tenantId: string };
    const term = q.trim();
    const [jobHits, linkHits, snapHits] = await Promise.all([
      this.prisma.syncJob.findMany({ where: { ...where, OR: [{ cliniceaId: term }, { reference: term }, { wafeqRef: term }] }, select: { cliniceaId: true }, take: 20 }),
      this.prisma.externalLink.findMany({ where: { ...where, OR: [{ cliniceaId: term }, { wafeqId: term }, { reference: term }, { externalId: term }] }, select: { cliniceaId: true, relatedCliniceaId: true }, take: 20 }),
      this.prisma.sourceSnapshot.findMany({ where: { ...where, OR: [{ cliniceaId: term }, { reference: term }] }, select: { cliniceaId: true }, take: 20 }),
    ]);
    const base = (id: string) => id.split(':')[0];
    const ids = [...new Set([...jobHits.map((j) => j.cliniceaId), ...linkHits.flatMap((l) => [l.cliniceaId, l.relatedCliniceaId ?? '']), ...snapHits.map((s) => s.cliniceaId)].filter(Boolean).map(base))];
    if (!ids.length) return { query: term, found: false, records: [] };

    const records = await Promise.all(
      ids.slice(0, 10).map(async (id) => {
        const [snapshot, events, jobs, links] = await Promise.all([
          this.prisma.sourceSnapshot.findFirst({ where: { ...where, cliniceaId: id }, select: { kind: true, docType: true, reference: true, docDate: true, total: true, tax: true, isDeleted: true, reversalDate: true, updatedAt: true } }),
          this.prisma.webhookEvent.findMany({ where: { ...where, cliniceaId: id }, orderBy: { receivedAt: 'asc' }, take: 50, select: { id: true, module: true, operation: true, status: true, note: true, jobId: true, receivedAt: true } }),
          this.prisma.syncJob.findMany({
            where: { ...where, cliniceaId: id },
            orderBy: { createdAt: 'asc' },
            take: 50,
            select: { id: true, entity: true, trigger: true, status: true, attempts: true, errorClass: true, errorCode: true, lastError: true, wafeqRef: true, createdAt: true, finishedAt: true, attemptsLog: { orderBy: { startedAt: 'asc' }, select: { startedAt: true, outcome: true, durationMs: true, error: true, steps: true } } },
          }),
          this.prisma.externalLink.findMany({ where: { ...where, OR: [{ cliniceaId: id }, { cliniceaId: { startsWith: id + ':' } }, { relatedCliniceaId: id }] }, select: { entityType: true, cliniceaId: true, wafeqId: true, externalId: true, wafeqStatus: true, amount: true, reference: true, drift: true, createdAt: true } }),
        ]);
        const timeline = [
          ...events.map((e) => ({ at: e.receivedAt, what: `Webhook ${e.module}.${e.operation} ${e.status}${e.note ? ` (${e.note})` : ''}` })),
          ...jobs.flatMap((j) => [
            { at: j.createdAt, what: `Job ${j.entity} created by ${j.trigger}` },
            ...j.attemptsLog.map((a, i) => ({ at: a.startedAt, what: `Attempt ${i + 1}: ${a.outcome}${a.error ? ` - ${a.error.split('\n')[0]}` : ''} (${a.durationMs ?? '?'} ms)` })),
          ]),
          ...links.map((l) => ({ at: l.createdAt, what: `Wafeq ${l.entityType} ${l.wafeqId} (${l.externalId}) ${l.wafeqStatus ?? ''}`.trim() })),
        ].sort((a, b) => a.at.getTime() - b.at.getTime());
        return { cliniceaId: id, source: snapshot, timeline, events, jobs, links };
      }),
    );
    return { query: term, found: true, records };
  }

  @Post('jobs/:id/retry')
  async retry(@CurrentUser() user: AuthUser, @Param('id') id: string, @Req() req: AuthedRequest) {
    const job = await this.prisma.syncJob.findUnique({ where: { id }, select: { tenantId: true } });
    const ids = accessibleTenantIds(user);
    if (!job || (ids && !ids.includes(job.tenantId))) throw new NotFoundException('This item no longer exists. Refresh the page.');
    return this.jobs.retry(ids, id, actorOf(req));
  }

  /** Close a job that needs no sync (junk event, or booked in Wafeq by hand), with a reason. */
  @Post('jobs/:id/dismiss')
  @RequirePermission('operate')
  async dismiss(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() dto: DismissDto, @Req() req: AuthedRequest) {
    return this.jobs.dismiss(accessibleTenantIds(user), id, dto.reason.trim(), actorOf(req));
  }

  @Post('jobs/retry-bulk')
  @RequirePermission('operate')
  async retryBulk(@CurrentUser() user: AuthUser, @Body() dto: BulkRetryDto, @Req() req: AuthedRequest) {
    if (dto.tenantId) scope(user, dto.tenantId);
    return this.jobs.retryMany(accessibleTenantIds(user), dto, actorOf(req));
  }

  @Get('events')
  async events(@CurrentUser() user: AuthUser, @Query('tenantId') tenantId?: string, @Query('page') page = '1') {
    const where = scope(user, tenantId);
    const p = Math.max(1, parseInt(page, 10) || 1);
    const [rows, total] = await Promise.all([
      this.prisma.webhookEvent.findMany({ where, orderBy: { receivedAt: 'desc' }, skip: (p - 1) * 50, take: 50, select: { id: true, tenantId: true, module: true, operation: true, cliniceaId: true, status: true, note: true, jobId: true, receivedAt: true } }),
      this.prisma.webhookEvent.count({ where }),
    ]);
    return { rows, total, page: p };
  }

  @Get('audit')
  async auditLog(@CurrentUser() user: AuthUser, @Query('tenantId') tenantId?: string, @Query('action') action?: string, @Query('page') page = '1') {
    const ids = accessibleTenantIds(user);
    const canSeeAudit = user.memberships.some((m) => m.role === 'TENANT_ADMIN' && (!tenantId || m.tenantId === tenantId));
    if (!canSeeAudit) throw new BadRequestException('The audit log is for Clinic Admins');
    const where: Record<string, unknown> = {};
    if (tenantId) {
      if (ids && !ids.includes(tenantId)) throw new NotFoundException('This clinic was not found, or you don’t have access to it.');
      where.tenantId = tenantId;
    } else if (ids) {
      where.tenantId = { in: user.memberships.filter((m) => m.role === 'TENANT_ADMIN').map((m) => m.tenantId) };
    }
    if (action) where.action = { startsWith: action };
    const p = Math.max(1, parseInt(page, 10) || 1);
    const [rows, total] = await Promise.all([
      this.prisma.auditLog.findMany({ where, orderBy: { at: 'desc' }, skip: (p - 1) * 50, take: 50 }),
      this.prisma.auditLog.count({ where }),
    ]);
    return { rows, total, page: p };
  }
}
