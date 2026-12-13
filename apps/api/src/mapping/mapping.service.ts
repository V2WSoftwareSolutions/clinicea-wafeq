import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { RedisService } from '../common/redis.service';
import type { CliniceaBillItem, CliniceaVoucher } from '../integrations/clinicea.types';
import { ConnectionsService, wafeqLookupsKey } from '../integrations/connections.service';
import {
  accountOption,
  autoMappings,
  ClinicRowInput,
  costAccountOptions,
  inventoryAccountOptions,
  clinicsFromBills,
  cliniceaTaxRate,
  ExpenseAccountRowInput,
  IncomeRowInput,
  normaliseClinic,
  normaliseExpenseAccounts,
  normaliseIncome,
  normalisePurchaseTaxes,
  paymentModesFrom,
  purchaseAccountOptions,
  purchaseLookupsFrom,
  PurchaseTaxRowInput,
  taxRateOption,
  taxesFromBills,
} from './mapping.rules';

export interface MappingsInput {
  clinics?: ClinicRowInput[];
  taxes?: { cliniceaTaxId: string; cliniceaName: string; ratePercent: number; wafeqTaxRateId: string }[];
  income?: IncomeRowInput[];
  paymentModes?: { paymentMode: string; wafeqAccountId: string }[];
  expenseAccounts?: ExpenseAccountRowInput[];
  purchaseTaxes?: PurchaseTaxRowInput[];
}

const LOOKUP_CACHE_SECONDS = 300;

