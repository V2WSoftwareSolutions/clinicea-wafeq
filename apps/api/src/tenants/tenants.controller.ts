import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, NotFoundException, Param, Patch, Post, Put, Req } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsBoolean, IsEmail, IsIn, IsInt, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { AuthService } from '../auth/auth.service';
import { accessibleTenantIds, actorOf, AuthedRequest, AuthUser, can, CurrentUser, RequirePermission } from '../auth/auth.types';
import { PrismaService } from '../common/prisma.service';
import { ConnectionsService } from '../integrations/connections.service';
import { JobsService } from '../sync/jobs.service';
import { PollingService } from '../sync/polling.service';
import { InventoryService } from '../sync/inventory.service';
import { isTimezone, snapshotDates } from '../sync/classify';
import { GUID } from '../webhooks/webhooks.service';
import { MappingService } from '../mapping/mapping.service';

class CreateTenantDto {
  @IsString() @MinLength(2) @MaxLength(120) name!: string;
  @IsOptional() @IsString() @MaxLength(200) legalName?: string;
  @IsOptional() @Matches(/^\d{15}$/, { message: 'UAE TRN is 15 digits' }) trn?: string;
  @IsOptional() @IsEmail() contactEmail?: string;
  @IsOptional() @IsString() timezone?: string;
  @IsOptional() @IsIn(['AED', 'SAR', 'USD']) currency?: string;
  @IsOptional() @Matches(/^[A-Z]{2}$/, { message: 'country must be a two-letter ISO code such as AE or SA' }) country?: string;
}

class UpdateTenantDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(120) name?: string;
  @IsOptional() @IsString() @MaxLength(200) legalName?: string | null;
  @IsOptional() @Matches(/^(\d{15})?$/, { message: 'UAE TRN is 15 digits' }) trn?: string;
  @IsOptional() @IsEmail() contactEmail?: string | null;
  @IsOptional() @IsString() timezone?: string;
  @IsOptional() @Matches(/^[A-Z]{2}$/, { message: 'country must be a two-letter ISO code such as AE or SA' }) country?: string;
}

class BillRefDto {
  @IsString() @MinLength(1) @MaxLength(100) ref!: string;
}

class StatusDto {
  @IsIn(['ACTIVE', 'PAUSED', 'DISABLED']) status!: 'ACTIVE' | 'PAUSED' | 'DISABLED';
}

class SettingsDto {
  @IsOptional() @IsBoolean() syncEnabled?: boolean;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) syncStartDate?: string;
  @IsOptional() @IsBoolean() finalizeInvoices?: boolean;
  @IsOptional() @IsBoolean() reissueOnEdit?: boolean;
  @IsOptional() @IsBoolean() syncPurchases?: boolean;
  @IsOptional() @IsString() writeOffAccountId?: string | null;
  @IsOptional() @IsBoolean() syncInventory?: boolean;
  @IsOptional() @IsString() inventoryAccountId?: string | null;
  @IsOptional() @IsString() cogsAccountId?: string | null;
  @IsOptional() @IsString() stockAdjustmentAccountId?: string | null;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(1) totalsTolerance?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(15) @Max(1440) pollIntervalMinutes?: number;
}

class KeyDto {
  @IsString() @MinLength(8) @MaxLength(500) apiKey!: string;
  @IsOptional() @IsString() organizationId?: string;
}

class OrgDto {
  @IsString() organizationId!: string;
}

class MemberDto {
  @IsEmail() email!: string;
  @IsOptional() @IsString() @MinLength(2) @MaxLength(120) name?: string;
  @IsOptional() @IsString() @MinLength(10) @MaxLength(72) password?: string;
  @IsIn(['TENANT_ADMIN', 'SUPPORT']) role!: 'TENANT_ADMIN' | 'SUPPORT';
}

