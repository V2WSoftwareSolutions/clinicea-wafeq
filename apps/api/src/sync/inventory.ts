import { createHash } from 'crypto';
import { SyncError } from '../common/errors';
import { fromFils, toFils } from '../common/money';
import type { CliniceaStockTransaction } from '../integrations/clinicea.types';
import type { WafeqManualJournalLine } from '../integrations/wafeq.client';

/**
 * Inventory valuation (perpetual). Stock received from suppliers is booked to the inventory account
 * on the supplier bill (purchase-engine). Everything that takes stock out (or puts it back) is read
 * from Clinicea's stock-movement feed, valued at the movement's buying price, and journalled once a
 * day per clinic:
 *
 *   stock used / sold          Dr cost of goods sold      Cr inventory
 *   expired / disposed / lost  Dr stock adjustment        Cr inventory
 *   stock-count difference     Dr/Cr stock adjustment     Cr/Dr inventory
 *   returned by a patient      reverses cost of goods sold
 *
 * So the inventory account in Wafeq always equals the value of stock still held: the closing stock.
 *
 * Clinicea does not document the values of StockDirection / TransactionType. The patterns below
 * cover the words seen in its UI and API (bills, reductions with reasons Disposed / Expired /
 * Transferred / Billed / Other, stock takes, sends between clinics). Anything else is UNKNOWN: it
 * is stored and shown for review, and never posted on a guess.
 */
export type MovementKind = 'PURCHASE' | 'SUPPLIER_RETURN' | 'TRANSFER' | 'CONSUMED' | 'SALES_RETURN' | 'LOSS' | 'GAIN' | 'STOCK_COUNT' | 'UNKNOWN';

/** Journal groups: which expense account a movement's cost goes to. */
export type CostGroup = 'COGS' | 'ADJUST';

/**
 * Wafeq manual-journal line amounts are signed. Wafeq's docs don't say which sign is the debit;
 * the usual convention (and Wafeq's journal-line read API) is debit positive. Verify on a sandbox
 * organisation before enabling for a live clinic: one posted day should show cost of goods sold
 * increased and inventory reduced.
 */
export const JOURNAL_DEBIT_SIGN = 1;

function text(t: Pick<CliniceaStockTransaction, 'StockDirection' | 'TransactionType'> & { VoucherType?: string; Reason?: string }) {
  return [t.StockDirection, t.TransactionType, t.VoucherType, t.Reason].filter(Boolean).join(' ').toLowerCase().replace(/[\s_-]+/g, '');
}

export function classifyStockMovement(t: Pick<CliniceaStockTransaction, 'StockDirection' | 'TransactionType' | 'SuppliedBy' | 'SuppliedTo' | 'SuppliedToID'> & { VoucherType?: string; Reason?: string; Quantity?: number }): MovementKind {
  // The party types are the clearest signal (live data, 2026-12-04): a receive is SuppliedBy
  // "Vendor" -> "Clinic" (StockDirection "ReceivedVendor"); a return is "Clinic" -> "Vendor"
  // (StockDirection "Returned", VoucherType "Rejection"); clinic to clinic is a transfer.
  const by = (t.SuppliedBy ?? '').toLowerCase();
  const to = (t.SuppliedTo ?? '').toLowerCase();
  if (by === 'vendor') return 'PURCHASE';
  if (to === 'vendor') return 'SUPPLIER_RETURN';
  if (by === 'clinic' && to === 'clinic') return 'TRANSFER';
  // Clinicea signs the quantity: negative = stock out, positive = stock back (live data, 2026-12-04).
  // Bill movements all say "NewBill-Stock Reduced" (StockDirection "AppNone", TransactionType "Bill"),
  // even the +1 of an exchange; a manual reduction (any reason: Expired, Disposed...) is
  // TransactionType "Adjustment", Reason "Stock Out". So for these two the sign decides.
  const tt = (t.TransactionType ?? '').toLowerCase().replace(/[\s_-]+/g, '');
  const q = Number(t.Quantity ?? 0);
  if (q !== 0 && Number.isFinite(q)) {
    if (tt === 'bill') return q < 0 ? 'CONSUMED' : 'SALES_RETURN';
    if (tt === 'adjustment' || tt === 'stockadjustment' || tt === 'reducestock' || tt === 'addstock') return q < 0 ? 'LOSS' : 'GAIN';
  }
  const s = text(t);
  if (!s) return 'UNKNOWN';
  // Supplier side: already booked by the supplier bill / debit note.
  if (/(received?|receive)(from)?vendor|purchase(order)?receiv|grn/.test(s)) return 'PURCHASE';
  if (/return(ed)?(to)?vendor|returnstock|debitnote/.test(s)) return 'SUPPLIER_RETURN';
  // Between the group's own clinics: value stays in inventory.
  if (/transfer|sendstock|sent(to)?clinic|(received?|receive)(from)?clinic|stockrequest/.test(s)) return 'TRANSFER';
  // Back from a patient (bill return / refund / cancelled bill).
  if (/(bill|sale|patient)(item)?return|return(ed)?(by|from)?(patient|bill)|creditnote|cancel/.test(s)) return 'SALES_RETURN';
  if (/expir|dispos|damag|lost|wast|writeoff|breakage/.test(s)) return 'LOSS';
  if (/stocktake|stockcount|physicalcount|countadjust/.test(s)) return 'STOCK_COUNT';
  if (/bill|sold|sale|consum|usage|used|dispens|treatment|procedure|prescription/.test(s)) return 'CONSUMED';
  if (/openingstock|addstock|stockadd|found|gain/.test(s)) return 'GAIN';
  // A bare reduction ("Other" reason) is stock gone without a sale.
  if (/reduc/.test(s)) return 'LOSS';
  return 'UNKNOWN';
}

