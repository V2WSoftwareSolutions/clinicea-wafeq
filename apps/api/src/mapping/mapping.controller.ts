import { Body, Controller, Get, Param, Put, Req } from '@nestjs/common';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsNumber, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';
import { AuditService } from '../audit/audit.service';
import { actorOf, AuthedRequest, RequirePermission } from '../auth/auth.types';
import { PrismaService } from '../common/prisma.service';
import { ConnectionsService } from '../integrations/connections.service';
import type { CliniceaVoucher } from '../integrations/clinicea.types';
import { PLACES_OF_SUPPLY } from '../sync/transform';

class ClinicRow {
  @IsString() cliniceaClinicId!: string;
  @IsString() @MaxLength(200) clinicName!: string;
  @IsOptional() @IsString() wafeqCostCenterId?: string | null;
  @IsOptional() @IsString() wafeqBranchId?: string | null;
  @IsOptional() @IsIn(PLACES_OF_SUPPLY) placeOfSupply?: string;
  @IsBoolean() enabled!: boolean;
}
class TaxRow {
  @IsString() cliniceaTaxId!: string;
  @IsString() cliniceaName!: string;
  @IsNumber() ratePercent!: number;
  @IsString() wafeqTaxRateId!: string;
}
class IncomeRow {
  @IsString() itemType!: string;
  @IsString() itemCategory!: string;
  @IsString() wafeqAccountId!: string;
}
class PaymentRow {
  @IsString() @MaxLength(100) paymentMode!: string;
  @IsString() wafeqAccountId!: string;
}
class ExpenseAccountRow {
  @IsString() @MaxLength(191) accountHead!: string;
  @IsString() wafeqAccountId!: string;
}
class PurchaseTaxRow {
  @IsString() @MaxLength(191) cliniceaTaxKey!: string;
  @IsNumber() ratePercent!: number;
  @IsString() wafeqTaxRateId!: string;
}
class MappingsDto {
  @IsOptional() @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => ExpenseAccountRow) expenseAccounts?: ExpenseAccountRow[];
  @IsOptional() @IsArray() @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => PurchaseTaxRow) purchaseTaxes?: PurchaseTaxRow[];
  @IsOptional() @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => ClinicRow) clinics?: ClinicRow[];
  @IsOptional() @IsArray() @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => TaxRow) taxes?: TaxRow[];
  @IsOptional() @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => IncomeRow) income?: IncomeRow[];
  @IsOptional() @IsArray() @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => PaymentRow) paymentModes?: PaymentRow[];
}

