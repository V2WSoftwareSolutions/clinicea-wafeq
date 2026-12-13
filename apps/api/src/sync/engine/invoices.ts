import { Injectable } from '@nestjs/common';
import { SyncError } from '../../common/errors';
import { fmt, fromFils, toFils } from '../../common/money';
import type { CliniceaBill } from '../../integrations/clinicea.types';
import type { WafeqInvoice } from '../../integrations/wafeq.client';
import { billFinancialHash, localDate } from '../classify';
import { Outcome, step, SyncContext } from '../sync-context';
import { buildLines, checkTotals, usesDefaultIncome } from '../transform';
import { ContactSync } from './contacts';
import { CreditNotes } from './credit-notes';
import { ext, LinkStore } from './links';

/** Bills booked as Wafeq invoices: create, validate against Clinicea's totals, finalize, edit. */
@Injectable()
export class InvoiceSync {
  constructor(
    private readonly links: LinkStore,
    private readonly contacts: ContactSync,
    private readonly credits: CreditNotes,
  ) {}

  async upsertInvoice(ctx: SyncContext, bill: CliniceaBill): Promise<Outcome> {
    const hash = billFinancialHash(bill);
    const existing = await this.links.get(ctx, 'INVOICE', bill.ID);
    if (existing && existing.wafeqStatus !== 'DELETED') {
      if (existing.sourceHash === hash) {
        await this.credits.applyExchangeCredit(ctx, bill, existing.wafeqId);
        return { status: 'SUCCEEDED', summary: 'Already in Wafeq, no financial change', reference: bill.InvoiceNo, wafeqRef: existing.wafeqId };
      }
      // An edit that makes the bill shared is held too, not posted to one party.
      holdSharedBill(bill);
      return this.handleEdit(ctx, bill, existing, hash);
    }

    holdSharedBill(bill);

    const built = buildLines(bill, ctx.mappings, ctx.country);
    if ((bill.BillItems ?? []).some((i) => usesDefaultIncome(ctx.mappings, i))) ctx.warnings.push('DEFAULT_INCOME_ACCOUNT_USED');
    const contactId = await this.contacts.ensureContact(ctx, bill);
    const externalId = ext.bill(bill.ID);
    let inv = await ctx.wafeq.findInvoice(externalId);
    step(ctx, 'wafeq.findInvoice', { externalId, found: !!inv });
    if (!inv) {
      const date = localDate(bill.BillDate, ctx.timezone) ?? localDate(new Date().toISOString(), ctx.timezone)!;
      inv = await ctx.wafeq.createInvoice(
        {
          contact: contactId,
          currency: ctx.currency,
          invoice_date: date,
          invoice_due_date: localDate(bill.BillDueDate, ctx.timezone) ?? date,
          invoice_number: bill.InvoiceNo || `CL-${bill.ID.slice(0, 8)}`,
          reference: `Clinicea ${bill.InvoiceNo ?? bill.ID}`,
          external_id: externalId,
          tax_amount_type: 'TAX_INCLUSIVE',
          status: 'DRAFT',
          branch: built.branch,
          place_of_supply: built.placeOfSupply,
          notes: bill.BillComments || undefined,
          line_items: built.lines,
        },
        this.links.key(ctx, 'create-invoice', bill.ID, hash),
      );
      step(ctx, 'wafeq.createInvoice', { id: inv.id, status: inv.status, amount: inv.amount });
    }
    inv = await this.validateAndFinalize(ctx, inv, built, bill);
    await this.links.save(ctx, 'INVOICE', bill.ID, inv, {
      sourceHash: hash,
      amount: built.totalFils,
      tax: built.taxFils,
      clinicId: bill.OrganisationID,
      docDate: inv.invoice_date,
      reference: inv.invoice_number,
      related: bill.BillParentID ?? null,
      contact: contactId,
    });
    await this.credits.applyExchangeCredit(ctx, bill, inv.id);
    return { status: 'SUCCEEDED', summary: `Invoice ${inv.invoice_number} ${inv.status.toLowerCase()} for ${fmt(built.totalFils)} ${ctx.currency}`, reference: bill.InvoiceNo, wafeqRef: inv.id };
  }

  /** Draft -> compare totals with Clinicea -> finalize (decision D2). A mismatch leaves the draft for review. */
  private async validateAndFinalize(ctx: SyncContext, inv: WafeqInvoice, built: { totalFils: number; taxFils: number }, bill: CliniceaBill) {
    const check = checkTotals(built, inv, ctx.settings.toleranceFils);
    step(ctx, 'totals.check', check);
    if (!check.ok) {
      throw new SyncError('VALIDATION', 'TOTALS_MISMATCH', `Wafeq calculated ${check.detail.wafeqTotal} (VAT ${check.detail.wafeqVat}) but Clinicea billed ${check.detail.cliniceaTotal} (VAT ${check.detail.cliniceaVat}). The invoice was left as a draft.`, check.detail);
    }
    if (ctx.settings.finalizeInvoices && inv.status === 'DRAFT') {
      inv = await ctx.wafeq.patchInvoice(inv.id, { status: 'FINALIZED' }, this.links.key(ctx, 'finalize-invoice', bill.ID, inv.id));
      step(ctx, 'wafeq.finalizeInvoice', { id: inv.id });
    }
    return inv;
  }

