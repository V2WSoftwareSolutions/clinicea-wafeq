import { Injectable } from '@nestjs/common';
import { DependencyError, NotCaughtUpError, SyncError } from '../../common/errors';
import { fmt, fromFils, toFils } from '../../common/money';
import type { CliniceaPayment } from '../../integrations/clinicea.types';
import type { WafeqPayment } from '../../integrations/wafeq.client';
import { advanceAllocations, classifyPayment, localDate, olderThanEvent, paymentHash, receiptAllocations, refundAllocations, splitReceipt } from '../classify';
import { Outcome, step, SyncContext } from '../sync-context';
import { paymentAccount } from '../transform';
import { ContactSync } from './contacts';
import { CreditNotes } from './credit-notes';
import { ext, LinkStore } from './links';

/** Clinicea receipts and refunds booked as Wafeq payments against invoices and credit notes. */
@Injectable()
export class PaymentSync {
  constructor(
    private readonly links: LinkStore,
    private readonly contacts: ContactSync,
    private readonly credits: CreditNotes,
  ) {}

  async runPayment(ctx: SyncContext, paymentId: string): Promise<Outcome> {
    const p = await this.latestPayment(ctx, paymentId);
    if (!p) {
      // An unconfirmed webhook is never grounds for removing a payment. Clinicea's change feed lags its
      // webhooks by a few seconds, so read again shortly; after that the scheduled check decides.
      if (ctx.hints.untrusted === true) throw new NotCaughtUpError('Clinicea sent a webhook for this payment, but its change feed does not show it yet');
      const link = await this.links.get(ctx, 'PAYMENT', paymentId);
      if (link && link.wafeqStatus !== 'DELETED') return this.voidPayment(ctx, paymentId, 'no longer returned by Clinicea');
      return { status: 'SKIPPED', summary: 'Payment not found in Clinicea' };
    }
    await this.links.snapshotPayment(ctx, p);
    const kind = classifyPayment(p);
    step(ctx, 'classified', { kind, type: p.PaymentType });
    if (kind === 'VOID') return this.voidPayment(ctx, p.ID, 'cancelled or deleted in Clinicea', p.PaymentReceiptNo);

    const payDate = localDate(p.PaymentDate, ctx.timezone);
    const hash = paymentHash(p);
    const existing = await this.links.get(ctx, 'PAYMENT', p.ID);
    if (existing && existing.wafeqStatus !== 'DELETED') {
      if (existing.sourceHash === hash) return { status: 'SUCCEEDED', summary: 'Already in Wafeq', reference: p.PaymentReceiptNo, wafeqRef: existing.wafeqId };
      // Same money, same day: only the allocations moved (the bill was cancelled, or the advance was
      // used on another bill). The cash stays where it was received; the credit is moved instead.
      const sameMoney = toFils(existing.amount ?? 0) === Math.abs(toFils(p.PaymentPaidAmt)) * (kind === 'REFUND' ? -1 : 1);
      const sameDay = existing.docDate?.toISOString().slice(0, 10) === payDate;
      if (sameMoney && sameDay) {
        const used =
          kind === 'REFUND'
            ? 0
            : (await this.applyAdvanceUse(ctx, p, Math.abs(toFils(p.PaymentPaidAmt)), payDate)) + (await this.applyOwnAdvance(ctx, p, existing.externalId, Math.abs(toFils(p.PaymentPaidAmt)), payDate));
        await this.links.mark(existing.id, { sourceHash: hash });
        return { status: 'SUCCEEDED', summary: used ? `Advance of ${fmt(used)} ${ctx.currency} from ${p.PaymentReceiptNo} applied to a new bill` : 'Already in Wafeq; allocations updated', reference: p.PaymentReceiptNo, wafeqRef: existing.wafeqId };
      }
      // Payments are not tax documents: replace the Wafeq payment with the corrected one. The advance
      // goes first: if Wafeq refuses to remove it (its credit was already used), nothing has changed
      // yet, instead of the main payment being gone while the old advance stays.
      await this.removeAdvance(ctx, p.ID, existing.sourceHash ?? '');
      await ctx.wafeq.deletePayment(existing.wafeqId, this.links.key(ctx, 'delete-payment', p.ID, existing.sourceHash ?? ''));
      step(ctx, 'wafeq.deletePayment', { id: existing.wafeqId, reason: 'edited in Clinicea' });
      await this.links.mark(existing.id, { wafeqStatus: 'DELETED' });
    } else if (existing?.wafeqStatus === 'DELETED' && (await this.hasLiveAdvance(ctx, p.ID))) {
      // A replacement that stopped part-way: finish removing the old advance before a new one is
      // recorded, so the patient's advance is never in Wafeq twice.
      await this.removeAdvance(ctx, p.ID, 'replaced');
    }
    const replacing = !!existing && existing.wafeqStatus !== 'DELETED';
    if (!replacing && ctx.settings.syncStartDate && payDate && payDate < ctx.settings.syncStartDate.toISOString().slice(0, 10)) {
      return { status: 'SKIPPED', summary: `Payment dated ${payDate}, before the sync start date`, reference: p.PaymentReceiptNo };
    }

    const amountFils = Math.abs(toFils(p.PaymentPaidAmt));
    if (amountFils === 0) return { status: 'SKIPPED', summary: 'Zero-value payment', reference: p.PaymentReceiptNo };
    const account = paymentAccount(ctx.mappings, p.PaymentMode);
    // Allocations (live data, 2026-12-03): Clinicea keeps the history in BillPay. Cancelling a paid bill
    // adds a negative line (the money becomes the patient's advance); using the advance on another
    // bill adds a positive line there. The cash is booked where it was first received; the advance
    // is the cancelled invoice's open credit note, applied to the new bill (applyAdvanceUse).
    // First sync: the bills' net amounts. A bill that was paid and later cancelled or exchanged has its
    // own credit note, which closes it in Wafeq whichever order the two arrive in.
    const firstSync = !existing;
    const allocations = kind === 'REFUND' ? refundAllocations(p) : receiptAllocations(p, amountFils, firstSync);
    let advanceFils = 0;
    let advanceOnMain = false;
    /** Invoices whose credit-note application was lowered to fit this payment: restored if it fails. */
    const madeRoom: { invoiceId: string; billId: string }[] = [];

    // Wafeq keeps a deleted payment's external_id reserved: a replacement gets a versioned one.
    const externalId = existing ? `${ext.payment(p.ID)}-${hash.slice(0, 8)}` : ext.payment(p.ID);
    let wp = await ctx.wafeq.findPayment(externalId);
    let contact: string | null = null;
    const body: Parameters<typeof ctx.wafeq.createPayment>[0] = {
      amount: fromFils(amountFils),
      currency: ctx.currency,
      date: payDate ?? localDate(new Date().toISOString(), ctx.timezone)!,
      paid_through_account: account,
      reference: p.PaymentReceiptNo || undefined,
      external_id: externalId,
    };

    if (kind === 'REFUND') {
      // Cash paid back to the patient on a credit note (return bill, cancellation or exchange).
      const cnPays: { credit_note: string; amount: number; amount_to_pcy: number }[] = [];
      for (const a of allocations.length ? allocations : []) {
        const cn = (await this.links.get(ctx, 'CREDIT_NOTE', a.billId)) ?? (await this.links.findReversal(ctx, a.billId));
        if (!cn) throw new DependencyError(`Credit note for bill ${a.billId} is not in Wafeq yet`, { entity: 'BILL', cliniceaId: a.billId });
        contact = contact ?? cn.contactWafeqId;
        cnPays.push({ credit_note: cn.wafeqId, amount: fromFils(a.fils), amount_to_pcy: fromFils(a.fils) });
      }
      if (!cnPays.length) {
        // Refund of the patient's advance (no bill on it, as Clinicea's "Issue Refund" does).
        contact = await this.contacts.paymentContact(ctx, p);
        cnPays.push(...(await this.credits.openCredit(ctx, contact, amountFils)).map((c) => ({ credit_note: c.creditNoteId, amount: fromFils(c.fils), amount_to_pcy: fromFils(c.fils) })));
        const covered = cnPays.reduce((sum, c) => sum + toFils(c.amount), 0);
        if (covered < amountFils) {
          // Usually the cancellation that created the advance has not synced yet: retry later.
          throw new SyncError('TRANSIENT', 'REFUND_CREDIT_NOT_READY', `Refund ${p.PaymentReceiptNo} of ${fmt(amountFils)}: only ${fmt(covered)} of open credit for this patient in Wafeq so far.`);
        }
      }
      body.credit_note_payments = cnPays;
    } else {
      const invPays: { invoice: string; amount: number; amount_to_pcy: number }[] = [];
      for (const a of allocations) {
        const inv = await this.links.get(ctx, 'INVOICE', a.billId);
        if (!inv || inv.wafeqStatus === 'DELETED') throw new DependencyError(`Invoice for bill ${a.billId} is not in Wafeq yet`, { entity: 'BILL', cliniceaId: a.billId });
        await this.credits.makeRoomForPayment(ctx, inv.wafeqId, a.billId, a.fils);
        madeRoom.push({ invoiceId: inv.wafeqId, billId: a.billId });
        contact = contact ?? inv.contactWafeqId;
        invPays.push({ invoice: inv.wafeqId, amount: fromFils(a.fils), amount_to_pcy: fromFils(a.fils) });
      }
      const allocated = invPays.reduce((s, x) => s + toFils(x.amount), 0);
      if (allocated > amountFils) throw new SyncError('VALIDATION', 'ALLOCATION_EXCEEDS_PAYMENT', `Payment ${p.PaymentReceiptNo} allocates ${fmt(allocated)} but only ${fmt(amountFils)} was received.`);
      // Wafeq has no unallocated payment: amount must equal the lines of the list that is set. Money
      // beyond the bills (an overpayment, or a deposit before any bill) is a customer advance, a
      // payment with credit_notes:[{amount}] whose auto-generated credit note later pays a bill or a refund.
      const split = splitReceipt(amountFils, allocated);
      if (invPays.length) {
        body.invoice_payments = invPays;
        body.amount = fromFils(split.invoiceFils);
        advanceFils = split.advanceFils;
      } else {
        body.credit_notes = [{ amount: fromFils(amountFils) }];
        advanceOnMain = true;
      }
      if (split.advanceFils > 0) ctx.warnings.push('UNALLOCATED_AMOUNT_KEPT_AS_CREDIT');
    }
    if (!contact) contact = await this.contacts.paymentContact(ctx, p);
    body.contact = contact;

    if (!wp) {
      try {
        wp = await ctx.wafeq.createPayment(body, this.links.key(ctx, 'create-payment', p.ID, hash));
      } catch (e) {
        // Don't leave a cancelled bill's credit half-applied because its payment was rejected.
        for (const r of madeRoom) {
          const cn = await this.links.findReversal(ctx, r.billId);
          const restored = cn ? await this.credits.apply(ctx, r.invoiceId, cn.id, cn.wafeqId, body.date).then(() => true, () => false) : true;
          step(ctx, 'restoreCreditApplication', { invoice: r.invoiceId, restored });
          // Never silent: the cancelled bill's credit note is left only partly applied in Wafeq.
          if (!restored) ctx.warnings.push(`Credit on Wafeq invoice ${r.invoiceId} could not be re-applied after the payment was refused; re-apply credit note ${cn?.wafeqId ?? ''} to it in Wafeq.`);
        }
        throw e;
      }
      step(ctx, 'wafeq.createPayment', { id: wp.id, amount: body.amount, invoices: body.invoice_payments?.length ?? 0, creditNotes: body.credit_note_payments?.length ?? 0 });
    }
    if (advanceOnMain) {
      await this.recordAdvance(ctx, p, wp, amountFils, contact, body.date);
    } else if (advanceFils > 0) {
      const advExt = `${externalId}-adv`;
      let ap = await ctx.wafeq.findPayment(advExt);
      if (!ap) {
        ap = await ctx.wafeq.createPayment(
          { amount: fromFils(advanceFils), currency: ctx.currency, date: body.date, paid_through_account: account, contact, reference: body.reference, external_id: advExt, credit_notes: [{ amount: fromFils(advanceFils) }] },
          this.links.key(ctx, 'create-advance', p.ID, hash),
        );
        step(ctx, 'wafeq.createPayment(advance)', { id: ap.id, amount: fromFils(advanceFils) });
      }
      await this.links.save(ctx, 'PAYMENT', `${p.ID}:advance`, { id: ap.id, external_id: advExt, status: 'POSTED' }, { sourceHash: hash, amount: advanceFils, clinicId: p.OrganisationID, docDate: body.date, reference: `${p.PaymentReceiptNo ?? ''} (advance)`, contact });
      await this.recordAdvance(ctx, p, ap, advanceFils, contact, body.date);
    }
    if (kind !== 'REFUND') await this.applyAdvanceUse(ctx, p, amountFils, payDate, firstSync);
    await this.links.save(ctx, 'PAYMENT', p.ID, { id: wp.id, external_id: externalId, status: 'POSTED' }, {
      sourceHash: hash,
      amount: amountFils * (kind === 'REFUND' ? -1 : 1),
      clinicId: p.OrganisationID,
      docDate: body.date,
      reference: p.PaymentReceiptNo,
      contact,
    });
    return {
      status: 'SUCCEEDED',
      summary:
        `${kind === 'REFUND' ? 'Refund' : 'Payment'} ${p.PaymentReceiptNo ?? ''} of ${fmt(amountFils)} ${ctx.currency} recorded` +
        (advanceOnMain ? ' as a customer advance' : advanceFils > 0 ? ` (${fmt(amountFils - advanceFils)} to bills, ${fmt(advanceFils)} kept as advance)` : ''),
      reference: p.PaymentReceiptNo,
      wafeqRef: wp.id,
    };
  }

