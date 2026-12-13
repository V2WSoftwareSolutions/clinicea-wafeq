import { Injectable } from '@nestjs/common';
import { DependencyError, SyncError } from '../../common/errors';
import { fmt, toFils } from '../../common/money';
import type { CliniceaBill } from '../../integrations/clinicea.types';
import { localDate } from '../classify';
import { Outcome, step, SyncContext } from '../sync-context';
import { buildLines } from '../transform';
import { CreditNotes } from './credit-notes';
import { InvoiceSync } from './invoices';
import { LinkStore } from './links';

/**
 * Refunds and exchanges: everything that takes an invoice back. Cancellations, exchanges and
 * deletions reverse the whole invoice; returns and write-offs credit part of it.
 */
@Injectable()
export class ReversalSync {
  constructor(
    private readonly links: LinkStore,
    private readonly credits: CreditNotes,
    private readonly invoices: InvoiceSync,
  ) {}

  /** Deleted bill: a draft invoice is deleted; a finalized one is reversed with a credit note (never deleted). */
  async runDeletedBill(ctx: SyncContext, billId: string, bill: CliniceaBill | null): Promise<Outcome> {
    if (!bill) {
      // Record the deletion on the last copy we hold, dated today, for reconciliation.
      await this.links.markBillDeleted(ctx, billId, localDate(new Date().toISOString(), ctx.timezone) as string);
    }
    const link = await this.links.get(ctx, 'INVOICE', billId);
    if (!link) {
      // A deleted return or write-off: its credit note stays applied in Wafeq. Undoing an issued credit
      // note is an accounting decision, so it is flagged for a person instead of being dropped.
      const cn = (await this.links.get(ctx, 'CREDIT_NOTE', billId)) ?? (await this.links.get(ctx, 'CREDIT_NOTE', `${billId}:writeoff`));
      if (cn && cn.wafeqStatus !== 'DELETED') {
        throw new SyncError('BUSINESS', 'CREDIT_NOTE_SOURCE_DELETED', `${bill?.InvoiceNo ?? cn.reference ?? 'This return or write-off'} was deleted in Clinicea, but its credit note ${cn.reference ?? cn.wafeqId} is still in Wafeq. Void or reverse it in Wafeq, then dismiss this item.`);
      }
      return { status: 'SKIPPED', summary: 'Deleted in Clinicea; nothing was in Wafeq', reference: bill?.InvoiceNo };
    }
    if (link.wafeqStatus === 'DELETED') return { status: 'SKIPPED', summary: 'Deleted in Clinicea; already removed from Wafeq', reference: bill?.InvoiceNo ?? link.reference ?? undefined };
    const inv = await ctx.wafeq.getInvoice(link.wafeqId);
    if (!inv) {
      await this.links.mark(link.id, { wafeqStatus: 'DELETED' });
      return { status: 'SUCCEEDED', summary: 'Already gone from Wafeq', reference: link.reference ?? undefined };
    }
    if (inv.status === 'DRAFT') {
      await ctx.wafeq.deleteInvoice(inv.id, this.links.key(ctx, 'delete-invoice', billId));
      await this.links.mark(link.id, { wafeqStatus: 'DELETED' });
      step(ctx, 'wafeq.deleteInvoice', { id: inv.id });
      return { status: 'SUCCEEDED', summary: `Draft invoice ${inv.invoice_number} deleted`, reference: inv.invoice_number, wafeqRef: inv.id };
    }
    // Already reversed when it was cancelled or exchanged: deleting it afterwards must not credit it twice.
    const earlier = await this.links.findCancellation(ctx, billId);
    if (earlier) return { status: 'SKIPPED', summary: `Deleted in Clinicea; already reversed by credit note ${earlier.reference ?? earlier.wafeqId}`, reference: bill?.InvoiceNo ?? link.reference ?? undefined };
    const source = bill ?? ((await this.links.snapshotRaw(ctx, billId)) as CliniceaBill | null);
    if (!source) throw new SyncError('BUSINESS', 'NO_SOURCE_FOR_REVERSAL', 'Bill was deleted and no earlier copy exists to build the credit note from. Reverse it by hand in Wafeq.');
    // Without a live copy, date the credit note today (the day the deletion was seen, as reconciliation
    // does), not the old copy's last-modified date, which may fall in a closed VAT period.
    const dated = bill ? source : { ...source, ModifiedDatetime: new Date().toISOString() };
    return this.reverseBill(ctx, { ...dated, ID: billId }, 'delete');
  }

