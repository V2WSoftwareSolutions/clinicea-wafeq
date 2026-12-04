import { Injectable } from '@nestjs/common';
import { SyncError } from '../../common/errors';
import { fmt, fromFils, toFils } from '../../common/money';
import { RedisService } from '../../common/redis.service';
import type { CliniceaBill } from '../../integrations/clinicea.types';
import type { WafeqInvoice } from '../../integrations/wafeq.client';
import { localDate } from '../classify';
import { step, SyncContext } from '../sync-context';
import { checkTotals, clinicMapping, placeOfSupplyFor } from '../transform';
import { ext, LinkStore } from './links';

/**
 * Credit notes and how they are applied to invoices. Shared by reversals (cancel, exchange, return,
 * write-off, delete), invoice re-issues and payments (advances, refunds).
 */
@Injectable()
export class CreditNotes {
  constructor(
    private readonly links: LinkStore,
    private readonly redis: RedisService,
  ) {}

  async issue(
    ctx: SyncContext,
    inv: WafeqInvoice,
    bill: CliniceaBill,
    reason: string,
    lines: WafeqInvoice['line_items'],
    totalFils: number,
    taxFils: number,
    date: string | null,
    number?: string,
  ): Promise<{ id: string; cnId: string; number: string }> {
    // Link key: return bills use their own ID; reversals hang off the original bill.
    const linkKey = reason === 'return' ? bill.ID : `${bill.ID}:${reason}`;
    const existing = await this.links.get(ctx, 'CREDIT_NOTE', linkKey);
    if (existing) return { id: existing.id, cnId: existing.wafeqId, number: existing.reference ?? '' };
    const externalId = ext.creditNote(bill.ID, reason);
    let cn = await ctx.wafeq.findCreditNote(externalId);
    if (!cn) {
      cn = await ctx.wafeq.createCreditNote(
        {
          contact: inv.contact,
          currency: inv.currency,
          credit_note_date: date ?? localDate(new Date().toISOString(), ctx.timezone)!,
          credit_note_number: number ?? `CN-${inv.invoice_number}${reason === 'cancel' || reason === 'delete' ? '' : '-' + reason.toUpperCase()}`,
          reference: `${inv.invoice_number} ${reason}`,
          external_id: externalId,
          tax_amount_type: 'TAX_INCLUSIVE',
          status: 'FINALIZED',
          branch: inv.branch ?? null,
          place_of_supply: inv.place_of_supply ?? placeOfSupplyFor(ctx.country, clinicMapping(ctx.mappings, bill.OrganisationID).placeOfSupply),
          line_items: lines.map((l) => ({ description: l.description, quantity: l.quantity, unit_amount: l.unit_amount, account: l.account, tax_rate: l.tax_rate, cost_center: l.cost_center })),
        },
        this.links.key(ctx, 'create-credit-note', linkKey),
      );
      step(ctx, 'wafeq.createCreditNote', { id: cn.id, amount: cn.amount, reason });
    }
    const check = checkTotals({ totalFils, taxFils }, cn, ctx.settings.toleranceFils);
    if (!check.ok) {
      throw new SyncError('VALIDATION', 'CREDIT_NOTE_TOTALS_MISMATCH', `Credit note ${cn.credit_note_number} totals ${check.detail.wafeqTotal} but should be ${check.detail.cliniceaTotal}.`, check.detail);
    }
    const saved = await this.links.save(ctx, 'CREDIT_NOTE', linkKey, { id: cn.id, external_id: externalId, status: cn.status }, {
      sourceHash: reason,
      amount: totalFils,
      tax: taxFils,
      clinicId: bill.OrganisationID,
      docDate: cn.credit_note_date,
      reference: cn.credit_note_number,
      related: inv.id,
      contact: inv.contact,
    });
    return { id: saved.id, cnId: cn.id, number: cn.credit_note_number };
  }

  /** Applies as much of the credit note as the invoice's open balance allows. */
  async apply(ctx: SyncContext, invoiceId: string, linkId: string, creditNoteId: string, date: string | null) {
    // Two jobs (e.g. both halves of an exchange) may credit the same invoice at once: the PATCH
    // replaces the invoice's credit_notes list, so read-modify-write must be serialised.
    return this.redis.withLock(`${ctx.tenantId}:invoice:${invoiceId}`, () => this.applyLocked(ctx, invoiceId, linkId, creditNoteId, date));
  }