export function costGroup(kind: MovementKind): CostGroup | null {
  if (kind === 'CONSUMED' || kind === 'SALES_RETURN') return 'COGS';
  if (kind === 'LOSS' || kind === 'GAIN' || kind === 'STOCK_COUNT') return 'ADJUST';
  return null;
}

/**
 * Cost leaving inventory in fils (positive = out, negative = back in). Uses the quantity's size for
 * kinds whose direction is known, and its sign for stock counts (negative = fewer than expected).
 */
export function movementValue(kind: MovementKind, quantity: number, buyingPrice: number | null | undefined): { fils: number; unpriced: boolean } {
  if (!costGroup(kind) || !Number.isFinite(quantity) || quantity === 0) return { fils: 0, unpriced: false };
  if (buyingPrice === null || buyingPrice === undefined || !Number.isFinite(Number(buyingPrice)) || Number(buyingPrice) <= 0) return { fils: 0, unpriced: true };
  const size = Math.round(Math.abs(quantity) * toFils(Number(buyingPrice)));
  if (kind === 'STOCK_COUNT') return { fils: quantity < 0 ? size : -size, unpriced: false };
  return { fils: kind === 'SALES_RETURN' || kind === 'GAIN' ? -size : size, unpriced: false };
}

/** Fields whose change alters the books (or the review list). */
export function movementHash(t: CliniceaStockTransaction): string {
  const parts = [t.StockDirection, t.TransactionType, t.Quantity, t.BuyingPrice, t.VoucherDate, t.ClinicID, t.InventoryID, t.BatchNo, t.IsDeleted ? 'D' : ''];
  return createHash('sha256').update(parts.map((x) => String(x ?? '')).join('|')).digest('hex').slice(0, 32);
}

export type Totals = Record<string, number>;

export const totalsKey = (group: CostGroup, clinicId: string | null | undefined) => `${group}|${clinicId ?? ''}`;

/** A day's cost by group and clinic, from its movements (deleted and excluded clinics left out). */
export function dayTotals(movements: { kind: string; clinicId: string | null; valueFils: number; isDeleted: boolean }[], excludedClinics: Set<string> = new Set()): Totals {
  const out: Totals = {};
  for (const m of movements) {
    const group = costGroup(m.kind as MovementKind);
    if (!group || m.isDeleted || !m.valueFils || (m.clinicId && excludedClinics.has(m.clinicId))) continue;
    const k = totalsKey(group, m.clinicId);
    out[k] = (out[k] ?? 0) + m.valueFils;
  }
  return out;
}

/** What still has to be posted: target minus everything already journalled for the day. */
export function totalsDelta(target: Totals, posted: Totals[]): Totals {
  const done: Totals = {};
  for (const p of posted) for (const [k, v] of Object.entries(p)) done[k] = (done[k] ?? 0) + Number(v);
  const out: Totals = {};
  for (const k of new Set([...Object.keys(target), ...Object.keys(done)])) {
    const d = (target[k] ?? 0) - (done[k] ?? 0);
    if (d !== 0) out[k] = d;
  }
  return out;
}

export interface InventoryAccounts {
  inventory: string;
  cogs: string;
  /** Null = use cogs. */
  adjustment: string | null;
}

/**
 * Balanced journal lines for a delta: for each (group, clinic), the expense side and the inventory
 * side, both on the clinic's cost centre. A positive delta is a cost (expense debited).
 */
export function journalLines(
  delta: Totals,
  accounts: InventoryAccounts,
  opts: { currency: string; day: string; clinic: (clinicId: string | null) => { name: string; costCenter: string | null; branch: string | null } },
): WafeqManualJournalLine[] {
  if (!accounts.inventory || !accounts.cogs) throw new SyncError('CONFIGURATION', 'INVENTORY_ACCOUNTS_NOT_SET', 'Choose the inventory and cost of goods sold accounts under Settings before inventory can be posted.');
  const lines: WafeqManualJournalLine[] = [];
  for (const [key, fils] of Object.entries(delta).sort(([a], [b]) => a.localeCompare(b))) {
    if (!fils) continue;
    const [group, clinicId] = key.split('|') as [CostGroup, string];
    const c = opts.clinic(clinicId || null);
    const what = group === 'COGS' ? (fils > 0 ? 'Stock used and sold' : 'Stock returned by patients') : fils > 0 ? 'Stock written off / count shortfall' : 'Stock count surplus';
    const description = `${what}, ${opts.day}${c.name ? ` · ${c.name}` : ''} (Clinicea)`;
    const amount = fromFils(Math.abs(fils));
    const expenseSign = (fils > 0 ? 1 : -1) * JOURNAL_DEBIT_SIGN;
    const base = { currency: opts.currency, description, cost_center: c.costCenter ?? undefined, branch: c.branch ?? undefined };
    lines.push({ ...base, account: group === 'COGS' ? accounts.cogs : accounts.adjustment || accounts.cogs, amount: expenseSign * amount, amount_to_bcy: expenseSign * amount });
    lines.push({ ...base, account: accounts.inventory, amount: -expenseSign * amount, amount_to_bcy: -expenseSign * amount });
  }
  return lines;
}

/** Bump when the classification or valuation rules change: stored movements are then re-evaluated. */
export const INVENTORY_RULES_VERSION = 2;

export const inventoryExt = (day: string, seq: number) => `cl-inv-${day}-${seq}`;
