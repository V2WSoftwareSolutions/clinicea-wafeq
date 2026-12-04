import { cliniceaTaxKey } from '../integrations/clinicea.client';
import type { CliniceaBillItem, CliniceaVoucher } from '../integrations/clinicea.types';
import { placeOfSupplyFor } from '../sync/transform';

/**
 * Pure rules behind the Mappings screen: how submitted rows are normalised before saving, and how
 * Wafeq and Clinicea reference lists become dropdown options. No I/O, so they are unit-tested directly.
 */

export interface ClinicRowInput {
  cliniceaClinicId: string;
  clinicName: string;
  wafeqCostCenterId?: string | null;
  wafeqBranchId?: string | null;
  placeOfSupply?: string;
  enabled: boolean;
}
export interface IncomeRowInput {
  itemType: string;
  itemCategory: string;
  wafeqAccountId: string;
}
export interface ExpenseAccountRowInput {
  accountHead: string;
  wafeqAccountId: string;
}
export interface PurchaseTaxRowInput {
  cliniceaTaxKey: string;
  ratePercent: number;
  wafeqTaxRateId: string;
}

/** Asset accounts a purchase can be booked to: stock, prepayments, equipment. */
export const PURCHASE_ASSET_TYPES = ['INVENTORY', 'PREPAID_EXPENSES', 'PROPERTY_PLANT_AND_EQUIPMENT'];

/** Clinicea payment modes offered before any payment has been seen. */
export const DEFAULT_PAYMENT_MODES = ['Cash', 'Card', 'Bank Transfer', 'Cheque', 'Online'];

/** Wafeq tax rate as a percentage: the live API sends fractions (0.05), older data may hold percent (5). */
export function asPercent(rate: unknown): number {
  const n = Number(rate ?? 0);
  return n > 0 && n < 1 ? Math.round(n * 10_000) / 100 : n;
}

/** Empty IDs become null; a UAE clinic without a place of supply gets Dubai, others none. */
export function normaliseClinic(row: ClinicRowInput, country: string) {
  return {
    ...row,
    wafeqCostCenterId: row.wafeqCostCenterId || null,
    wafeqBranchId: row.wafeqBranchId || null,
    placeOfSupply: placeOfSupplyFor(country, row.placeOfSupply) ?? null,
  };
}

/** Blank item type or category means "any" (*). */
export function normaliseIncome(row: IncomeRowInput) {
  return { itemType: row.itemType || '*', itemCategory: row.itemCategory || '*', wafeqAccountId: row.wafeqAccountId };
}

/** Rows without an account are dropped; a blank head means "any" (*). */
export function normaliseExpenseAccounts(rows: ExpenseAccountRowInput[]) {
  return rows.filter((e) => e.wafeqAccountId).map((e) => ({ accountHead: e.accountHead.trim() || '*', wafeqAccountId: e.wafeqAccountId }));
}

/** Rows without a Wafeq rate are dropped; a blank key means "any" (*). */
export function normalisePurchaseTaxes(rows: PurchaseTaxRowInput[]) {
  return rows.filter((t) => t.wafeqTaxRateId).map((t) => ({ cliniceaTaxKey: t.cliniceaTaxKey || '*', ratePercent: t.ratePercent, wafeqTaxRateId: t.wafeqTaxRateId }));
}

type WafeqAccount = { id: string; account_code?: string | null; name_en?: string | null; classification?: string | null; account_type?: string | null; is_posting?: boolean | null };

export function accountOption(a: WafeqAccount) {
  return { id: a.id, label: `${a.account_code} · ${a.name_en}` };
}

/**
 * Accounts a purchase can be booked to: posting expense accounts, plus stock-like asset accounts.
 * Wafeq refuses headings such as "5 · Expenses", so non-posting accounts are left out.
 */
export function purchaseAccountOptions(expense: WafeqAccount[], asset: WafeqAccount[]) {
  return [...expense.filter((a) => a.is_posting !== false), ...asset.filter((a) => a.is_posting !== false && PURCHASE_ASSET_TYPES.includes(a.account_type ?? ''))].map((a) => ({
    ...accountOption(a),
    group: a.classification,
  }));
}

/** Inventory (stock) asset accounts, for the inventory valuation setting. */
export function inventoryAccountOptions(asset: WafeqAccount[]) {
  return asset.filter((a) => a.is_posting !== false && a.account_type === 'INVENTORY').map(accountOption);
}

/** Posting expense accounts, for cost of goods sold and stock adjustments. */
export function costAccountOptions(expense: WafeqAccount[]) {
  return expense.filter((a) => a.is_posting !== false).map(accountOption);
}

/** The live Wafeq API returns rates as fractions ("0.05" = 5%); shown and compared as percent. */
export function taxRateOption(t: { id: string; name: string; rate: unknown }) {
  const pct = asPercent(t.rate);
  return { id: t.id, label: `${t.name} (${pct}%)`, rate: pct };
}

/** Clinics that sent bills but are missing from Clinicea's organisation list, as [id, name]. */
export function clinicsFromBills(knownIds: Set<string>, bills: ({ OrganisationID?: string; OrganisationName?: string } | null)[]): [string, string][] {
  const found = new Map<string, string>();
  for (const b of bills) {
    if (b?.OrganisationID && !knownIds.has(b.OrganisationID)) found.set(b.OrganisationID, b.OrganisationName || b.OrganisationID);
  }
  return [...found];
}

/**
 * Taxes on bills already read that Clinicea's tax list doesn't include, as dropdown rows. Products
 * can carry a tax that is not in the tax list (live data, 2026-12-04: services "VAT - 5%", products
 * "VAT"); without this a bill failing with TAX_NOT_MAPPED had nothing to map on the Mappings screen.
 */
export function taxesFromBills(knownIds: Set<string>, bills: ({ BillItems?: CliniceaBillItem[] } | null)[]) {
  const found = new Map<string, { id: string; name: string; rate: number }>();
  for (const b of bills) {
    for (const i of b?.BillItems ?? []) {
      const key = cliniceaTaxKey(i);
      if (!key || knownIds.has(key) || found.has(key)) continue;
      found.set(key, { id: key, name: i.TaxName?.trim() || key, rate: Number(i.TaxRate ?? 0) });
    }
  }
  return [...found.values()];
}

/** Payment modes seen on synced payments, or the defaults when none were seen yet. */
export function paymentModesFrom(payments: ({ PaymentMode?: string } | null)[]): string[] {
  const modes = [...new Set(payments.map((p) => p?.PaymentMode).filter(Boolean) as string[])];
  return modes.length ? modes : DEFAULT_PAYMENT_MODES;
}

/** Clinicea tax percentage as a number ("5%" or 5 -> 5). */
export function cliniceaTaxRate(value: unknown): number {
  return Number(String(value ?? '0').replace('%', ''));
}

/** Expense heads and purchase tax names from vouchers, for the purchase mapping dropdowns. */
export function purchaseLookupsFrom(vouchers: (CliniceaVoucher | null | undefined)[]) {
  const heads = [...new Set(vouchers.map((v) => v?.AccountHead?.trim()).filter(Boolean) as string[])].sort();
  const taxNames = [...new Set(vouchers.map((v) => v?.TaxName?.trim()).filter(Boolean) as string[])].sort();
  return {
    expenseHeads: heads,
    purchaseTaxes: taxNames.map((n) => ({ key: `name:${n}`, name: n, rate: Number(/(\d+(?:\.\d+)?)\s*%/.exec(n)?.[1] ?? 0) })),
  };
}
