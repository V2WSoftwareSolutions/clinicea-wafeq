import { createHash } from 'crypto';
import type { CliniceaBill, CliniceaPayment } from '../integrations/clinicea.types';
import { cliniceaTaxKey } from '../integrations/clinicea.client';

/**
 * How a Clinicea bill is treated in Wafeq.
 *
 * Clinicea publishes BillType and BillStatus as free strings without a documented list of values
 * (open question Q3 in the analysis). The rules below match on keywords so they hold for the usual
 * wordings; they are the single place to adjust once real values are confirmed.
 */
export type BillKind =
  | 'NOT_FINANCIAL' // quotation, proforma, authorisation: never synced
  | 'INVOICE' // normal bill (also the new bill of an exchange)
  | 'RETURN' // sale return / refund bill linked to an original by BillParentID
  | 'WRITE_OFF' // negative "Adjustment" bill created when the balance of a bill is written off
  | 'CANCELLED'
  | 'EXCHANGED' // the original bill that was exchanged for a new one
  | 'DELETED';

export function classifyBill(b: CliniceaBill): BillKind {
  const type = (b.BillType ?? '').toLowerCase();
  const status = (b.BillStatus ?? '').toLowerCase();
  if (b.IsDeleted || b.DataStatus === 3 || /delet/.test(status)) return 'DELETED';
  if (b.IsBillProforma || /quot|proforma|estimate|authori[sz]/.test(type) || /quot|proforma|authori[sz]/.test(status)) return 'NOT_FINANCIAL';
  // Cancelling a bill in Clinicea creates a negative "Adjustment" bill (BillParentInvoiceNo = the original,
  // BillParentID empty, verified on live data). The credit note on the original already reverses it, so
  // the adjustment itself is never booked, whatever its status, or it would be credited twice.
  // Writing off a bill's balance also creates a negative "Adjustment" bill (status "Written-Off",
  // AdjustmentReason "Adjustment for Writing-Off <parent>"). Unlike a cancellation, nothing else reverses
  // it, so it must become a credit note (bad debt) against the original invoice.
  if (/adjust/.test(type) && Number(b.BillTotal ?? 0) < 0 && (/writ/.test(status) || /writ/i.test(b.AdjustmentReason ?? ''))) return 'WRITE_OFF';
  if (/adjust/.test(type) && Number(b.BillTotal ?? 0) < 0) return 'CANCELLED';
  // An exchanged original keeps a positive total, BillType "Exchanged" and BillStatus "Cancelled"
  // (live data, 2026-12-04): it is an exchange, whose credit goes to the new bill, not a plain cancel.
  // Its negative counterpart (BillType "Exchanged", total < 0, names the original) stays an adjustment.
  if (/exchang/.test(type) && Number(b.BillTotal ?? 0) >= 0) return 'EXCHANGED';
  if (/cancel|void/.test(status)) return 'CANCELLED';
  if (/exchang/.test(status)) return 'EXCHANGED';
  if (/return|refund|credit/.test(type) || /return|refund/.test(status) || (Number(b.BillTotal ?? 0) < 0 && !!b.BillParentID)) return 'RETURN';
  return 'INVOICE';
}

export type PaymentKind = 'PAYMENT' | 'REFUND' | 'VOID';

export function classifyPayment(p: CliniceaPayment): PaymentKind {
  const t = (p.PaymentType ?? '').toLowerCase();
  if (p.IsDeleted || p.DataStatus === 3 || /cancel|void|delet/.test(t)) return 'VOID';
  if (/refund/.test(t) || Number(p.PaymentPaidAmt ?? 0) < 0) return 'REFUND';
  return 'PAYMENT';
}

export type PartyKind = 'PATIENT' | 'CORPORATE';

export function billParty(b: CliniceaBill): { kind: PartyKind; id: string; name: string } {
  const corp = /corp|insur|company|sponsor|tpa/i.test(b.BillToType ?? '');
  if (corp && b.BillToID) return { kind: 'CORPORATE', id: b.BillToID, name: b.BillToName || 'Corporate customer' };
  const id = (!corp && b.BillToID) || b.BillForID;
  if (!id) return { kind: 'PATIENT', id: '', name: b.BillForName || b.BillToName || '' };
  return { kind: 'PATIENT', id, name: b.BillForName || b.BillToName || 'Patient' };
}