  private async voidPayment(ctx: SyncContext, paymentId: string, why: string, reference?: string): Promise<Outcome> {
    const link = await this.links.get(ctx, 'PAYMENT', paymentId);
    if (!link || link.wafeqStatus === 'DELETED') return { status: 'SKIPPED', summary: `Payment ${why}; nothing was in Wafeq`, reference };
    await ctx.wafeq.deletePayment(link.wafeqId, this.links.key(ctx, 'delete-payment', paymentId, 'void'));
    await this.links.mark(link.id, { wafeqStatus: 'DELETED' });
    step(ctx, 'wafeq.deletePayment', { id: link.wafeqId, why });
    await this.removeAdvance(ctx, paymentId, 'void');
    return { status: 'SUCCEEDED', summary: `Payment ${reference ?? link.reference ?? ''} removed from Wafeq (${why})`, reference: reference ?? link.reference ?? undefined, wafeqRef: link.wafeqId };
  }

  /** Records the credit note Wafeq generated for a customer advance, so refunds and later bills can use it. */
  private async recordAdvance(ctx: SyncContext, p: CliniceaPayment, wp: WafeqPayment, fils: number, contact: string | null, date: string) {
    const cn = wp.credit_notes?.[0];
    if (!cn?.id) {
      throw new SyncError('VALIDATION', 'ADVANCE_CREDIT_NOTE_MISSING', `Wafeq recorded the advance from ${p.PaymentReceiptNo} (payment ${wp.id}) but returned no credit note for it; check the payment in Wafeq.`);
    }
    await this.links.save(ctx, 'CREDIT_NOTE', `${p.ID}:advance`, { id: cn.id, external_id: wp.external_id, status: 'OPEN' }, {
      sourceHash: 'advance',
      amount: fils,
      clinicId: p.OrganisationID,
      docDate: date,
      reference: cn.credit_note_number ?? `${p.PaymentReceiptNo ?? ''} advance`,
      contact,
    });
    step(ctx, 'advance.recorded', { creditNote: cn.id, amount: fmt(fils) });
  }