  /** New bill of an exchange: use whatever credit is left on the original's exchange credit note. */
  async applyExchangeCredit(ctx: SyncContext, bill: CliniceaBill, invoiceId: string) {
    if (!bill.BillParentID) return;
    const cn = await this.links.get(ctx, 'CREDIT_NOTE', `${bill.BillParentID}:exchange`);
    if (cn) await this.apply(ctx, invoiceId, cn.id, cn.wafeqId, localDate(bill.BillDate, ctx.timezone));
  }

  /** Open credit (balance > 0) on this contact's credit notes, oldest first, up to `fils`. */
  async openCredit(ctx: SyncContext, contact: string, fils: number) {
    const links = await this.links.creditNotesOf(ctx, contact);
    const out: { creditNoteId: string; fils: number }[] = [];
    let left = fils;
    for (const l of links) {
      if (left <= 0) break;
      const cn = await ctx.wafeq.getCreditNote(l.wafeqId);
      const take = Math.min(left, toFils(cn?.balance ?? 0));
      if (take > 0) {
        out.push({ creditNoteId: l.wafeqId, fils: take });
        left -= take;
      }
    }
    return out;
  }

  /**
   * Cash received on a bill that was later cancelled: if the cancellation's credit note was applied
   * to that invoice first, take back as much of that credit as the payment needs, so the cash lands
   * on the invoice and the credit stays open as the patient's advance.
   */
  async makeRoomForPayment(ctx: SyncContext, invoiceId: string, billId: string, needFils: number) {
    const cnLink = await this.links.findReversal(ctx, billId);
    if (!cnLink) return;
    await this.redis.withLock(`${ctx.tenantId}:invoice:${invoiceId}`, async () => {
      const inv = await ctx.wafeq.getInvoice(invoiceId);
      if (!inv) return;
      const short = needFils - toFils(inv.balance);
      const current = (inv.credit_notes ?? []).find((c) => c.credit_note === cnLink.wafeqId);
      if (short <= 0 || !current) return;
      const remaining = Math.max(0, toFils(current.amount) - short);
      const credit_notes = (inv.credit_notes ?? [])
        .map((c) => ({ credit_note: c.credit_note, amount: c.credit_note === cnLink.wafeqId ? fromFils(remaining) : c.amount, date: c.date }))
        .filter((c) => toFils(c.amount) > 0);
      await ctx.wafeq.patchInvoice(inv.id, { credit_notes }, this.links.key(ctx, 'make-room', inv.id, cnLink.wafeqId, String(remaining)));
      step(ctx, 'wafeq.reduceCreditApplication', { invoice: inv.invoice_number, creditNow: fmt(remaining) });
    });
  }

  private async applyLocked(ctx: SyncContext, invoiceId: string, _linkId: string, creditNoteId: string, date: string | null) {
    const inv = await ctx.wafeq.getInvoice(invoiceId);
    const cn = await ctx.wafeq.getCreditNote(creditNoteId);
    if (!inv || !cn) return;
    const amountFils = Math.min(toFils(inv.balance), toFils(cn.balance));
    const current = (inv.credit_notes ?? []).find((c) => c.credit_note === creditNoteId);
    if (current) {
      // Already applied: top it up when the invoice re-opened (e.g. its payment moved to another bill).
      if (amountFils <= 0) {
        step(ctx, 'credit.alreadyApplied', { invoice: inv.invoice_number });
        return;
      }
      const topped = toFils(current.amount) + amountFils;
      const credit_notes = (inv.credit_notes ?? []).map((c) => ({ credit_note: c.credit_note, amount: c.credit_note === creditNoteId ? fromFils(topped) : c.amount, date: c.date }));
      await ctx.wafeq.patchInvoice(inv.id, { credit_notes }, this.links.key(ctx, 'apply-credit-topup', inv.id, creditNoteId, String(topped)));
      step(ctx, 'wafeq.applyCreditNote(top-up)', { invoice: inv.invoice_number, amount: fmt(amountFils) });
      return;
    }
    if (amountFils <= 0) {
      step(ctx, 'credit.nothingToApply', { invoice: inv.invoice_number, invoiceBalance: inv.balance, creditBalance: cn.balance });
      return;
    }
    const credit_notes = [
      ...(inv.credit_notes ?? []).map((c) => ({ credit_note: c.credit_note, amount: c.amount, date: c.date })),
      { credit_note: creditNoteId, amount: fromFils(amountFils), date: date ?? undefined },
    ];
    await ctx.wafeq.patchInvoice(inv.id, { credit_notes }, this.links.key(ctx, 'apply-credit', inv.id, creditNoteId));
    step(ctx, 'wafeq.applyCreditNote', { invoice: inv.invoice_number, amount: fmt(amountFils) });
  }
}