/** Hash of the fields that change the accounting document. Payment status (BillPaid, BillDue) is left out on purpose. */
export function billFinancialHash(b: CliniceaBill): string {
  const items = (b.BillItems ?? [])
    .map((i) => [i.ItemID ?? i.ItemName, i.Quantity, i.TotalAmount ?? i.ItemTotal, i.TaxAmount, cliniceaTaxKey(i)].join('~'))
    .sort();
  const material = [b.InvoiceNo, (b.BillDate ?? '').slice(0, 10), b.BillToID, b.BillForID, b.BillTotal, b.OrganisationID, ...items].join('|');
  return createHash('sha256').update(material).digest('hex').slice(0, 32);
}

export function paymentHash(p: CliniceaPayment): string {
  const alloc = (p.BillPay ?? []).map((a) => `${a.BillingID}:${a.PaidAmt}`).sort();
  const material = [p.PaymentPaidAmt, (p.PaymentDate ?? '').slice(0, 10), p.PaymentMode, p.PaymentType, p.PayByID, ...alloc].join('|');
  return createHash('sha256').update(material).digest('hex').slice(0, 32);
}

/**
 * Clinicea returns local clinic date-times without an offset. When an offset or Z is present,
 * convert to the clinic's timezone first. Returns YYYY-MM-DD.
 */
export function localDate(value: string | undefined, timezone: string): string | null {
  if (!value) return null;
  if (!/[zZ]|[+-]\d\d:?\d\d$/.test(value)) return value.slice(0, 10);
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value.slice(0, 10);
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

/**
 * True when the record Clinicea returned is older than the change a webhook announced: its API
 * hasn't caught up yet. Both are Clinicea timestamps in the same form; unreadable values never block.
 */
export function olderThanEvent(current: string | undefined, eventModified: unknown): boolean {
  if (typeof eventModified !== 'string' || !eventModified || !current) return false;
  const t = (v: string) => new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : v + 'Z').getTime();
  const [a, b] = [t(current), t(eventModified)];
  return Number.isFinite(a) && Number.isFinite(b) && a < b;
}

/** True for a valid IANA timezone name such as "Asia/Dubai". */
export function isTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return /\//.test(tz) || tz === 'UTC';
  } catch {
    return false;
  }
}

/**
 * The days a stored Clinicea record is reconciled under, in the clinic's timezone. The live API sends
 * UTC times ("...Z"), so the timezone decides the day of anything near midnight. Kept in one place so
 * a timezone change can re-date stored snapshots.
 *   BILL     docDate = bill date; reversalDate = the day it was cancelled, exchanged or deleted
 *   PAYMENT  docDate = payment date
 *   VOUCHER  docDate = voucher date; reversalDate = the day a supplier bill was paid / a return refunded
 */
export function snapshotDates(kind: string, docType: string, raw: Record<string, unknown>, timezone: string) {
  const day = (v: unknown) => {
    const d = localDate(typeof v === 'string' ? v : undefined, timezone);
    return d ? new Date(d + 'T00:00:00Z') : null;
  };
  if (kind === 'BILL') return { docDate: day(raw.BillDate), reversalDate: ['CANCELLED', 'EXCHANGED', 'DELETED'].includes(docType) ? day(raw.ModifiedDatetime) : null };
  if (kind === 'VOUCHER') {
    const paid = Number(String(raw.PaymentDate ?? '').slice(0, 4)) > 1900;
    return { docDate: day(raw.VoucherDate), reversalDate: paid && ['STOCK_BILL', 'SUPPLIER_BILL', 'SUPPLIER_RETURN'].includes(docType) ? day(raw.PaymentDate) : null };
  }
  return { docDate: day(raw.PaymentDate), reversalDate: null };
}

