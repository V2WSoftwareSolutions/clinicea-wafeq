import { Injectable } from '@nestjs/common';
import { NotCaughtUpError } from '../common/errors';
import type { CliniceaBill } from '../integrations/clinicea.types';
import { classifyBill, isDeletedBill, localDate, olderThanEvent } from './classify';
import { InvoiceSync } from './engine/invoices';
import { LinkStore } from './engine/links';
import { PaymentSync } from './engine/payments';
import { ReversalSync } from './engine/reversals';
import { Outcome, step, SyncContext } from './sync-context';
import { clinicMapping } from './transform';

export { ext } from './engine/links';

/**
 * One-way business logic: reads Clinicea (through the context's read-only client) and writes Wafeq.
 * Every write is preceded by a link lookup and an external_id lookup, and carries an idempotency key,
 * so running a job twice never creates a second document.
 *
 * This class only decides what a bill is and hands it on. The work lives in ./engine:
 *   invoices.ts      bills booked as invoices (create, validate, finalize, edit, re-issue)
 *   reversals.ts     refunds and exchanges: cancel, exchange, return, write-off, delete
 *   payments.ts      receipts and refunds as Wafeq payments
 *   contacts.ts      patients and companies as Wafeq contacts
 *   credit-notes.ts  issuing credit notes and applying them to invoices
 *   links.ts         Clinicea -> Wafeq links, snapshots, idempotency keys
 */
@Injectable()
export class SyncEngine {
  constructor(
    private readonly links: LinkStore,
    private readonly invoices: InvoiceSync,
    private readonly reversals: ReversalSync,
    private readonly payments: PaymentSync,
  ) {}

  /**
   * A delete webhook. Trusted only once Clinicea's API agrees: if it still returns the bill as live,
   * read again later (the change feed settles it) instead of crediting the invoice.
   */
  async runDeleteEvent(ctx: SyncContext, billId: string): Promise<Outcome> {
    const bill = await ctx.clinicea.getBill(billId);
    step(ctx, 'clinicea.getBill', { billId, found: !!bill, deleted: bill ? isDeletedBill(bill) : undefined });
    if (bill && !isDeletedBill(bill)) throw new NotCaughtUpError(`Clinicea sent a delete for ${bill.InvoiceNo}, but its API still returns the bill`);
    return this.reversals.runDeletedBill(ctx, billId, bill);
  }

  async runBill(ctx: SyncContext, billId: string): Promise<Outcome> {
    const bill = await ctx.clinicea.getBill(billId);
    step(ctx, 'clinicea.getBill', { billId, found: !!bill, modified: bill?.ModifiedDatetime });
    // A webhook said this bill was added or changed: if Clinicea's API doesn't show that yet, read again later
    // rather than treating it as deleted or unchanged.
    const event = ctx.hints.webhook as { operation?: string; modified?: string } | undefined;
    if (event && event.operation !== 'delete') {
      if (!bill) throw new NotCaughtUpError('Clinicea sent a webhook for this bill, but its API does not return the bill yet');
      if (olderThanEvent(bill.ModifiedDatetime, event.modified)) {
        throw new NotCaughtUpError(`Clinicea's API still returns the version of ${bill.InvoiceNo} from ${bill.ModifiedDatetime}; the webhook was for ${event.modified}`);
      }
    }
    if (!bill) {
      // Missing is not the same as deleted: a temporary gap in Clinicea's API must never credit a
      // finalized invoice. Reverse only when the deletion is confirmed (the change feed flagged the
      // bill deleted, or a delete was already recorded); otherwise read again later.
      const confirmed = ctx.hints.deleted === true || (await this.links.snapshotDeleted(ctx, billId));
      if (!confirmed) throw new NotCaughtUpError('Clinicea did not return this bill; reading it again before treating it as deleted');
      return this.reversals.runDeletedBill(ctx, billId, null);
    }
    const kind = classifyBill(bill);
    await this.links.snapshotBill(ctx, bill, kind);
    step(ctx, 'classified', { kind, type: bill.BillType, status: bill.BillStatus });

    if (kind === 'NOT_FINANCIAL') return { status: 'SKIPPED', summary: 'Quotation / proforma / authorisation: not synced', reference: bill.InvoiceNo };
    const billDate = localDate(bill.BillDate, ctx.timezone);
    if (ctx.settings.syncStartDate && billDate && billDate < ctx.settings.syncStartDate.toISOString().slice(0, 10)) {
      const synced = await this.links.get(ctx, 'INVOICE', bill.ID);
      if (!synced) return { status: 'SKIPPED', summary: `Bill dated ${billDate}, before the sync start date`, reference: bill.InvoiceNo };
    }
    const clinic = clinicMapping(ctx.mappings, bill.OrganisationID);
    if (!clinic.enabled) return { status: 'SKIPPED', summary: `Clinic "${clinic.clinicName}" is excluded from sync`, reference: bill.InvoiceNo };
    if (Number(bill.BillInsuranceTotalAmount ?? 0) > 0 && Number(bill.BillPatientTotalAmount ?? 0) > 0) ctx.warnings.push('INSURANCE_SPLIT');

    switch (kind) {
      case 'DELETED':
        return this.reversals.runDeletedBill(ctx, bill.ID, bill);
      case 'CANCELLED':
        return this.reversals.reverseBill(ctx, bill, 'cancel');
      case 'EXCHANGED':
        return this.reversals.reverseBill(ctx, bill, 'exchange');
      case 'RETURN':
        return this.reversals.returnBill(ctx, bill);
      case 'WRITE_OFF':
        return this.reversals.writeOffBill(ctx, bill);
      default:
        return this.invoices.upsertInvoice(ctx, bill);
    }
  }

  /** Deleted bill: a draft invoice is deleted; a finalized one is reversed with a credit note (never deleted). */
  runDeletedBill(ctx: SyncContext, billId: string, bill: CliniceaBill | null): Promise<Outcome> {
    return this.reversals.runDeletedBill(ctx, billId, bill);
  }

  runPayment(ctx: SyncContext, paymentId: string): Promise<Outcome> {
    return this.payments.runPayment(ctx, paymentId);
  }
}