@Controller('api/tenants/:tenantId')
export class MappingController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly connections: ConnectionsService,
    private readonly audit: AuditService,
  ) {}

  @Get('mappings')
  @RequirePermission('view')
  async get(@Param('tenantId') tenantId: string) {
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
  @Put('mappings')
  @RequirePermission('configure')
  async put(@Param('tenantId') tenantId: string, @Body() dto: MappingsDto, @Req() req: AuthedRequest) {
    await this.prisma.$transaction(async (tx) => {
      if (dto.clinics) {
        await tx.clinicMapping.deleteMany({ where: { tenantId } });
        await tx.clinicMapping.createMany({ data: dto.clinics.map((c) => ({ tenantId, ...c, wafeqCostCenterId: c.wafeqCostCenterId || null, wafeqBranchId: c.wafeqBranchId || null, placeOfSupply: c.placeOfSupply || 'DUBAI' })) });
      }
      if (dto.taxes) {
        await tx.taxMapping.deleteMany({ where: { tenantId } });
        await tx.taxMapping.createMany({ data: dto.taxes.map((t) => ({ tenantId, ...t })) });
      }
      if (dto.income) {
        await tx.incomeAccountMapping.deleteMany({ where: { tenantId } });
        await tx.incomeAccountMapping.createMany({ data: dto.income.map((i) => ({ tenantId, itemType: i.itemType || '*', itemCategory: i.itemCategory || '*', wafeqAccountId: i.wafeqAccountId })) });
      }
      if (dto.expenseAccounts) {
        await tx.expenseAccountMapping.deleteMany({ where: { tenantId } });
        await tx.expenseAccountMapping.createMany({ data: dto.expenseAccounts.filter((e) => e.wafeqAccountId).map((e) => ({ tenantId, accountHead: e.accountHead.trim() || '*', wafeqAccountId: e.wafeqAccountId })) });
      }
      if (dto.purchaseTaxes) {
        await tx.purchaseTaxMapping.deleteMany({ where: { tenantId } });
        await tx.purchaseTaxMapping.createMany({ data: dto.purchaseTaxes.filter((t) => t.wafeqTaxRateId).map((t) => ({ tenantId, cliniceaTaxKey: t.cliniceaTaxKey || '*', ratePercent: t.ratePercent, wafeqTaxRateId: t.wafeqTaxRateId })) });
      }
      if (dto.paymentModes) {
        await tx.paymentModeMapping.deleteMany({ where: { tenantId } });
        await tx.paymentModeMapping.createMany({ data: dto.paymentModes.map((p) => ({ tenantId, ...p })) });
      }
    });
    await this.audit.record('mappings.updated', { tenantId, actor: actorOf(req), details: dto });
    return this.get(tenantId);
  }

  /** Live dropdown values from Wafeq (no hardcoded IDs). */
  @Get('lookups/wafeq')
  @RequirePermission('view')
  async wafeq(@Param('tenantId') tenantId: string) {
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
      incomeAccounts: revenue.map((a) => ({ id: a.id, label: `${a.account_code} · ${a.name_en}` })),
      paymentAccounts: payment.map((a) => ({ id: a.id, label: `${a.account_code} · ${a.name_en}` })),
      // Purchase side: expense accounts, plus asset accounts for stock kept as inventory.
      // Only posting accounts (Wafeq refuses headings such as "5 · Expenses"); for assets, stock-like types.
      expenseAccounts: [...expense.filter((a) => a.is_posting !== false), ...asset.filter((a) => a.is_posting !== false && PURCHASE_ASSET_TYPES.includes(a.account_type ?? ''))].map((a) => ({ id: a.id, label: `${a.account_code} · ${a.name_en}`, group: a.classification })),
      purchaseTaxRates: purchaseTaxRates.map((t) => {
        const pct = asPercent(t.rate);
        return { id: t.id, label: `${t.name} (${pct}%)`, rate: pct };
      }),
      // The live Wafeq API returns rates as fractions ("0.05" = 5%); show and compare them as percent.
      taxRates: taxRates.map((t) => {
        const pct = asPercent(t.rate);
        return { id: t.id, label: `${t.name} (${pct}%)`, rate: pct };
      }),
      costCenters: costCenters.filter((c) => c.is_active !== false).map((c) => ({ id: c.id, label: c.name_en })),
      branches: branches.map((b) => ({ id: b.id, label: typeof b.name === 'string' ? b.name : b.name?.en ?? b.id })),
    };
  }

  @Get('lookups/clinicea')
  @RequirePermission('view')
  async clinicea(@Param('tenantId') tenantId: string) {
    // Stored lists, refreshed at most hourly (Clinicea's full-history feed can be read only once).
    let { clinics, taxes } = await this.connections.refreshReference(tenantId, { maxAgeMs: 3_600_000 });
    // Nothing to map yet (e.g. Clinicea's one-time list was already used): look at recent bills.
    if (!clinics.length || !taxes.length) ({ clinics, taxes } = await this.connections.discoverFromRecentBills(tenantId));
    const seenModes = await this.prisma.sourceSnapshot.findMany({ where: { tenantId, kind: 'PAYMENT' }, select: { raw: true }, take: 500, orderBy: { updatedAt: 'desc' } });
    const modes = [...new Set(seenModes.map((s) => (s.raw as { PaymentMode?: string })?.PaymentMode).filter(Boolean))];
    // Clinics that sent bills but are missing from Clinicea's organisation feed.
    const seenBills = await this.prisma.sourceSnapshot.findMany({ where: { tenantId, kind: 'BILL' }, select: { raw: true }, take: 1000, orderBy: { updatedAt: 'desc' } });
    const known = new Set(clinics.map((x) => x.ID));
    const fromBills = new Map<string, string>();
    for (const s of seenBills) {
      const b = s.raw as { OrganisationID?: string; OrganisationName?: string } | null;
      if (b?.OrganisationID && !known.has(b.OrganisationID)) fromBills.set(b.OrganisationID, b.OrganisationName || b.OrganisationID);
    }
    return {
      clinics: [
        ...clinics.map((x) => ({ id: x.ID, name: x.Name || x.OrganisationName || x.ID })),
        ...[...fromBills].map(([id, name]) => ({ id, name })),
      ],
      taxes: taxes.map((t) => ({ id: t.ID, name: t.Name ?? t.ID, rate: Number(String(t.TaxPercentage ?? '0').replace('%', '')) })),
      paymentModes: modes.length ? modes : ['Cash', 'Card', 'Bank Transfer', 'Cheque', 'Online'],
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
    const heads = [...new Set(raws.map((v) => v?.AccountHead?.trim()).filter(Boolean) as string[])].sort();
    const taxNames = [...new Set(raws.map((v) => v?.TaxName?.trim()).filter(Boolean) as string[])].sort();
    return {
      expenseHeads: heads,
      purchaseTaxes: taxNames.map((n) => ({ key: `name:${n}`, name: n, rate: Number(/(\d+(?:\.\d+)?)\s*%/.exec(n)?.[1] ?? 0) })),
    };
  }
}

/** Asset accounts a purchase can be booked to: stock, prepayments, equipment. */
const PURCHASE_ASSET_TYPES = ['INVENTORY', 'PREPAID_EXPENSES', 'PROPERTY_PLANT_AND_EQUIPMENT'];

/** Wafeq tax rate as a percentage: the live API sends fractions (0.05), older data and the mock send percent (5). */
export function asPercent(rate: unknown): number {
  const n = Number(rate ?? 0);
  return n > 0 && n < 1 ? Math.round(n * 10_000) / 100 : n;
}