  private async hasLiveAdvance(ctx: SyncContext, paymentId: string) {
    const ap = await this.links.get(ctx, 'PAYMENT', `${paymentId}:advance`);
    const cn = await this.links.get(ctx, 'CREDIT_NOTE', `${paymentId}:advance`);
    return (!!ap && ap.wafeqStatus !== 'DELETED') || (!!cn && cn.wafeqStatus !== 'DELETED');
  }

  /** Removes the advance part of a receipt (separate payment, if any) and marks its credit note gone. */
  private async removeAdvance(ctx: SyncContext, paymentId: string, why: string) {
    const ap = await this.links.get(ctx, 'PAYMENT', `${paymentId}:advance`);
    if (ap && ap.wafeqStatus !== 'DELETED') {
      await ctx.wafeq.deletePayment(ap.wafeqId, this.links.key(ctx, 'delete-advance', paymentId, why));
      await this.links.mark(ap.id, { wafeqStatus: 'DELETED' });
      step(ctx, 'wafeq.deletePayment(advance)', { id: ap.wafeqId });
    }
    const cn = await this.links.get(ctx, 'CREDIT_NOTE', `${paymentId}:advance`);
    if (cn && cn.wafeqStatus !== 'DELETED') await this.links.mark(cn.id, { wafeqStatus: 'DELETED' });
  }