  /** Cancelled, exchanged or deleted bill: full credit note against the synced invoice. */
  async reverseBill(ctx: SyncContext, bill: CliniceaBill, reason: 'cancel' | 'exchange' | 'delete'): Promise<Outcome> {
    let link = await this.links.get(ctx, 'INVOICE', bill.ID);
    if (!link || link.wafeqStatus === 'DELETED') {
      // A bill paid and then cancelled between two polls still moved money: book it and reverse it,
      // so the payment (and any refund of it) has an invoice and a credit note to land on.
      const paid = reason !== 'exchange' && !/adjust/i.test(bill.BillType ?? '') && (await ctx.clinicea.getPaymentsByBill(bill.ID)).length > 0;
      if (paid) step(ctx, 'reverse.paidBeforeSync', { bill: bill.InvoiceNo });
      if (reason !== 'exchange' && !paid) {
        const summary = /adjust/i.test(bill.BillType ?? '')
          ? `Cancellation adjustment for ${bill.BillParentInvoiceNo || 'the original bill'}; the credit note on the original already covers it`
          : `Bill ${reason === 'delete' ? 'deleted' : 'cancelled'} before it reached Wafeq; nothing to reverse`;
        return { status: 'SKIPPED', summary, reference: bill.InvoiceNo };
      }
      // An exchanged (or paid-then-cancelled) original that was never synced: book it first so its payments have somewhere to land.
      await this.invoices.upsertInvoice(ctx, { ...bill, BillStatus: '' });
      link = await this.links.get(ctx, 'INVOICE', bill.ID);
      if (!link) throw new SyncError('TRANSIENT', 'LINK_NOT_SAVED', 'Original invoice was created but its link is missing');
    }
    const inv = await ctx.wafeq.getInvoice(link.wafeqId);
    if (!inv) throw new SyncError('BUSINESS', 'INVOICE_MISSING_IN_WAFEQ', `Invoice ${link.reference} is no longer in Wafeq.`);
    if (inv.status === 'DRAFT') {
      await ctx.wafeq.deleteInvoice(inv.id, this.links.key(ctx, 'delete-invoice', bill.ID));
      await this.links.mark(link.id, { wafeqStatus: 'DELETED' });
      return { status: 'SUCCEEDED', summary: `Draft invoice ${inv.invoice_number} deleted (${reason})`, reference: bill.InvoiceNo, wafeqRef: inv.id };
    }
    const cnDate = localDate(bill.ModifiedDatetime, ctx.timezone) ?? localDate(new Date().toISOString(), ctx.timezone)!;
    const cn = await this.credits.issue(ctx, inv, bill, reason, inv.line_items, toFils(inv.amount), toFils(inv.tax_amount), cnDate);
    if (reason === 'exchange') {
      // Apply to the original's open balance first; whatever is left offsets the new bill's invoice.
      await this.credits.apply(ctx, inv.id, cn.id, cn.cnId, cnDate);
      const child = await this.links.exchangeChild(ctx, bill.ID);
      if (child) await this.credits.apply(ctx, child.wafeqId, cn.id, cn.cnId, cnDate);
    } else {
      await this.credits.apply(ctx, inv.id, cn.id, cn.cnId, cnDate);
    }
    return { status: 'SUCCEEDED', summary: `Credit note ${cn.number} issued against ${inv.invoice_number} (${reason})`, reference: bill.InvoiceNo, wafeqRef: cn.cnId };
  }

