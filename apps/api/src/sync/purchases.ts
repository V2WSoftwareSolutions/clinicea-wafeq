import { createHash } from 'crypto';
import { SyncError } from '../common/errors';
import { fmt, fromFils, toFils } from '../common/money';
import type { CliniceaStockTransaction, CliniceaVoucher } from '../integrations/clinicea.types';
import type { WafeqLineItem } from '../integrations/wafeq.client';

/**
 * Purchase side of the integration. Everything arrives through Clinicea's income/expense voucher feed
 * (verified on live data, 2026-12-02):
 *
 *  - EXPENSE          a manual expense ("Expense", no link). Paid when PaymentDate is set  -> Wafeq expense
 *  - STOCK_BILL       stock received from a vendor (Expense, LinkType "ReceivedStock")       -> Wafeq bill
 *  - SUPPLIER_BILL    an unpaid expense owed to a vendor (no stock link)                     -> Wafeq bill
 *  - SUPPLIER_RETURN  stock returned to a vendor (Income, LinkType "DebitNote")              -> Wafeq debit note
 *  - OTHER_INCOME     any other income voucher: not synced (no agreed treatment yet)
 *  - DELETED          removed in Clinicea: the Wafeq document is deleted where Wafeq allows it
 */
export type VoucherKind = 'EXPENSE' | 'STOCK_BILL' | 'SUPPLIER_BILL' | 'SUPPLIER_RETURN' | 'OTHER_INCOME' | 'DELETED';

export interface PurchaseMappings {
  /** Clinicea AccountHead -> Wafeq account; "*" is the default. */
  expenseAccounts: { accountHead: string; wafeqAccountId: string }[];
  /** Clinicea tax key -> Wafeq purchase tax rate; "*" is the default (stock vouchers carry no tax name). */
  purchaseTaxes: { cliniceaTaxKey: string; ratePercent: number; wafeqTaxRateId: string }[];
}

/** Clinicea writes "0001-01-01T00:00:00Z" for "not paid yet". */
export function isPaid(v: Pick<CliniceaVoucher, 'PaymentDate'>): boolean {
  const y = Number((v.PaymentDate ?? '').slice(0, 4));
  return Number.isFinite(y) && y > 1900;
}

export function classifyVoucher(v: CliniceaVoucher): VoucherKind {
  if (v.IsDeleted || v.DataStatus === 3) return 'DELETED';
  const type = (v.VoucherType ?? '').toLowerCase();
  const link = (v.LinkType ?? '').toLowerCase();
  if (type === 'income') return /debit/.test(link) ? 'SUPPLIER_RETURN' : 'OTHER_INCOME';
  if (/receivedstock|receivestock|stockreceiv/.test(link)) return 'STOCK_BILL';
  if (!isPaid(v) && /vendor/i.test(v.SuppliedBy ?? '') && v.SuppliedByID) return 'SUPPLIER_BILL';
  return 'EXPENSE';
}

/** The vendor a voucher is with: the supplier for purchases, the receiver for returns. */
export function voucherVendor(v: CliniceaVoucher, kind: VoucherKind): { id: string; name: string } | null {
  const id = kind === 'SUPPLIER_RETURN' ? v.SuppliedToID : v.SuppliedByID;
  const name = kind === 'SUPPLIER_RETURN' ? v.SuppliedToName : v.SuppliedByName;
  return id ? { id, name: name || 'Supplier' } : null;
}

/** The clinic a voucher belongs to (ClinicID, else the clinic side of the movement). */
export function voucherClinic(v: CliniceaVoucher, kind: VoucherKind): string | undefined {
  return v.ClinicID || (kind === 'SUPPLIER_RETURN' ? v.SuppliedByID : v.SuppliedToID) || v.OrganisationID || undefined;
}

/** Fields whose change matters to Wafeq. */
export function voucherHash(v: CliniceaVoucher): string {
  const parts = [v.VoucherType, v.Amount, v.VoucherDate, v.AccountHead, v.TaxName, isPaid(v) ? v.PaymentDate : '', v.PaymentMode, v.SuppliedByID, v.SuppliedToID, v.LinkTypeID, v.IsDeleted ? 'D' : ''];
  return createHash('sha256').update(parts.map((x) => String(x ?? '')).join('|')).digest('hex').slice(0, 32);
}

export function expenseAccount(m: PurchaseMappings, head: string | undefined): string {
  const h = (head ?? '').trim();
  const hit = m.expenseAccounts.find((x) => x.accountHead.toLowerCase() === h.toLowerCase() && h) ?? m.expenseAccounts.find((x) => x.accountHead === '*');
  if (!hit) {
    throw new SyncError('CONFIGURATION', 'EXPENSE_ACCOUNT_NOT_MAPPED', `Expense head "${h || '-'}" has no Wafeq account. Add it (or a default) under Mappings > Purchases.`, { head: h });
  }
  return hit.wafeqAccountId;
}

/**
 * Wafeq purchase tax for a voucher. Manual expenses name their tax (TaxName); none means no VAT.
 * Stock vouchers and returns never carry a tax name, so they use the default ("*") rate.
 */