@Controller('api/tenants')
export class TenantsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly connections: ConnectionsService,
    private readonly polling: PollingService,
    private readonly jobs: JobsService,
    private readonly inventory: InventoryService,
    private readonly mappings: MappingService,
  ) {}

  /** After a connection succeeds: save the obvious mappings (fills empty fields only) and say which. */
  private async withAutoMap<T extends object>(tenantId: string, req: AuthedRequest | null, r: T): Promise<T & { autoMapped: string[] }> {
    if ((r as { ok?: boolean }).ok === false) return { ...r, autoMapped: [] };
    const filled = await this.mappings.autoMap(tenantId).catch(() => [] as string[]);
    if (filled.length) await this.audit.record('mappings.auto_filled', { tenantId, actor: req ? actorOf(req) : undefined, details: { filled } });
    return { ...r, autoMapped: filled };
  }

  @Get()
  async list(@CurrentUser() user: AuthUser) {
    // Super Admins see every clinic in this list; others see their own. Sync counts are clinic data,
    // so they are given only for clinics the user is a member of (null otherwise).
    const member = new Set(accessibleTenantIds(user) ?? []);
    const ids = user.isSuperAdmin ? null : [...member];
    const tenants = await this.prisma.tenant.findMany({
      where: ids ? { id: { in: ids } } : {},
      include: { settings: true, clinicea: true, wafeq: true },
      orderBy: { name: 'asc' },
    });
    const visible = tenants.filter((t) => member.has(t.id)).map((t) => t.id);
    const counts = await this.prisma.syncJob.groupBy({ by: ['tenantId', 'status'], where: { tenantId: { in: visible } }, _count: true });
    const last = await this.prisma.syncJob.groupBy({ by: ['tenantId'], where: { tenantId: { in: visible }, status: 'SUCCEEDED' }, _max: { finishedAt: true } });
    return tenants.map((t) => ({
      id: t.id,
      name: t.name,
      status: t.status,
      syncEnabled: t.settings?.syncEnabled ?? false,
      clinicea: t.clinicea?.status ?? 'NOT_CONFIGURED',
      wafeq: t.wafeq?.status ?? 'NOT_CONFIGURED',
      wafeqOrganization: t.wafeq?.organizationName ?? null,
      currency: t.currency,
      pending: member.has(t.id) ? counts.filter((c) => c.tenantId === t.id && ['PENDING', 'RUNNING', 'WAITING_DEPENDENCY'].includes(c.status)).reduce((s, c) => s + c._count, 0) : null,
      failed: member.has(t.id) ? counts.filter((c) => c.tenantId === t.id && ['FAILED', 'DEAD'].includes(c.status)).reduce((s, c) => s + c._count, 0) : null,
      lastSuccessAt: member.has(t.id) ? (last.find((l) => l.tenantId === t.id)?._max.finishedAt ?? null) : null,
    }));
  }

  @Post()
  @RequirePermission('superadmin')
  async create(@Body() dto: CreateTenantDto, @Req() req: AuthedRequest) {
    if (dto.timezone !== undefined && !isTimezone(dto.timezone)) throw new BadRequestException(`Choose a timezone from the list, for example Asia/Dubai.`);
    const t = await this.prisma.tenant.create({
      data: { ...dto, settings: { create: { syncStartDate: new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z') } } },
    });
    await this.audit.record('tenant.created', { tenantId: t.id, actor: actorOf(req), details: dto });
    return t;
  }

  @Get(':tenantId')
  @RequirePermission('config-view')
  async get(@Param('tenantId') tenantId: string) {
    const t = await this.prisma.tenant.findUnique({ where: { id: tenantId }, include: { settings: true } });
    if (!t) throw new NotFoundException('This clinic was not found, or you don’t have access to it.');
    // Whether a Clinic Admin exists (not who): a Super Admin may add one only to a clinic without one.
    const hasClinicAdmin = (await this.prisma.tenantUser.count({ where: { tenantId, role: 'TENANT_ADMIN' } })) > 0;
    return { ...t, hasClinicAdmin, connections: await this.connections.view(tenantId) };
  }

  @Patch(':tenantId')
  @RequirePermission('configure')
  async update(@Param('tenantId') tenantId: string, @Body() dto: UpdateTenantDto, @Req() req: AuthedRequest) {
    if (dto.timezone !== undefined && !isTimezone(dto.timezone)) throw new BadRequestException(`Choose a timezone from the list, for example Asia/Dubai.`);
    const before = await this.prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!before) throw new NotFoundException('This clinic was not found, or you don’t have access to it.');
    const t = await this.prisma.tenant.update({ where: { id: tenantId }, data: { ...dto, trn: dto.trn === '' ? null : dto.trn } });
    let redated: Awaited<ReturnType<typeof redateSnapshots>> | undefined;
    if (dto.timezone && dto.timezone !== before.timezone) redated = await redateSnapshots(this.prisma, tenantId, dto.timezone);
    await this.audit.record('tenant.updated', { tenantId, actor: actorOf(req), details: { ...dto, ...(redated ? { redated } : {}) } });
    return { ...t, redated };
  }

  @Post(':tenantId/status')
  @RequirePermission('superadmin')
  async setStatus(@Param('tenantId') tenantId: string, @Body() dto: StatusDto, @Req() req: AuthedRequest) {
    const t = await this.prisma.tenant.update({ where: { id: tenantId }, data: { status: dto.status } });
    await this.audit.record('tenant.status_changed', { tenantId, actor: actorOf(req), details: dto });
    return t;
  }

  @Get(':tenantId/settings')
  @RequirePermission('config-view')
  settings(@Param('tenantId') tenantId: string) {
    return this.prisma.tenantSettings.upsert({ where: { tenantId }, create: { tenantId }, update: {} });
  }

  @Put(':tenantId/settings')
  @RequirePermission('configure')
  async updateSettings(@Param('tenantId') tenantId: string, @Body() dto: SettingsDto, @Req() req: AuthedRequest) {
    if (dto.syncEnabled) {
      const r = await readiness(this.prisma, tenantId);
      if (!r.ready) throw new BadRequestException({ message: 'Finish setup before switching sync on', missing: r.items.filter((i) => !i.ok).map((i) => i.label) });
    }
    const current = await this.prisma.tenantSettings.findUnique({ where: { tenantId } });
    // Only the fields actually sent: the DTO instance carries every declared field, unset ones as
    // undefined, and spreading those would blank the stored values (inventory could never be
    // switched on from the screen, because syncPurchases read as unset).
    const sent = Object.fromEntries(Object.entries(dto).filter(([, v]) => v !== undefined)) as Partial<SettingsDto>;
    const merged = { ...current, ...sent };
    if (merged.syncInventory) {
      // Stock must reach the inventory account through the supplier bills before it can be used up.
      const missing = [
        !merged.syncPurchases && 'Sync expenses and supplier bills must be on',
        !merged.inventoryAccountId && 'Inventory account',
        !merged.cogsAccountId && 'Cost of goods sold account',
      ].filter(Boolean);
      if (missing.length) throw new BadRequestException({ message: 'Finish the inventory setup before switching it on', missing });
    }
    const data = {
      ...dto,
      inventoryAccountId: dto.inventoryAccountId === '' ? null : dto.inventoryAccountId,
      cogsAccountId: dto.cogsAccountId === '' ? null : dto.cogsAccountId,
      stockAdjustmentAccountId: dto.stockAdjustmentAccountId === '' ? null : dto.stockAdjustmentAccountId,
      syncStartDate: dto.syncStartDate ? new Date(dto.syncStartDate + 'T00:00:00Z') : undefined,
    };
    const s = await this.prisma.tenantSettings.upsert({ where: { tenantId }, create: { tenantId, ...data }, update: data });
    await this.audit.record('tenant.settings_changed', { tenantId, actor: actorOf(req), details: dto });
    // An earlier start date: read back to it and send what was skipped for being too old.
    let requeued = 0;
    if (data.syncStartDate && current?.syncStartDate && data.syncStartDate < current.syncStartDate) {
      requeued = await this.polling.startDateMovedEarlier(tenantId, data.syncStartDate).catch(() => 0);
    }
    return { ...s, requeued };
  }

  @Get(':tenantId/readiness')
  @RequirePermission('config-view')
  readiness(@Param('tenantId') tenantId: string) {
    return readiness(this.prisma, tenantId);
  }

  // ---------------- connections (keys are write-only)
  @Get(':tenantId/connections')
  @RequirePermission('config-view')
  conns(@Param('tenantId') tenantId: string) {
    return this.connections.view(tenantId);
  }

  @Put(':tenantId/connections/clinicea')
  @RequirePermission('configure')
  async setClinicea(@Param('tenantId') tenantId: string, @Body() dto: KeyDto, @Req() req: AuthedRequest) {
    return this.withAutoMap(tenantId, req, await this.connections.setClinicea(tenantId, dto.apiKey, actorOf(req)));
  }

  @Post(':tenantId/connections/clinicea/test')
  @RequirePermission('configure')
  async testClinicea(@Param('tenantId') tenantId: string, @Req() req: AuthedRequest) {
    return this.withAutoMap(tenantId, req, await this.connections.testClinicea(tenantId));
  }

  @Post(':tenantId/connections/clinicea/webhook-token')
  @RequirePermission('configure')
  rotate(@Param('tenantId') tenantId: string, @Req() req: AuthedRequest) {
    return this.connections.rotateWebhookToken(tenantId, actorOf(req));
  }

  @Put(':tenantId/connections/wafeq')
  @RequirePermission('configure')
  async setWafeq(@Param('tenantId') tenantId: string, @Body() dto: KeyDto, @Req() req: AuthedRequest) {
    return this.withAutoMap(tenantId, req, await this.connections.setWafeq(tenantId, dto.apiKey, dto.organizationId, actorOf(req)));
  }

  @Post(':tenantId/connections/wafeq/organization')
  @RequirePermission('configure')
  async selectOrg(@Param('tenantId') tenantId: string, @Body() dto: OrgDto, @Req() req: AuthedRequest) {
    return this.withAutoMap(tenantId, req, await this.connections.selectWafeqOrganization(tenantId, dto.organizationId, actorOf(req)));
  }

  @Post(':tenantId/connections/wafeq/test')
  @RequirePermission('configure')
  async testWafeq(@Param('tenantId') tenantId: string, @Req() req: AuthedRequest) {
    return this.withAutoMap(tenantId, req, await this.connections.testWafeq(tenantId));
  }

  // ---------------- inventory valuation
  /** Recent days: stock cost by kind, journals posted, and movements that need review. */
  @Get(':tenantId/inventory')
  @RequirePermission('view')
  inventorySummary(@Param('tenantId') tenantId: string) {
    return this.inventory.summary(tenantId);
  }

  /** Posts closed days now instead of waiting for the hourly run. */
  @Post(':tenantId/inventory/post-now')
  @RequirePermission('operate')
  async inventoryPostNow(@Param('tenantId') tenantId: string, @Req() req: AuthedRequest) {
    await this.audit.record('inventory.post_now', { tenantId, actor: actorOf(req) });
    return this.inventory.postClosedDays(tenantId);
  }

  /** Last poll and when the scheduler will next poll this clinic (each poll, manual or not, restarts the interval). */
  @Get(':tenantId/sync/poll-timing')
  @RequirePermission('view')
  pollTiming(@Param('tenantId') tenantId: string) {
    return this.polling.pollTiming(tenantId);
  }

  // ---------------- manual poll
  @Post(':tenantId/sync/poll-now')
  @RequirePermission('operate')
  async pollNow(@Param('tenantId') tenantId: string, @Req() req: AuthedRequest) {
    await this.audit.record('sync.poll_now', { tenantId, actor: actorOf(req) });
    return this.polling.pollTenant(tenantId);
  }

  @Post(':tenantId/sync/bill/:billId')
  @RequirePermission('operate')
  async syncBill(@Param('tenantId') tenantId: string, @Param('billId') billId: string, @Req() req: AuthedRequest) {
    if (!GUID.test(billId)) throw new BadRequestException('That bill ID is not valid. Use the invoice number instead.');
    await this.audit.record('sync.bill_requested', { tenantId, actor: actorOf(req), target: billId });
    const r = await this.jobs.enqueue(tenantId, 'BILL', billId, 'MANUAL');
    return { jobId: r.job.id, created: r.created };
  }

  /**
   * Re-sync by what people know: an invoice number (INV/ADS/2026/33) or a Clinicea bill ID. A number
   * is matched against bills already read from Clinicea (polling and webhooks store each one).
   */
  @Post(':tenantId/sync/bill')
  @RequirePermission('operate')
  async syncBillByRef(@Param('tenantId') tenantId: string, @Body() dto: BillRefDto, @Req() req: AuthedRequest) {
    const ref = dto.ref.trim();
    let billId = GUID.test(ref) ? ref : null;
    if (!billId) {
      const snap = await this.prisma.sourceSnapshot.findFirst({ where: { tenantId, kind: 'BILL', reference: ref }, select: { cliniceaId: true } });
      const link = snap ? null : await this.prisma.externalLink.findFirst({ where: { tenantId, entityType: 'INVOICE', reference: ref }, select: { cliniceaId: true } });
      billId = snap?.cliniceaId ?? link?.cliniceaId ?? null;
    }
    if (!billId || !GUID.test(billId)) {
      throw new BadRequestException(`Invoice ${ref} was not found. Click Poll now, wait a minute, then try again.`);
    }
    await this.audit.record('sync.bill_requested', { tenantId, actor: actorOf(req), target: billId, details: { ref } });
    const r = await this.jobs.enqueue(tenantId, 'BILL', billId, 'MANUAL');
    return { jobId: r.job.id, created: r.created, billId };
  }

  // ---------------- members
  @Get(':tenantId/members')
  @RequirePermission('people-view')
  async members(@Param('tenantId') tenantId: string) {
    const rows = await this.prisma.tenantUser.findMany({ where: { tenantId }, include: { user: true }, orderBy: { createdAt: 'asc' } });
    return rows.map((r) => ({ userId: r.userId, email: r.user.email, name: r.user.name, role: r.role, isActive: r.user.isActive, lastLoginAt: r.user.lastLoginAt }));
  }

  @Post(':tenantId/members')
  @RequirePermission('invite')
  async addMember(@Param('tenantId') tenantId: string, @Body() dto: MemberDto, @Req() req: AuthedRequest) {
    const actor = req.user as AuthUser;
    // A Super Admin who is not this clinic's admin can only hand the clinic to a Clinic Admin.
    if (!can(actor, tenantId, 'people')) {
      if (dto.role !== 'TENANT_ADMIN') throw new ForbiddenException('A Super Admin can add Clinic Admins only.');
      // Only to hand a new clinic over. Afterwards its Clinic Admin decides who has access, so a Super
      // Admin cannot give themselves a second account inside a clinic that is already running.
      if (await this.prisma.tenantUser.count({ where: { tenantId, role: 'TENANT_ADMIN' } })) {
        throw new ForbiddenException('This clinic already has a Clinic Admin, who adds and removes its users.');
      }
    }
    const email = dto.email.toLowerCase().trim();
    let user = await this.prisma.user.findUnique({ where: { email } });
    // Super Admins reach every clinic's configuration already; membership would also show them its data.
    if (user?.isSuperAdmin) throw new BadRequestException('This email belongs to a Super Admin, who can’t be added to a clinic.');
    if (!user) {
      if (!dto.password || !dto.name) throw new BadRequestException('This person is new to Clinic Sync. Enter their name and an initial password of at least 10 characters.');
      user = await this.prisma.user.create({ data: { email, name: dto.name, passwordHash: await AuthService.hashPassword(dto.password) } });
    }
    const existing = await this.prisma.tenantUser.findUnique({ where: { tenantId_userId: { tenantId, userId: user.id } } });
    if (existing?.role === 'TENANT_ADMIN' && dto.role !== 'TENANT_ADMIN') await this.keepOneClinicAdmin(tenantId, user.id);
    await this.prisma.tenantUser.upsert({
      where: { tenantId_userId: { tenantId, userId: user.id } },
      create: { tenantId, userId: user.id, role: dto.role },
      update: { role: dto.role },
    });
    await this.audit.record('tenant.member_added', { tenantId, actor: actorOf(req), target: email, details: { role: dto.role } });
    return { userId: user.id, email, role: dto.role };
  }

  /** A clinic must keep at least one Clinic Admin, or nobody could manage it. */
  private async keepOneClinicAdmin(tenantId: string, leavingUserId: string) {
    const admins = await this.prisma.tenantUser.findMany({ where: { tenantId, role: 'TENANT_ADMIN' }, select: { userId: true } });
    if (admins.length === 1 && admins[0]!.userId === leavingUserId) throw new BadRequestException('A clinic needs at least one Clinic Admin. Make someone else Clinic Admin first.');
  }

  @Delete(':tenantId/members/:userId')
  @RequirePermission('people')
  async removeMember(@Param('tenantId') tenantId: string, @Param('userId') userId: string, @Req() req: AuthedRequest) {
    if (userId === req.user?.id) throw new BadRequestException('You can’t remove yourself.');
    await this.keepOneClinicAdmin(tenantId, userId);
    await this.prisma.tenantUser.deleteMany({ where: { tenantId, userId } });
    await this.audit.record('tenant.member_removed', { tenantId, actor: actorOf(req), target: userId });
    return { ok: true };
  }
}

/**
 * After a timezone change, re-dates the stored Clinicea records so reconciliation uses the clinic's
 * days. Documents already in Wafeq keep their dates; the ones now on a different day are returned so
 * they can be corrected in Wafeq by hand (reconciliation will also flag those days).
 */
export async function redateSnapshots(prisma: PrismaService, tenantId: string, timezone: string) {
  const day = (d: Date | null) => d?.toISOString().slice(0, 10) ?? null;
  let changed = 0;
  const moved: { cliniceaId: string; kind: string; reference: string | null; from: string | null; to: string | null }[] = [];
  // In batches by id: a large clinic has many thousands of records, each with its raw JSON.
  const BATCH = 500;
  let after: string | undefined;
  for (;;) {
    const snaps = await prisma.sourceSnapshot.findMany({ where: { tenantId, ...(after ? { id: { gt: after } } : {}) }, orderBy: { id: 'asc' }, take: BATCH });
    if (!snaps.length) break;
    after = snaps[snaps.length - 1]!.id;
    for (const s of snaps) {
      const d = snapshotDates(s.kind, s.docType, (s.raw ?? {}) as Record<string, unknown>, timezone);
      if (day(d.docDate) === day(s.docDate) && day(d.reversalDate) === day(s.reversalDate)) continue;
      await prisma.sourceSnapshot.update({ where: { id: s.id }, data: d });
      changed++;
      if (day(d.docDate) !== day(s.docDate)) moved.push({ cliniceaId: s.cliniceaId, kind: s.kind, reference: s.reference, from: day(s.docDate), to: day(d.docDate) });
      // A voucher's second date is when the supplier bill was paid / the return refunded.
      if (s.kind === 'VOUCHER' && d.reversalDate && day(d.reversalDate) !== day(s.reversalDate)) moved.push({ cliniceaId: s.cliniceaId, kind: 'VOUCHER_PAYMENT', reference: s.reference, from: day(s.reversalDate), to: day(d.reversalDate) });
    }
  }
  // Wafeq documents dated on the old day (invoices, expenses, bills, debit notes, payments).
  const ids = [...new Set(moved.map((m) => m.cliniceaId))];
  const links: Awaited<ReturnType<typeof prisma.externalLink.findMany>> = [];
  for (let i = 0; i < ids.length; i += BATCH) links.push(...(await prisma.externalLink.findMany({ where: { tenantId, cliniceaId: { in: ids.slice(i, i + BATCH) }, NOT: { wafeqStatus: 'DELETED' } } })));
  const docTypes: Record<string, string[]> = { BILL: ['INVOICE'], PAYMENT: ['PAYMENT'], VOUCHER: ['EXPENSE', 'BILL', 'DEBIT_NOTE'], VOUCHER_PAYMENT: ['BILL_PAYMENT'] };
  const wafeqDatedDifferently = moved.flatMap((m) =>
    links
      .filter((l) => l.cliniceaId === m.cliniceaId && docTypes[m.kind]?.includes(l.entityType) && day(l.docDate) !== m.to)
      .map((l) => ({ document: l.reference ?? l.wafeqId, type: l.entityType, wafeqDate: day(l.docDate), cliniceaDate: m.to })),
  );
  return { snapshots: changed, wafeqDatedDifferently };
}

export async function readiness(prisma: PrismaService, tenantId: string) {
  const [c, w, clinics, taxes, income, modes, settings, expenseDefault, purchaseTaxDefault] = await Promise.all([
    prisma.cliniceaConnection.findUnique({ where: { tenantId } }),
    prisma.wafeqConnection.findUnique({ where: { tenantId } }),
    prisma.clinicMapping.findMany({ where: { tenantId } }),
    prisma.taxMapping.count({ where: { tenantId } }),
    prisma.incomeAccountMapping.count({ where: { tenantId, itemType: '*', itemCategory: '*' } }),
    prisma.paymentModeMapping.count({ where: { tenantId } }),
    prisma.tenantSettings.findUnique({ where: { tenantId } }),
    prisma.expenseAccountMapping.count({ where: { tenantId, accountHead: '*' } }),
    prisma.purchaseTaxMapping.count({ where: { tenantId, cliniceaTaxKey: '*' } }),
  ]);
  const items = [
    { key: 'clinicea', label: 'Clinicea connected', ok: c?.status === 'CONNECTED' },
    { key: 'webhook', label: 'Clinicea webhook URL generated', ok: !!c?.webhookTokenHash },
    { key: 'wafeq', label: 'Wafeq connected', ok: w?.status === 'CONNECTED' },
    { key: 'vat', label: 'Wafeq organisation has a VAT TRN', ok: w?.hasVatTrn === true },
    { key: 'clinics', label: 'Every enabled clinic has a cost centre', ok: clinics.length > 0 && clinics.filter((x) => x.enabled).every((x) => !!x.wafeqCostCenterId) },
    // A clinic whose Clinicea has no taxes at all (zero-rated services) has nothing to map.
    { key: 'taxes', label: 'Tax rates mapped', ok: taxes > 0 || (Array.isArray(c?.taxesJson) && c.taxesJson.length === 0 && !!c.referenceSyncedAt) },
    { key: 'income', label: 'Default income account set', ok: income > 0 },
    { key: 'payments', label: 'Payment modes mapped', ok: modes > 0 },
    { key: 'start', label: 'Sync start date set', ok: !!settings?.syncStartDate },
    // Only when the purchase side is switched on.
    ...(settings?.syncPurchases
      ? [
          { key: 'expenseDefault', label: 'Default expense account set', ok: expenseDefault > 0 },
          { key: 'purchaseTaxDefault', label: 'Default purchase VAT rate set', ok: purchaseTaxDefault > 0 },
        ]
      : []),
    ...(settings?.syncInventory
      ? [
          { key: 'inventoryAccount', label: 'Inventory account set', ok: !!settings.inventoryAccountId },
          { key: 'cogsAccount', label: 'Cost of goods sold account set', ok: !!settings.cogsAccountId },
          { key: 'inventoryPurchases', label: 'Supplier bills synced (needed for inventory)', ok: settings.syncPurchases },
        ]
      : []),
  ];
  return { ready: items.every((i) => i.ok), items };
}