  /** Return / refund bill: credit note with the returned items, applied to the original invoice. */
  async returnBill(ctx: SyncContext, bill: CliniceaBill): Promise<Outcome> {
    if (!bill.BillParentID) throw new SyncError('BUSINESS', 'RETURN_WITHOUT_ORIGINAL', `Return bill ${bill.InvoiceNo} has no original bill (BillParentID).`);
    const parent = await this.links.get(ctx, 'INVOICE', bill.BillParentID);
    if (!parent) throw new DependencyError(`Original bill ${bill.BillParentInvoiceNo ?? bill.BillParentID} is not in Wafeq yet`, { entity: 'BILL', cliniceaId: bill.BillParentID });
    const inv = await ctx.wafeq.getInvoice(parent.wafeqId);
    if (!inv) throw new SyncError('BUSINESS', 'INVOICE_MISSING_IN_WAFEQ', `Original invoice ${parent.reference} is no longer in Wafeq.`);
    const built = buildLines(bill, ctx.mappings, ctx.country);
    // Together with the credit already on the invoice (earlier returns, cancellations), the return may
    // not credit more than was invoiced. This return's own credit note (a retry) is not counted twice.
    const own = await this.links.get(ctx, 'CREDIT_NOTE', bill.ID);
    const credited = (inv.credit_notes ?? []).filter((c) => c.credit_note !== own?.wafeqId).reduce((sum, c) => sum + toFils(c.amount), 0);
    if (built.totalFils + credited > toFils(inv.amount)) {
      throw new SyncError(
        'BUSINESS',
        'RETURN_EXCEEDS_INVOICE',
        `Return ${bill.InvoiceNo} of ${fmt(built.totalFils)} plus ${fmt(credited)} already credited is more than original invoice ${inv.invoice_number} (${inv.amount}). Check the return in Clinicea.`,
      );
    }
    const date = localDate(bill.BillDate, ctx.timezone) ?? localDate(new Date().toISOString(), ctx.timezone)!;
    const cn = await this.credits.issue(ctx, inv, bill, 'return', built.lines, built.totalFils, built.taxFils, date, bill.InvoiceNo);
    await this.credits.apply(ctx, inv.id, cn.id, cn.cnId, date);
    return { status: 'SUCCEEDED', summary: `Credit note ${cn.number} for ${fmt(built.totalFils)} against ${inv.invoice_number}`, reference: bill.InvoiceNo, wafeqRef: cn.cnId };
  }

  /**
   * Balance of a bill written off in Clinicea: a credit note for the written-off amount (VAT as Clinicea
   * reversed it) against the original invoice, booked to the bad-debt account when one is set.
   * The adjustment bill names its original only by number (BillParentInvoiceNo), not by ID.
   */
  async writeOffBill(ctx: SyncContext, bill: CliniceaBill): Promise<Outcome> {
    const parentId = bill.BillParentID || (await this.links.billIdByNumber(ctx, bill.BillParentInvoiceNo));
    if (!parentId) throw new SyncError('BUSINESS', 'WRITE_OFF_WITHOUT_ORIGINAL', `Write-off ${bill.InvoiceNo} names original ${bill.BillParentInvoiceNo ?? '?'}, which has not been synced yet.`);
    const parent = await this.links.get(ctx, 'INVOICE', parentId);
    if (!parent) throw new DependencyError(`Original bill ${bill.BillParentInvoiceNo ?? parentId} is not in Wafeq yet`, { entity: 'BILL', cliniceaId: parentId });
    const inv = await ctx.wafeq.getInvoice(parent.wafeqId);
    if (!inv) throw new SyncError('BUSINESS', 'INVOICE_MISSING_IN_WAFEQ', `Original invoice ${parent.reference} is no longer in Wafeq.`);
    const built = buildLines(bill, ctx.mappings, ctx.country);
    // A write-off clears what is still unpaid; more than that would turn into patient credit. (A retry
    // after the credit note was issued is not checked again: it has already reduced the balance.)
    const issued = await this.links.get(ctx, 'CREDIT_NOTE', `${bill.ID}:writeoff`);
    if (!issued && built.totalFils > toFils(inv.balance)) {
      throw new SyncError('BUSINESS', 'WRITE_OFF_EXCEEDS_BALANCE', `Write-off ${bill.InvoiceNo} of ${fmt(built.totalFils)} is more than the ${inv.balance} still unpaid on ${inv.invoice_number}. Check the payments on it in Clinicea and Wafeq.`);
    }
    const account = ctx.settings.writeOffAccountId;
    if (!account) ctx.warnings.push('WRITE_OFF_BOOKED_AGAINST_INCOME');
    const lines = account ? built.lines.map((l) => ({ ...l, account })) : built.lines;
    const date = localDate(bill.BillDate, ctx.timezone) ?? localDate(new Date().toISOString(), ctx.timezone)!;
    const cn = await this.credits.issue(ctx, inv, bill, 'writeoff', lines, built.totalFils, built.taxFils, date, `CN-${inv.invoice_number}-WRITEOFF`);
    await this.credits.apply(ctx, inv.id, cn.id, cn.cnId, date);
    return { status: 'SUCCEEDED', summary: `Write-off: credit note ${cn.number} for ${fmt(built.totalFils)} against ${inv.invoice_number}`, reference: bill.InvoiceNo, wafeqRef: cn.cnId };
  }
}