  /**
   * A receipt's own advance used later on another bill: Clinicea moves part of the same receipt onto
   * the new bill. The main Wafeq payment keeps its invoices; bills it doesn't cover are paid from the
   * advance's credit note. Returns the amount applied.
   */
  private async applyOwnAdvance(ctx: SyncContext, p: CliniceaPayment, mainExternalId: string, amountFils: number, date: string | null): Promise<number> {
    const adv = await this.links.get(ctx, 'CREDIT_NOTE', `${p.ID}:advance`);
    if (!adv || adv.wafeqStatus === 'DELETED') return 0;
    const main = await ctx.wafeq.findPayment(mainExternalId);
    const covered = new Set((main?.invoice_payments ?? []).map((x) => x.invoice));
    let applied = 0;
    for (const a of receiptAllocations(p, amountFils)) {
      const inv = await this.links.get(ctx, 'INVOICE', a.billId);
      if (!inv || inv.wafeqStatus === 'DELETED') throw new DependencyError(`Invoice for bill ${a.billId} is not in Wafeq yet`, { entity: 'BILL', cliniceaId: a.billId });
      if (covered.has(inv.wafeqId)) continue;
      const before = await ctx.wafeq.getInvoice(inv.wafeqId);
      await this.credits.apply(ctx, inv.wafeqId, adv.id, adv.wafeqId, date);
      const after = await ctx.wafeq.getInvoice(inv.wafeqId);
      applied += Math.max(0, toFils(before?.balance ?? 0) - toFils(after?.balance ?? 0));
    }
    return applied;
  }