/** Purchase tax mapping row for vouchers that carry no VAT. */
export const NO_VAT_KEY = 'none';

export function purchaseTax(m: PurchaseMappings, v: CliniceaVoucher, kind: VoucherKind): { id: string; ratePercent: number } | null {
  const name = v.TaxName?.trim();
  if (kind === 'EXPENSE' || kind === 'SUPPLIER_BILL') {
    if (!name) {
      // No VAT on the voucher. Wafeq still needs a tax rate on every expense: the "No VAT" mapping
      // (a 0% / out-of-scope purchase rate). Supplier bill lines may go without one.
      const none = m.purchaseTaxes.find((t) => t.cliniceaTaxKey === NO_VAT_KEY);
      if (none) return { id: none.wafeqTaxRateId, ratePercent: Number(none.ratePercent) };
      if (kind === 'EXPENSE') {
        throw new SyncError('CONFIGURATION', 'NO_VAT_RATE_NOT_MAPPED', `Expense ${v.InvoiceNo} has no VAT, and Wafeq needs a tax rate on every expense. Map "No VAT" to a 0% or out-of-scope purchase rate under Mappings > Purchases.`);
      }
      return null;
    }
    const hit = m.purchaseTaxes.find((t) => t.cliniceaTaxKey === `name:${name}`) ?? m.purchaseTaxes.find((t) => t.cliniceaTaxKey === '*');
    if (!hit) throw new SyncError('CONFIGURATION', 'PURCHASE_TAX_NOT_MAPPED', `Clinicea tax "${name}" on expense ${v.InvoiceNo} has no Wafeq purchase tax rate. Add it under Mappings > Purchases.`, { tax: name });
    return { id: hit.wafeqTaxRateId, ratePercent: Number(hit.ratePercent) };
  }
  const def = m.purchaseTaxes.find((t) => t.cliniceaTaxKey === '*');
  return def ? { id: def.wafeqTaxRateId, ratePercent: Number(def.ratePercent) } : null;
}

export interface PurchaseLines {
  lines: WafeqLineItem[];
  taxAmountType: 'TAX_INCLUSIVE' | 'TAX_EXCLUSIVE';
  /** Expected Wafeq total in fils (always positive). */
  totalFils: number;
  /** "items" when built from the stock movements, "single" when one line carries the whole amount. */
  source: 'items' | 'single';
}

/**
 * Lines for a stock bill or return. The voucher only has the VAT-inclusive total; item names,
 * quantities and before-tax buying prices come from the stock movements. Item lines are used only
 * when they add up to the voucher total (with the default VAT rate, or with no VAT); otherwise one
 * VAT-inclusive line carries the total, so the Wafeq document always equals what Clinicea recorded.
 */
export function buildPurchaseLines(opts: {
  totalFils: number;
  txs: Pick<CliniceaStockTransaction, 'InventoryName' | 'BatchNo' | 'Quantity' | 'BuyingPrice'>[];
  account: string;
  costCenter: string | null;
  tax: { id: string; ratePercent: number } | null;
  fallbackDescription: string;
}): PurchaseLines {
  const { totalFils, txs, account, costCenter, tax } = opts;
  const priced = txs.filter((t) => Number(t.Quantity) && t.BuyingPrice !== undefined && t.BuyingPrice !== null);
  if (priced.length && priced.length === txs.length) {
    const netFils = priced.reduce((s, t) => s + Math.round(Math.abs(Number(t.Quantity)) * toFils(t.BuyingPrice!)), 0);
    // Wafeq rounds VAT per line; allow one fil per line.
    const vatFils = tax ? priced.reduce((s, t) => s + Math.round((Math.abs(Number(t.Quantity)) * toFils(t.BuyingPrice!) * tax.ratePercent) / 100), 0) : 0;
    const asItems = (rateId: string | null): PurchaseLines => ({
      lines: priced.map((t) => ({
        description: [t.InventoryName ?? 'Item', t.BatchNo ? `(batch ${t.BatchNo})` : ''].filter(Boolean).join(' '),
        quantity: Math.abs(Number(t.Quantity)),
        unit_amount: Number(t.BuyingPrice),
        account,
        tax_rate: rateId,
        cost_center: costCenter,
      })),
      taxAmountType: 'TAX_EXCLUSIVE',
      totalFils,
      source: 'items',
    });
    if (tax && Math.abs(netFils + vatFils - totalFils) <= priced.length) return asItems(tax.id);
    if (Math.abs(netFils - totalFils) <= priced.length) return asItems(null);
  }
  return {
    lines: [{ description: opts.fallbackDescription, quantity: 1, unit_amount: fromFils(totalFils), account, tax_rate: tax?.id ?? null, cost_center: costCenter }],
    taxAmountType: 'TAX_INCLUSIVE',
    totalFils,
    source: 'single',
  };
}

/** A short description of the difference, for error messages. */
export function describeTotals(expectedFils: number, wafeqAmount: number) {
  return `Clinicea ${fmt(expectedFils)} vs Wafeq ${fmt(toFils(wafeqAmount))}`;
}
