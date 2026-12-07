import { SyncError } from '../common/errors';
import { fmt, fromFils, toFils } from '../common/money';
import { cliniceaTaxKey } from '../integrations/clinicea.client';
import type { CliniceaBill, CliniceaBillItem } from '../integrations/clinicea.types';
import type { WafeqLineItem } from '../integrations/wafeq.client';

export interface MappingSet {
  clinics: { cliniceaClinicId: string; clinicName: string; wafeqCostCenterId: string | null; wafeqBranchId: string | null; placeOfSupply?: string | null; enabled: boolean }[];
  taxes: { cliniceaTaxId: string; cliniceaName: string; ratePercent: number; wafeqTaxRateId: string }[];
  income: { itemType: string; itemCategory: string; wafeqAccountId: string }[];
  paymentModes: { paymentMode: string; wafeqAccountId: string }[];
}

export interface BuiltLines {
  lines: WafeqLineItem[];
  /** Expected document total (tax inclusive) in fils, always positive. */
  totalFils: number;
  /** Expected VAT in fils, always positive. */
  taxFils: number;
  branch: string | null;
  costCenter: string | null;
  /** Wafeq PlaceOfSupplyEnum for the clinic's emirate; undefined outside the UAE. */
  placeOfSupply: string | undefined;
}

export const PLACES_OF_SUPPLY = ['ABU_DHABI', 'AJMAN', 'DUBAI', 'FUJAIRAH', 'RAS_AL_KHAIMAH', 'SHARJAH', 'UMM_AL_QUWAIN', 'OUTSIDE_UAE'];

/**
 * Place of supply for a clinic. It is a UAE VAT concept: a UAE clinic without one set defaults to
 * Dubai (the previous behaviour); clinics in other countries send none.
 */
export function placeOfSupplyFor(country: string, clinicValue: string | null | undefined): string | undefined {
  if (clinicValue) return clinicValue;
  return country === 'AE' ? 'DUBAI' : undefined;
}

export function clinicMapping(m: MappingSet, clinicId: string | undefined) {
  const c = m.clinics.find((x) => x.cliniceaClinicId === clinicId);
  if (!c) {
    throw new SyncError('CONFIGURATION', 'CLINIC_NOT_MAPPED', `Clinic ${clinicId ?? '(none)'} has no mapping. Add it under Mappings > Clinics.`, { clinicId });
  }
  if (c.enabled && !c.wafeqCostCenterId) {
    throw new SyncError('CONFIGURATION', 'COST_CENTER_NOT_MAPPED', `Clinic "${c.clinicName}" has no Wafeq cost centre.`, { clinicId });
  }
  return c;
}

/** True when the item found no mapping of its own and falls to the catch-all (any type, any category). */
export function usesDefaultIncome(m: MappingSet, item: CliniceaBillItem): boolean {
  const type = item.ItemType ?? '';
  const cat = item.ItemCategory ?? '';
  return !m.income.some((x) => (x.itemType === type || x.itemType === '*') && (x.itemCategory === cat || x.itemCategory === '*') && !(x.itemType === '*' && x.itemCategory === '*'));
}

export function incomeAccount(m: MappingSet, item: CliniceaBillItem): string {
  const type = item.ItemType ?? '';
  const cat = item.ItemCategory ?? '';
  const hit =
    m.income.find((x) => x.itemType === type && x.itemCategory === cat) ??
    m.income.find((x) => x.itemType === type && x.itemCategory === '*') ??
    m.income.find((x) => x.itemType === '*' && x.itemCategory === cat) ??
    m.income.find((x) => x.itemType === '*' && x.itemCategory === '*');
  if (!hit) {
    throw new SyncError('CONFIGURATION', 'INCOME_ACCOUNT_NOT_MAPPED', `No income account for item type "${type || '-'}", category "${cat || '-'}". Add a default under Mappings > Income accounts.`, { type, cat });
  }
  return hit.wafeqAccountId;
}