/**
 * Positive BillPay lines in time order (the order Clinicea recorded them).
 * With net, each bill's lines are summed first: a bill paid and then cancelled or exchanged
 * (+2,500 then -2,500) holds none of the money any more. Used when a payment is first synced, so
 * the result is the same whether the cancellation reached Wafeq before or after the payment.
 */
function positiveLines(p: CliniceaPayment, net = false) {
  const lines = p.BillPay?.length ? p.BillPay : p.PaymentBillID ? [{ BillingID: p.PaymentBillID, PaidAmt: p.PaymentPaidAmt, BillPayDate: p.PaymentDate }] : [];
  const sorted = lines
    .filter((a) => a.BillingID && toFilsLocal(a.PaidAmt) !== 0)
    .sort((a, b) => String(a.BillPayDate ?? '').localeCompare(String(b.BillPayDate ?? '')))
    .map((a) => ({ billId: a.BillingID as string, fils: toFilsLocal(a.PaidAmt) }));
  if (!net) return sorted.filter((a) => a.fils > 0);
  const total = new Map<string, number>();
  for (const a of sorted) total.set(a.billId, (total.get(a.billId) ?? 0) + a.fils);
  const firstSeen = [...new Set(sorted.filter((a) => a.fils > 0).map((a) => a.billId))];
  return firstSeen.map((billId) => ({ billId, fils: total.get(billId) ?? 0 })).filter((a) => a.fils > 0);
}

function toFilsLocal(v: unknown) {
  return Math.round(Number(v ?? 0) * 100);
}

function merge(rows: { billId: string; fils: number }[]) {
  const m = new Map<string, number>();
  for (const r of rows) m.set(r.billId, (m.get(r.billId) ?? 0) + r.fils);
  return [...m].map(([billId, fils]) => ({ billId, fils }));
}

/** Where the cash was received: the earliest positive allocations, up to the amount paid. */
export function receiptAllocations(p: CliniceaPayment, amountFils: number, net = false) {
  let left = amountFils;
  const out: { billId: string; fils: number }[] = [];
  for (const a of positiveLines(p, net)) {
    const take = Math.min(left, a.fils);
    if (take > 0) out.push({ billId: a.billId, fils: take });
    left -= take;
  }
  return merge(out);
}

/**
 * How a receipt goes to Wafeq: the part allocated to bills, and the rest kept as a customer advance
 * (Wafeq has no unallocated payment; live test 2026-12-04: 500 paid, 475 due -> HTTP 400).
 */
export function splitReceipt(amountFils: number, allocatedFils: number): { invoiceFils: number; advanceFils: number } {
  const invoiceFils = Math.max(0, Math.min(amountFils, allocatedFils));
  return { invoiceFils, advanceFils: amountFils - invoiceFils };
}

/** The advance used later: positive allocations beyond the amount paid (after a cancellation). */
export function advanceAllocations(p: CliniceaPayment, amountFils: number, net = false) {
  let left = amountFils;
  const out: { billId: string; fils: number }[] = [];
  for (const a of positiveLines(p, net)) {
    const take = Math.min(left, a.fils);
    left -= take;
    if (a.fils - take > 0) out.push({ billId: a.billId, fils: a.fils - take });
  }
  return merge(out);
}

/** A refund's bills: Clinicea's "Issue Refund" of an advance has none (BillPay null). Sign unconfirmed: use the size. */
export function refundAllocations(p: CliniceaPayment) {
  const lines = p.BillPay?.length ? p.BillPay : p.PaymentBillID ? [{ BillingID: p.PaymentBillID, PaidAmt: p.PaymentPaidAmt }] : [];
  const net = new Map<string, number>();
  for (const a of lines) if (a.BillingID) net.set(a.BillingID, (net.get(a.BillingID) ?? 0) + toFilsLocal(a.PaidAmt));
  return [...net].filter(([, f]) => f !== 0).map(([billId, f]) => ({ billId, fils: Math.abs(f) }));
}

/** The change feed flags a deleted bill with IsDeleted or DataStatus 3. */
export function isDeletedBill(b: { IsDeleted?: boolean | null; DataStatus?: number | null }): boolean {
  return b.IsDeleted === true || b.DataStatus === 3;
}