  /** Clinicea has no get-payment-by-ID: read the payments of the bill(s) it belongs to, else use the event payload. */
  private async latestPayment(ctx: SyncContext, paymentId: string): Promise<CliniceaPayment | null> {
    let payload = ctx.hints.payload as CliniceaPayment | undefined;
    let billIds = (ctx.hints.billIds as string[] | undefined) ?? [];
    if (ctx.hints.untrusted === true) {
      // A webhook body is only a trigger: anyone holding the URL could send one. Replace it with the
      // same payment as read from Clinicea's change feed; if Clinicea doesn't confirm it, use nothing.
      const announced = payload?.ModifiedDatetime;
      payload = (await this.paymentFromFeed(ctx, paymentId, announced)) ?? undefined;
      if (payload && olderThanEvent(payload.ModifiedDatetime, announced)) {
        throw new NotCaughtUpError(`Clinicea's change feed still has the version of this payment from ${payload.ModifiedDatetime}; the webhook was for ${announced}`);
      }
      if (payload) billIds = [...new Set([...(payload.BillPay ?? []).map((a) => a.BillingID), payload.PaymentBillID, ...billIds].filter(Boolean))] as string[];
    }
    for (const billId of billIds) {
      const list = await ctx.clinicea.getPaymentsByBill(billId);
      step(ctx, 'clinicea.getPaymentsByBill', { billId, count: list.length });
      const hit = list.find((x) => x.ID === paymentId);
      // getPaymentsByBill leaves out the allocations (BillPay); the change feed has them.
      const fed = payload;
      if (hit) return fed?.ID === paymentId && fed.BillPay?.length && !hit.BillPay?.length ? { ...hit, BillPay: fed.BillPay, PaymentBillID: undefined } : hit;
    }
    if (payload?.ID === paymentId) {
      // Not in its bills' payment lists. That alone is not proof of deletion (those lists may leave out
      // refunds or payments on cancelled bills), and deleting real cash in Wafeq on a guess is the
      // worse mistake. The change feed is the record: it flags a deleted payment (IsDeleted /
      // DataStatus 3, as for bills), and classifyPayment turns that into a void. Otherwise use it as reported.
      ctx.warnings.push(billIds.length && !(payload.IsDeleted || payload.DataStatus === 3) ? 'PAYMENT_NOT_IN_BILL_LIST' : 'USED_EVENT_PAYLOAD');
      return payload;
    }
    return null;
  }