export function taxRate(m: MappingSet, item: CliniceaBillItem): string | null {
  const rate = Number(item.TaxRate ?? 0);
  const taxFils = Math.abs(toFils(item.TaxAmount));
  const key = cliniceaTaxKey(item);
  if (!key) {
    if (rate === 0 && taxFils === 0) return null;
    throw new SyncError('CONFIGURATION', 'TAX_NOT_IDENTIFIED', `Item "${item.ItemName}" carries tax but no Clinicea tax ID or name.`);
  }
  const hit = m.taxes.find((t) => t.cliniceaTaxId === key);
  if (!hit) {
    if (rate === 0 && taxFils === 0) return null;
    throw new SyncError('CONFIGURATION', 'TAX_NOT_MAPPED', `Clinicea tax "${item.TaxName ?? item.TaxID}" (${rate}%) is not mapped to a Wafeq tax rate.`, { taxId: key });
  }
  if (item.TaxRate !== undefined && item.TaxRate !== null && Math.abs(Number(hit.ratePercent) - rate) > 0.0001) {
    throw new SyncError('CONFIGURATION', 'TAX_RATE_MISMATCH', `Clinicea tax "${hit.cliniceaName}" is ${rate}% on this bill but mapped as ${hit.ratePercent}%.`, { taxId: key });
  }
  return hit.wafeqTaxRateId;
}

/**
 * Clinicea bill items -> Wafeq tax-inclusive line items.
 * unit_amount = item TotalAmount / Quantity (after discount, VAT included). When that doesn't divide
 * exactly to the fil, the line becomes quantity 1 with "x N" in the description, so the Wafeq total
 * equals the Clinicea total exactly.
 */
/**
 * Nets lines for the same item, batch, price and tax. The new bill of an exchange repeats each
 * returned item as a -1 line next to a +1 line (live data, 2026-12-04); summed by size they would
 * count twice. Pairs that cancel out are dropped; anything else keeps its net quantity and amounts.
 */
export function netBillItems(items: CliniceaBillItem[]): CliniceaBillItem[] {
  const groups = new Map<string, CliniceaBillItem>();
  const order: string[] = [];
  for (const i of items) {
    const key = [i.ItemID ?? i.ItemName, i.BatchNo ?? '', Number(i.SellingPrice ?? 0), cliniceaTaxKey(i) ?? '', Number(i.TaxRate ?? 0)].join('|');
    const g = groups.get(key);
    if (!g) {
      groups.set(key, { ...i });
      order.push(key);
      continue;
    }
    g.Quantity = Number(g.Quantity ?? 1) + Number(i.Quantity ?? 1);
    g.TotalAmount = fromFils(toFils(g.TotalAmount ?? 0) + toFils(i.TotalAmount ?? 0));
    g.TaxAmount = fromFils(toFils(g.TaxAmount ?? 0) + toFils(i.TaxAmount ?? 0));
    g.DiscountAmount = fromFils(toFils(g.DiscountAmount ?? 0) + toFils(i.DiscountAmount ?? 0));
    g.ItemTotal = g.TotalAmount;
  }
  const out = order.map((k) => groups.get(k)!).filter((g) => Number(g.Quantity ?? 0) !== 0 || toFils(g.TotalAmount ?? 0) !== 0);
  // Mixed signs left over (a refund line inside a sale) can't be one Wafeq document: stop, don't guess.
  const signs = new Set(out.map((g) => Math.sign(toFils(g.TotalAmount ?? 0))).filter((s) => s !== 0));
  if (signs.size > 1) {
    throw new SyncError('VALIDATION', 'MIXED_SIGN_LINES', `Bill has both positive and negative lines after netting (${out.map((g) => `${g.ItemName} ${g.Quantity}`).join(', ')}). Review it in Clinicea.`);
  }
  return out;
}