  /** Bill changed after it reached Wafeq (decision D3). */
  private async handleEdit(ctx: SyncContext, bill: CliniceaBill, link: { id: string; wafeqId: string; externalId: string | null; sourceHash: string | null; reference: string | null }, hash: string): Promise<Outcome> {
    const inv = await ctx.wafeq.getInvoice(link.wafeqId);
    if (!inv) throw new SyncError('BUSINESS', 'INVOICE_MISSING_IN_WAFEQ', `Invoice ${link.reference} was removed from Wafeq by hand. Check it before re-syncing.`);
    const built = buildLines(bill, ctx.mappings, ctx.country);
    if (inv.status === 'DRAFT') {
      const patched = await ctx.wafeq.patchInvoice(inv.id, { line_items: built.lines, branch: built.branch, place_of_supply: built.placeOfSupply }, this.links.key(ctx, 'edit-invoice', bill.ID, hash));
      step(ctx, 'wafeq.updateDraft', { id: inv.id });
      const final = await this.validateAndFinalize(ctx, patched, built, bill);
      await this.links.mark(link.id, { sourceHash: hash, amount: fromFils(built.totalFils), taxAmount: fromFils(built.taxFils), wafeqStatus: final.status });
      return { status: 'SUCCEEDED', summary: `Draft invoice ${final.invoice_number} updated`, reference: bill.InvoiceNo, wafeqRef: final.id };
    }
    if (!ctx.settings.reissueOnEdit) {
      throw new SyncError('BUSINESS', 'EDITED_AFTER_FINALIZE', `Bill ${bill.InvoiceNo} changed in Clinicea after its Wafeq invoice was finalized. Review it, or turn on "re-issue on edit" and retry.`, {
        wafeqTotal: inv.amount,
        cliniceaTotal: fmt(built.totalFils),
      });
    }
    // Re-issue: full credit note for the old invoice, then a new invoice numbered <InvoiceNo>-R<n>.
    // n follows the last *completed* re-issue (the invoice link moves to "-r<n>" only at the end), so a
    // retry after a failure part-way resumes the same re-issue instead of crediting the invoice again.
    const n = Number(/-r(\d+)$/.exec(link.externalId ?? '')?.[1] ?? 0) + 1;
    const cnDate = localDate(bill.ModifiedDatetime, ctx.timezone);
    const cn = await this.credits.issue(ctx, inv, bill, `reissue${n}`, inv.line_items, toFils(inv.amount), toFils(inv.tax_amount), cnDate);
    await this.credits.apply(ctx, inv.id, cn.id, cn.cnId, cnDate);
    const contactId = await this.contacts.ensureContact(ctx, bill);
    const date = localDate(bill.BillDate, ctx.timezone) ?? localDate(new Date().toISOString(), ctx.timezone)!;
    let fresh = (await ctx.wafeq.findInvoice(`${ext.bill(bill.ID)}-r${n}`)) ?? await ctx.wafeq.createInvoice(
      {
        contact: contactId,
        currency: ctx.currency,
        invoice_date: date,
        invoice_due_date: localDate(bill.BillDueDate, ctx.timezone) ?? date,
        invoice_number: `${bill.InvoiceNo}-R${n}`,
        reference: `Clinicea ${bill.InvoiceNo} (re-issued)`,
        external_id: `${ext.bill(bill.ID)}-r${n}`,
        tax_amount_type: 'TAX_INCLUSIVE',
        status: 'DRAFT',
        branch: built.branch,
        place_of_supply: built.placeOfSupply,
        line_items: built.lines,
      },
      this.links.key(ctx, 'reissue-invoice', bill.ID, String(n)),
    );
    fresh = await this.validateAndFinalize(ctx, fresh, built, bill);
    // The old invoice was usually already paid, so most of the full credit note is left open. Use it on
    // the new invoice (the money the patient already paid covers the corrected bill), as for an
    // exchange; otherwise the new invoice shows as unpaid next to an open credit note.
    if (fresh.status !== 'DRAFT') await this.credits.apply(ctx, fresh.id, cn.id, cn.cnId, date);
    else ctx.warnings.push(`New invoice ${fresh.invoice_number} is a draft (totals to check), so credit note ${cn.number} was not applied to it yet.`);
    // Keep the replaced invoice visible (reconciliation, audit) under its own link.
    await this.links.save(ctx, 'INVOICE', `${bill.ID}:superseded${n}`, { id: inv.id, external_id: inv.external_id, status: 'SUPERSEDED' }, {
      sourceHash: link.sourceHash ?? undefined,
      amount: toFils(inv.amount),
      tax: toFils(inv.tax_amount),
      clinicId: bill.OrganisationID,
      docDate: inv.invoice_date,
      reference: inv.invoice_number,
      contact: inv.contact,
    });
    await this.links.mark(link.id, { wafeqId: fresh.id, externalId: `${ext.bill(bill.ID)}-r${n}`, sourceHash: hash, amount: fromFils(built.totalFils), taxAmount: fromFils(built.taxFils), reference: fresh.invoice_number, wafeqStatus: fresh.status });
    return { status: 'SUCCEEDED', summary: `Invoice re-issued as ${fresh.invoice_number}`, reference: bill.InvoiceNo, wafeqRef: fresh.id };
  }
}

/**
 * Insurance / corporate bill with a patient share (e.g. 2,000 insurer + 500 patient): one invoice to
 * the bill-to party would overstate what the insurer owes. Held for review until the split is built.
 */
function holdSharedBill(bill: CliniceaBill) {
  const insurerFils = toFils(bill.BillInsuranceTotalAmount ?? 0);
  const patientFils = toFils(bill.BillPatientTotalAmount ?? 0);
  if (insurerFils > 0 && patientFils > 0) {
    throw new SyncError(
      'BUSINESS',
      'INSURANCE_SPLIT_NEEDS_REVIEW',
      `Bill ${bill.InvoiceNo} is shared: ${fmt(insurerFils)} from ${bill.BillToName || 'the insurer'} and ${fmt(patientFils)} from the patient. Shared bills are not posted automatically yet; book it in Wafeq by hand, then mark this job resolved.`,
    );
  }
}