  /** The payment as Clinicea's change feed reports it, read from shortly before the event's time (bounded to the last 2 days). */
  private async paymentFromFeed(ctx: SyncContext, paymentId: string, modified?: string): Promise<CliniceaPayment | null> {
    const now = Date.now();
    const t = modified ? new Date(modified + (/[zZ]|[+-]\d\d:?\d\d$/.test(modified) ? '' : 'Z')).getTime() : NaN;
    const since = new Date(Number.isFinite(t) && t <= now + 300_000 && t >= now - 2 * 86_400_000 ? t - 300_000 : now - 86_400_000);
    let found: CliniceaPayment | null = null;
    for (let page = 1; page <= 5; page++) {
      const rows = await ctx.clinicea.getPaymentChanges(since, page);
      for (const r of rows) if (r.ID === paymentId) found = r;
      if (rows.length < 10) break;
    }
    step(ctx, 'clinicea.getPaymentChanges', { since: since.toISOString(), confirmed: !!found });
    return found;
  }

  /**
   * The advance used on other bills: allocations beyond the cash received. They are paid with the
   * open credit notes of the cancelled bills this payment came off. Returns the amount applied.
   */
  private async applyAdvanceUse(ctx: SyncContext, p: CliniceaPayment, amountFils: number, date: string | null, net = false): Promise<number> {
    const uses = advanceAllocations(p, amountFils, net);
    if (!uses.length) return 0;
    const sources = [...new Set((p.BillPay ?? []).filter((a) => a.BillingID && toFils(a.PaidAmt) < 0).map((a) => a.BillingID as string))];
    let applied = 0;
    for (const use of uses) {
      const inv = await this.links.get(ctx, 'INVOICE', use.billId);
      if (!inv || inv.wafeqStatus === 'DELETED') throw new DependencyError(`Invoice for bill ${use.billId} is not in Wafeq yet`, { entity: 'BILL', cliniceaId: use.billId });
      for (const src of sources) {
        const cn = await this.links.findReversal(ctx, src);
        if (!cn) throw new DependencyError(`Credit note for cancelled bill ${src} is not in Wafeq yet`, { entity: 'BILL', cliniceaId: src });
        const before = await ctx.wafeq.getInvoice(inv.wafeqId);
        await this.credits.apply(ctx, inv.wafeqId, cn.id, cn.wafeqId, date);
        const after = await ctx.wafeq.getInvoice(inv.wafeqId);
        applied += Math.max(0, toFils(before?.balance ?? 0) - toFils(after?.balance ?? 0));
      }
    }
    return applied;
  }
}