export function buildLines(bill: CliniceaBill, m: MappingSet, country = 'AE'): BuiltLines {
  const clinic = clinicMapping(m, bill.OrganisationID);
  const items = netBillItems(bill.BillItems ?? []);
  if (!items.length) throw new SyncError('VALIDATION', 'NO_ITEMS', `Bill ${bill.InvoiceNo} has no items.`);

  const lines: WafeqLineItem[] = [];
  let totalFils = 0;
  let taxFils = 0;
  for (const item of items) {
    const qty = Math.abs(Number(item.Quantity ?? 1)) || 1;
    const gross = item.TotalAmount ?? item.ItemTotal ?? Number(item.SellingPrice ?? 0) * qty - Number(item.DiscountAmount ?? 0);
    const grossFils = Math.abs(toFils(gross));
    const unitFils = grossFils / qty;
    const exact = Number.isInteger(unitFils);
    const name = [item.ItemName ?? 'Item', item.ItemCode ? `(${item.ItemCode})` : ''].filter(Boolean).join(' ');
    lines.push({
      description: exact ? name : `${name} × ${qty}`,
      quantity: exact ? qty : 1,
      unit_amount: fromFils(exact ? unitFils : grossFils),
      account: incomeAccount(m, item),
      tax_rate: taxRate(m, item),
      cost_center: clinic.wafeqCostCenterId,
    });
    totalFils += grossFils;
    taxFils += Math.abs(toFils(item.TaxAmount));
  }

  const billTotalFils = Math.abs(toFils(bill.BillTotal));
  if (bill.BillTotal !== undefined && bill.BillTotal !== null && billTotalFils !== totalFils) {
    throw new SyncError(
      'VALIDATION',
      'ITEMS_DONT_ADD_UP',
      `Bill ${bill.InvoiceNo}: items add up to ${fmt(totalFils)} but the bill total is ${fmt(billTotalFils)}. Bill-level discounts or round-off need review.`,
      { itemsTotal: fmt(totalFils), billTotal: fmt(billTotalFils) },
    );
  }
  return { lines, totalFils, taxFils, branch: clinic.wafeqBranchId, costCenter: clinic.wafeqCostCenterId, placeOfSupply: placeOfSupplyFor(country, clinic.placeOfSupply) };
}

/** Compares what Wafeq calculated with what Clinicea billed. */
export function checkTotals(expected: { totalFils: number; taxFils: number }, actual: { amount: number; tax_amount: number }, toleranceFils: number) {
  const dAmount = Math.abs(toFils(actual.amount) - expected.totalFils);
  const dTax = Math.abs(toFils(actual.tax_amount) - expected.taxFils);
  return {
    ok: dAmount <= toleranceFils && dTax <= toleranceFils,
    detail: {
      cliniceaTotal: fmt(expected.totalFils),
      wafeqTotal: fmt(toFils(actual.amount)),
      cliniceaVat: fmt(expected.taxFils),
      wafeqVat: fmt(toFils(actual.tax_amount)),
    },
  };
}

export function paymentAccount(m: MappingSet, mode: string | undefined): string {
  const key = (mode ?? '').trim();
  const hit = m.paymentModes.find((p) => p.paymentMode.toLowerCase() === key.toLowerCase()) ?? m.paymentModes.find((p) => p.paymentMode === '*');
  if (!hit) {
    throw new SyncError('CONFIGURATION', 'PAYMENT_MODE_NOT_MAPPED', `Payment mode "${key || '(blank)'}" is not mapped to a Wafeq payment account.`, { mode: key });
  }
  return hit.wafeqAccountId;
}

export function cleanEmail(v: string | undefined): string | undefined {
  const s = (v ?? '').trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : undefined;
}

/** Best-effort E.164 for UAE numbers; other formats pass through when they look like phone numbers. */
export function cleanPhone(v: string | undefined): string | undefined {
  const s = (v ?? '').replace(/[\s()-]/g, '');
  if (!s) return undefined;
  if (/^\+\d{7,15}$/.test(s)) return s;
  if (/^00\d{7,15}$/.test(s)) return '+' + s.slice(2);
  if (/^05\d{8}$/.test(s)) return '+971' + s.slice(1);
  if (/^9715\d{8}$/.test(s)) return '+' + s;
  if (/^\d{7,15}$/.test(s)) return s;
  return undefined;
}
