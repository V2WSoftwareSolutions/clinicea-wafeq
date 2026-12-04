import { Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { CryptoService } from '../common/crypto.service';
import { PrismaService } from '../common/prisma.service';
import { RedisService } from '../common/redis.service';
import type { CliniceaStockTransaction } from '../integrations/clinicea.types';
import { ConnectionsService } from '../integrations/connections.service';
import { localDate } from './classify';
import { classifyStockMovement, dayTotals, INVENTORY_RULES_VERSION, inventoryExt, journalLines, movementHash, movementValue, Totals, totalsDelta } from './inventory';

/** Closed days posted per tenant per run; a longer backlog continues on the next run. */
const DAYS_PER_RUN = 31;

function parseUtc(d: string | undefined): Date | null {
  if (!d) return null;
  const t = new Date(d + (/[zZ]|[+-]\d\d:?\d\d$/.test(d) ? '' : 'Z'));
  return Number.isNaN(t.getTime()) ? null : t;
}

const dayDate = (day: string) => new Date(day + 'T00:00:00Z');
const dayString = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Inventory valuation: stores Clinicea stock movements (from polling) and posts one Wafeq manual
 * journal per clinic-local day once that day has closed, moving the day's cost out of inventory.
 * A movement that arrives or changes after its day was posted produces a correcting journal for
 * the difference only, so the inventory account keeps matching Clinicea's stock value.
 */
@Injectable()
export class InventoryService {
  private readonly log = new Logger('Inventory');

  constructor(
    private readonly prisma: PrismaService,
    private readonly connections: ConnectionsService,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
    private readonly redis?: RedisService,
  ) {}

  /**
   * Re-evaluates stored movements with the current rules. Runs once per rules version per tenant
   * (INVENTORY_RULES_VERSION), so a classification fix also corrects movements already read: any
   * whose kind or value changes is marked dirty and its day gets a correcting journal.
   */
  async reclassify(tenantId: string, days = 120): Promise<number> {
    const key = `inv:rules:${tenantId}`;
    if (this.redis && (await this.redis.client.get(key).catch(() => null)) === String(INVENTORY_RULES_VERSION)) return 0;
    const rows = await this.prisma.stockMovement.findMany({
      where: { tenantId, day: { gte: new Date(Date.now() - days * 86_400_000) } },
      select: { id: true, kind: true, valueFils: true, unpriced: true, raw: true },
    });
    let changed = 0;
    for (const r of rows) {
      const t = r.raw as unknown as CliniceaStockTransaction;
      if (!t?.ID) continue; // re-dating markers carry no movement
      const kind = classifyStockMovement(t);
      const v = movementValue(kind, Number(t.Quantity ?? 0), t.BuyingPrice);
      if (kind === r.kind && BigInt(v.fils) === r.valueFils && v.unpriced === r.unpriced) continue;
      await this.prisma.stockMovement.update({ where: { id: r.id }, data: { kind, valueFils: BigInt(v.fils), unpriced: v.unpriced, dirty: true } });
      changed++;
    }
    if (changed) this.log.log({ msg: `Tenant ${tenantId}: re-evaluated ${changed} stock movement(s) with inventory rules v${INVENTORY_RULES_VERSION}`, tenantId, changed });
    await this.redis?.client.set(key, String(INVENTORY_RULES_VERSION)).catch(() => undefined);
    return changed;
  }

  /** Stores one movement from the feed; returns its change time for the poll bookmark. */
  async record(tenantId: string, timezone: string, t: CliniceaStockTransaction): Promise<Date | null> {
    const modified = parseUtc(t.ModifiedDatetime);
    if (!t.ID) return modified;
    const day = localDate(t.VoucherDate ?? t.ModifiedDatetime, timezone);
    if (!day) return modified;
    const hash = movementHash(t);
    const existing = await this.prisma.stockMovement.findUnique({ where: { tenantId_cliniceaId: { tenantId, cliniceaId: t.ID } }, select: { hash: true, day: true } });
    if (existing?.hash === hash) return modified;

    const kind = classifyStockMovement(t);
    const quantity = Number(t.Quantity ?? 0);
    const value = movementValue(kind, quantity, t.BuyingPrice);
    const data = {
      day: dayDate(day),
      clinicId: t.ClinicID || t.OrganisationID || null,
      kind,
      stockDirection: t.StockDirection ?? null,
      transactionType: t.TransactionType ?? null,
      inventoryId: t.InventoryID ?? null,
      inventoryName: t.InventoryName ?? null,
      batchNo: t.BatchNo ?? null,
      quantity,
      buyingPrice: t.BuyingPrice ?? null,
      valueFils: BigInt(value.fils),
      unpriced: value.unpriced,
      isDeleted: !!t.IsDeleted || t.DataStatus === 3,
      hash,
      dirty: true,
      raw: t as object,
    };
    await this.prisma.stockMovement.upsert({
      where: { tenantId_cliniceaId: { tenantId, cliniceaId: t.ID } },
      create: { tenantId, cliniceaId: t.ID, ...data },
      update: data,
    });
    // Moved to another day: the old day needs a correcting journal too.
    if (existing && dayString(existing.day) !== day) {
      await this.prisma.stockMovement.create({
        data: { tenantId, cliniceaId: `${t.ID}:moved:${hash.slice(0, 8)}`, day: existing.day, kind: 'UNKNOWN', quantity: 0, hash, dirty: true, isDeleted: true, raw: { movedTo: day } },
      });
    }
    return modified;
  }

  /** Posts every closed day with changes (before the clinic's today, from the sync start date). */
  async postClosedDays(tenantId: string, now = new Date()) {
    const tenant = await this.prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, include: { settings: true } });
    const s = tenant.settings;
    if (!s?.syncInventory) return { posted: 0, days: 0 };
    await this.reclassify(tenantId);
    const today = localDate(now.toISOString(), tenant.timezone)!;
    const from = s.syncStartDate ? dayString(s.syncStartDate) : '0000-01-01';
    const dirty = await this.prisma.stockMovement.findMany({
      where: { tenantId, dirty: true, day: { lt: dayDate(today), gte: dayDate(from) } },
      select: { day: true },
      distinct: ['day'],
      orderBy: { day: 'asc' },
      take: DAYS_PER_RUN,
    });
    let posted = 0;
    for (const { day } of dirty) if (await this.postDay(tenantId, dayString(day), tenant.currency)) posted++;
    if (posted) this.log.log({ msg: `Tenant ${tenantId}: posted ${posted} inventory journal(s)`, tenantId, posted });
    return { posted, days: dirty.length };
  }

  /** Brings Wafeq in line with one day's movements. Returns true when a journal was posted. */
  async postDay(tenantId: string, day: string, currency: string): Promise<boolean> {
    const started = new Date();
    const [settings, clinics, movements, journals] = await Promise.all([
      this.prisma.tenantSettings.findUniqueOrThrow({ where: { tenantId } }),
      this.prisma.clinicMapping.findMany({ where: { tenantId } }),
      this.prisma.stockMovement.findMany({ where: { tenantId, day: dayDate(day) }, select: { kind: true, clinicId: true, valueFils: true, isDeleted: true, unpriced: true } }),
      this.prisma.inventoryJournal.findMany({ where: { tenantId, day: dayDate(day) }, orderBy: { seq: 'asc' } }),
    ]);
    const excluded = new Set(clinics.filter((c) => !c.enabled).map((c) => c.cliniceaClinicId));
    // A journal recorded as pending (wafeqId '') was being posted when a run stopped: finish posting
    // exactly those amounts first, so what Wafeq holds always equals what is recorded here.
    const last = journals[journals.length - 1];
    const pending = last && !last.wafeqId ? last : null;
    const target = dayTotals(movements.map((m) => ({ ...m, valueFils: Number(m.valueFils) })), excluded);
    const delta = pending ? (pending.totals as Totals) : totalsDelta(target, journals.map((j) => j.totals as Totals));

    if (Object.keys(delta).length) {
      const seq = pending ? pending.seq : (last?.seq ?? 0) + 1;
      const externalId = inventoryExt(day, seq);
      if (!pending) await this.prisma.inventoryJournal.create({ data: { tenantId, day: dayDate(day), seq, wafeqId: '', externalId, totals: delta } });
      const wafeq = await this.connections.wafeq(tenantId);
      let journal = await wafeq.findManualJournal(externalId);
      if (!journal) {
        const byClinic = new Map(clinics.map((c) => [c.cliniceaClinicId, c]));
        const lines = journalLines(
          delta,
          { inventory: settings.inventoryAccountId ?? '', cogs: settings.cogsAccountId ?? '', adjustment: settings.stockAdjustmentAccountId },
          {
            currency,
            day,
            clinic: (id) => {
              const c = id ? byClinic.get(id) : undefined;
              return { name: c?.clinicName ?? '', costCenter: c?.wafeqCostCenterId ?? null, branch: c?.wafeqBranchId ?? null };
            },
          },
        );
        const unpriced = movements.filter((m) => m.unpriced && !m.isDeleted).length;
        journal = await wafeq.createManualJournal(
          {
            date: day,
            reference: seq === 1 ? `Clinicea stock ${day}` : `Clinicea stock ${day} (correction ${seq - 1})`,
            notes: `Inventory used, sold and adjusted in Clinicea on ${day}, at buying price.${unpriced ? ` ${unpriced} movement(s) had no buying price and are not included.` : ''}`,
            external_id: externalId,
            line_items: lines,
          },
          this.crypto.idempotencyKey(tenantId, 'inventory-journal', day, String(seq)),
        );
      }
      await this.prisma.inventoryJournal.update({ where: { tenantId_day_seq: { tenantId, day: dayDate(day), seq } }, data: { wafeqId: journal.id } });
      await this.audit.record('inventory.journal_posted', { tenantId, target: journal.id, details: { day, seq, totals: delta } });
      // A finished pending journal may not cover later changes: leave the day dirty for the next pass.
      if (pending) return true;
    }
    // Only what was read above: a movement changed while this ran stays dirty for the next run.
    await this.prisma.stockMovement.updateMany({ where: { tenantId, day: dayDate(day), dirty: true, updatedAt: { lte: started } }, data: { dirty: false } });
    return Object.keys(delta).length > 0;
  }

  /** Recent days for review: cost by kind, what was posted, and movements that need attention. */
  async summary(tenantId: string, days = 14) {
    const since = new Date(Date.now() - days * 86_400_000);
    const [groups, journals, attention] = await Promise.all([
      this.prisma.stockMovement.groupBy({ by: ['day', 'kind'], where: { tenantId, day: { gte: since }, isDeleted: false }, _sum: { valueFils: true }, _count: true, orderBy: { day: 'desc' } }),
      this.prisma.inventoryJournal.findMany({ where: { tenantId, day: { gte: since } }, orderBy: [{ day: 'desc' }, { seq: 'asc' }] }),
      this.prisma.stockMovement.findMany({
        where: { tenantId, isDeleted: false, OR: [{ kind: 'UNKNOWN' }, { unpriced: true }], day: { gte: since } },
        orderBy: { day: 'desc' },
        take: 50,
        select: { day: true, kind: true, stockDirection: true, transactionType: true, inventoryName: true, batchNo: true, quantity: true, buyingPrice: true, unpriced: true, clinicId: true },
      }),
    ]);
    const byDay = new Map<string, { day: string; kinds: Record<string, { count: number; valueFils: number }>; journals: { seq: number; wafeqId: string; totals: unknown }[] }>();
    const row = (d: string) => byDay.get(d) ?? byDay.set(d, { day: d, kinds: {}, journals: [] }).get(d)!;
    for (const g of groups) row(dayString(g.day)).kinds[g.kind] = { count: g._count, valueFils: Number(g._sum.valueFils ?? 0) };
    for (const j of journals) row(dayString(j.day)).journals.push({ seq: j.seq, wafeqId: j.wafeqId, totals: j.totals });
    return {
      days: [...byDay.values()].sort((a, b) => b.day.localeCompare(a.day)),
      attention: attention.map((a) => ({ ...a, day: dayString(a.day), quantity: Number(a.quantity), buyingPrice: a.buyingPrice === null ? null : Number(a.buyingPrice) })),
    };
  }
}