/** Reads and saves a tenant's mappings, and builds the dropdown lists from Wafeq and Clinicea. */
@Injectable()
export class MappingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly connections: ConnectionsService,
    private readonly redis: RedisService,
  ) {}

  /** In-flight lookups per tenant: two screens opening at once share one set of Wafeq calls. */
  private readonly loading = new Map<string, Promise<unknown>>();

  async get(tenantId: string) {
    const [clinics, taxes, income, paymentModes, expenseAccounts, purchaseTaxes] = await Promise.all([
      this.prisma.clinicMapping.findMany({ where: { tenantId }, orderBy: { clinicName: 'asc' } }),
      this.prisma.taxMapping.findMany({ where: { tenantId } }),
      this.prisma.incomeAccountMapping.findMany({ where: { tenantId } }),
      this.prisma.paymentModeMapping.findMany({ where: { tenantId }, orderBy: { paymentMode: 'asc' } }),
      this.prisma.expenseAccountMapping.findMany({ where: { tenantId }, orderBy: { accountHead: 'asc' } }),
      this.prisma.purchaseTaxMapping.findMany({ where: { tenantId }, orderBy: { cliniceaTaxKey: 'asc' } }),
    ]);
    return {
      clinics,
      taxes: taxes.map((t) => ({ ...t, ratePercent: Number(t.ratePercent) })),
      income,
      paymentModes,
      expenseAccounts,
      purchaseTaxes: purchaseTaxes.map((t) => ({ ...t, ratePercent: Number(t.ratePercent) })),
    };
  }

  /** Replaces each list that is sent, in one transaction. */
  async replace(tenantId: string, dto: MappingsInput) {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { country: true } });
    if (!tenant) throw new NotFoundException('This clinic was not found, or you don’t have access to it.');
    await this.prisma.$transaction(async (tx) => {
      if (dto.clinics) {
        await tx.clinicMapping.deleteMany({ where: { tenantId } });
        await tx.clinicMapping.createMany({ data: dto.clinics.map((c) => ({ tenantId, ...normaliseClinic(c, tenant.country) })) });
      }
      if (dto.taxes) {
        await tx.taxMapping.deleteMany({ where: { tenantId } });
        await tx.taxMapping.createMany({ data: dto.taxes.map((t) => ({ tenantId, ...t })) });
      }
      if (dto.income) {
        await tx.incomeAccountMapping.deleteMany({ where: { tenantId } });
        await tx.incomeAccountMapping.createMany({ data: dto.income.map((i) => ({ tenantId, ...normaliseIncome(i) })) });
      }
      if (dto.expenseAccounts) {
        await tx.expenseAccountMapping.deleteMany({ where: { tenantId } });
        await tx.expenseAccountMapping.createMany({ data: normaliseExpenseAccounts(dto.expenseAccounts).map((e) => ({ tenantId, ...e })) });
      }
      if (dto.purchaseTaxes) {
        await tx.purchaseTaxMapping.deleteMany({ where: { tenantId } });
        await tx.purchaseTaxMapping.createMany({ data: normalisePurchaseTaxes(dto.purchaseTaxes).map((t) => ({ tenantId, ...t })) });
      }
      if (dto.paymentModes) {
        await tx.paymentModeMapping.deleteMany({ where: { tenantId } });
        await tx.paymentModeMapping.createMany({ data: dto.paymentModes.map((p) => ({ tenantId, ...p })) });
      }
    });
    return this.get(tenantId);
  }

  /**
   * Live dropdown values from Wafeq (no hardcoded IDs). One load is 8+ Wafeq calls, so it is cached
   * for a few minutes per tenant; otherwise opening Mappings and Settings a few times used up the
   * tenant's Wafeq budget (shared with the sync). `fresh` skips the cache.
   */
  /**
   * Saves the mappings that have only one sensible answer, once both accounts are connected, so a
   * typical clinic only has to pick accounts that are real choices. Fills empty fields only.
   * Returns what was filled (empty when nothing was, or when a connection is missing).
   */
  async autoMap(tenantId: string): Promise<string[]> {
    const conn = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { country: true, clinicea: { select: { status: true } }, wafeq: { select: { status: true } } } });
    if (!conn || conn.clinicea?.status !== 'CONNECTED' || conn.wafeq?.status !== 'CONNECTED') return [];
    const [saved, w, c] = await Promise.all([this.get(tenantId), this.wafeqLookups(tenantId), this.cliniceaLookups(tenantId)]);
    const { changes, filled } = autoMappings(
      {
        clinics: saved.clinics.map((x) => ({ cliniceaClinicId: x.cliniceaClinicId, clinicName: x.clinicName, wafeqCostCenterId: x.wafeqCostCenterId, wafeqBranchId: x.wafeqBranchId, placeOfSupply: x.placeOfSupply ?? undefined, enabled: x.enabled })),
        taxes: saved.taxes.map((x) => ({ cliniceaTaxId: x.cliniceaTaxId, cliniceaName: x.cliniceaName, ratePercent: x.ratePercent, wafeqTaxRateId: x.wafeqTaxRateId })),
        income: saved.income.map((x) => ({ itemType: x.itemType, itemCategory: x.itemCategory, wafeqAccountId: x.wafeqAccountId })),
        paymentModes: saved.paymentModes.map((x) => ({ paymentMode: x.paymentMode, wafeqAccountId: x.wafeqAccountId })),
        purchaseTaxes: saved.purchaseTaxes.map((x) => ({ cliniceaTaxKey: x.cliniceaTaxKey, ratePercent: x.ratePercent, wafeqTaxRateId: x.wafeqTaxRateId })),
      },
      w,
      c,
      (conn.country ?? 'AE') === 'AE',
    );
    if (filled.length) await this.replace(tenantId, changes);
    return filled;
  }

  async wafeqLookups(tenantId: string, fresh = false) {
    const key = wafeqLookupsKey(tenantId);
    if (!fresh) {
      const cached = await this.redis.client.get(key).catch(() => null);
      if (cached) return JSON.parse(cached) as Awaited<ReturnType<MappingService['loadWafeqLookups']>>;
      const live = this.loading.get(tenantId);
      if (live) return live as ReturnType<MappingService['loadWafeqLookups']>;
    }
    const p = this.loadWafeqLookups(tenantId).finally(() => this.loading.delete(tenantId));
    this.loading.set(tenantId, p);
    const result = await p;
    await this.redis.client.set(key, JSON.stringify(result), 'EX', LOOKUP_CACHE_SECONDS).catch(() => undefined);
    return result;
  }

  private async loadWafeqLookups(tenantId: string) {
    const w = await this.connections.wafeq(tenantId);
    const [revenue, payment, taxRates, costCenters, branches, expense, asset, purchaseTaxRates] = await Promise.all([
      w.listAccounts({ classification: 'REVENUE' }),
      w.listAccounts({ is_payment_enabled: true }),
      w.listTaxRates(),
      w.listCostCenters(),
      w.listBranches().catch(() => []),
      w.listAccounts({ classification: 'EXPENSE' }),
      w.listAccounts({ classification: 'ASSET' }),
      // Live Wafeq tax types: SALES, PURCHASES, REVERSE_CHARGE, OUT_OF_SCOPE.
      Promise.all([w.listTaxRates('PURCHASES'), w.listTaxRates('REVERSE_CHARGE')]).then((r) => r.flat()).catch(() => []),
    ]);
    return {
      // Wafeq refuses heading accounts ("4 · Revenue") on invoice lines: offer posting accounts only.
      incomeAccounts: revenue.filter((a) => a.is_posting !== false).map(accountOption),
      paymentAccounts: payment.map(accountOption),
      expenseAccounts: purchaseAccountOptions(expense, asset),
      inventoryAccounts: inventoryAccountOptions(asset),
      costAccounts: costAccountOptions(expense),
      purchaseTaxRates: purchaseTaxRates.map(taxRateOption),
      taxRates: taxRates.map(taxRateOption),
      costCenters: costCenters.filter((c) => c.is_active !== false).map((c) => ({ id: c.id, label: c.name_en })),
      branches: branches.map((b) => ({ id: b.id, label: typeof b.name === 'string' ? b.name : b.name?.en ?? b.id })),
    };
  }

  async cliniceaLookups(tenantId: string) {
    // Stored lists, refreshed at most hourly (Clinicea's full-history feed can be read only once).
    let { clinics, taxes } = await this.connections.refreshReference(tenantId, { maxAgeMs: 3_600_000 });
    // Nothing to map yet (e.g. Clinicea's one-time list was already used): look at recent bills.
    if (!clinics.length || !taxes.length) ({ clinics, taxes } = await this.connections.discoverFromRecentBills(tenantId));
    const seenPayments = await this.prisma.sourceSnapshot.findMany({ where: { tenantId, kind: 'PAYMENT' }, select: { raw: true }, take: 500, orderBy: { updatedAt: 'desc' } });
    // Clinics that sent bills but are missing from Clinicea's organisation feed.
    const seenBills = await this.prisma.sourceSnapshot.findMany({ where: { tenantId, kind: 'BILL' }, select: { raw: true }, take: 1000, orderBy: { updatedAt: 'desc' } });
    const fromBills = clinicsFromBills(
      new Set(clinics.map((x) => x.ID)),
      seenBills.map((s) => s.raw as { OrganisationID?: string; OrganisationName?: string } | null),
    );
    return {
      clinics: [...clinics.map((x) => ({ id: x.ID, name: x.Name || x.OrganisationName || x.ID })), ...fromBills.map(([id, name]) => ({ id, name }))],
      taxes: [
        ...taxes.map((t) => ({ id: t.ID, name: t.Name ?? t.ID, rate: cliniceaTaxRate(t.TaxPercentage) })),
        ...taxesFromBills(new Set(taxes.map((t) => t.ID)), seenBills.map((s) => s.raw as { BillItems?: CliniceaBillItem[] } | null)),
      ],
      paymentModes: paymentModesFrom(seenPayments.map((s) => s.raw as { PaymentMode?: string } | null)),
      ...(await this.purchaseLookups(tenantId)),
    };
  }

  /**
   * Expense heads and purchase tax names, from vouchers already synced plus the last 30 days of the
   * voucher feed (a recent window, which Clinicea allows any number of times).
   */
  private async purchaseLookups(tenantId: string) {
    const raws = (await this.prisma.sourceSnapshot.findMany({ where: { tenantId, kind: 'VOUCHER' }, select: { raw: true }, take: 1000, orderBy: { updatedAt: 'desc' } })).map((s) => s.raw as unknown as CliniceaVoucher);
    try {
      const c = await this.connections.clinicea(tenantId);
      raws.push(...(await c.getVoucherChanges(new Date(Date.now() - 30 * 86_400_000), 1)));
    } catch {
      /* lookups still work from what was already synced */
    }
    return purchaseLookupsFrom(raws);
  }
}
