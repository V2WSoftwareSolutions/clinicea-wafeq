import { Injectable } from '@nestjs/common';
import { CryptoService } from '../common/crypto.service';
import { DependencyError, SyncError } from '../common/errors';
import { fmt, fromFils, toFils } from '../common/money';
import { PrismaService } from '../common/prisma.service';
import { RedisService } from '../common/redis.service';
import type { CliniceaBill, CliniceaPayment } from '../integrations/clinicea.types';
import type { WafeqInvoice } from '../integrations/wafeq.client';
import { advanceAllocations, billFinancialHash, billParty, BillKind, classifyBill, classifyPayment, localDate, paymentHash, receiptAllocations, refundAllocations, snapshotDates } from './classify';
import { Outcome, step, SyncContext } from './sync-context';
import { buildLines, checkTotals, cleanEmail, cleanPhone, clinicMapping, paymentAccount } from './transform';

/** external_id conventions: deterministic, so a lost response can always be found again in Wafeq. */
export const ext = {
  patient: (id: string) => `cl-pat-${id}`,
  corporate: (id: string) => `cl-corp-${id}`,
  bill: (id: string) => `cl-bill-${id}`,
  creditNote: (billId: string, reason: string) => `cl-cn-${billId}-${reason}`,
  payment: (id: string) => `cl-pay-${id}`,
};

/**
 * One-way business logic: reads Clinicea (through the context's read-only client) and writes Wafeq.
 * Every write is preceded by a link lookup and an external_id lookup, and carries an idempotency key,
 * so running a job twice never creates a second document.
 */
@Injectable()
export class SyncEngine {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly redis: RedisService,
  ) {}

  // ------------------------------------------------------------------ bills

  async runBill(ctx: SyncContext, billId: string): Promise<Outcome> {
    const bill = await ctx.clinicea.getBill(billId);
    step(ctx, 'clinicea.getBill', { billId, found: !!bill });
    if (!bill) {
      // Not returned any more: treat like a deletion, which only reverses what was synced.
      return this.runDeletedBill(ctx, billId, null);
    }
    const kind = classifyBill(bill);
    await this.snapshotBill(ctx, bill, kind);
    step(ctx, 'classified', { kind, type: bill.BillType, status: bill.BillStatus });

    if (kind === 'NOT_FINANCIAL') return { status: 'SKIPPED', summary: 'Quotation / proforma / authorisation: not synced', reference: bill.InvoiceNo };
    const billDate = localDate(bill.BillDate, ctx.timezone);
    if (ctx.settings.syncStartDate && billDate && billDate < ctx.settings.syncStartDate.toISOString().slice(0, 10)) {
      const synced = await this.link(ctx, 'INVOICE', bill.ID);
      if (!synced) return { status: 'SKIPPED', summary: `Bill dated ${billDate}, before the sync start date`, reference: bill.InvoiceNo };
    }
    const clinic = clinicMapping(ctx.mappings, bill.OrganisationID);
    if (!clinic.enabled) return { status: 'SKIPPED', summary: `Clinic "${clinic.clinicName}" is excluded from sync`, reference: bill.InvoiceNo };
    if (Number(bill.BillInsuranceTotalAmount ?? 0) > 0 && Number(bill.BillPatientTotalAmount ?? 0) > 0) ctx.warnings.push('INSURANCE_SPLIT');

    switch (kind) {
      case 'DELETED':
        return this.runDeletedBill(ctx, bill.ID, bill);
      case 'CANCELLED':
        return this.reverseBill(ctx, bill, 'cancel');
      case 'EXCHANGED':
        return this.reverseBill(ctx, bill, 'exchange');
      case 'RETURN':
        return this.returnBill(ctx, bill);
      case 'WRITE_OFF':
        return this.writeOffBill(ctx, bill);
      default:
        return this.upsertInvoice(ctx, bill);
    }
  }

  /** Deleted bill: a draft invoice is deleted; a finalized one is reversed with a credit note (never deleted). */
  async runDeletedBill(ctx: SyncContext, billId: string, bill: CliniceaBill | null): Promise<Outcome> {
    if (!bill) {
      // Record the deletion on the last copy we hold, dated today, for reconciliation.
      const today = localDate(new Date().toISOString(), ctx.timezone) as string;
      await this.prisma.sourceSnapshot.updateMany({
        where: { tenantId: ctx.tenantId, kind: 'BILL', cliniceaId: billId, isDeleted: false },
        data: { docType: 'DELETED', isDeleted: true, reversalDate: new Date(today + 'T00:00:00Z') },
      });
    }
    const link = await this.link(ctx, 'INVOICE', billId);
    if (!link || link.wafeqStatus === 'DELETED') return { status: 'SKIPPED', summary: 'Deleted in Clinicea; nothing was in Wafeq', reference: bill?.InvoiceNo };
    const inv = await ctx.wafeq.getInvoice(link.wafeqId);
    if (!inv) {
      await this.markLink(ctx, link.id, { wafeqStatus: 'DELETED' });
      return { status: 'SUCCEEDED', summary: 'Already gone from Wafeq', reference: link.reference ?? undefined };
    }
    if (inv.status === 'DRAFT') {
      await ctx.wafeq.deleteInvoice(inv.id, this.key(ctx, 'delete-invoice', billId));
      await this.markLink(ctx, link.id, { wafeqStatus: 'DELETED' });
      step(ctx, 'wafeq.deleteInvoice', { id: inv.id });
      return { status: 'SUCCEEDED', summary: `Draft invoice ${inv.invoice_number} deleted`, reference: inv.invoice_number, wafeqRef: inv.id };
    }
    const source = bill ?? ((await this.snapshotRaw(ctx, billId)) as CliniceaBill | null);
    if (!source) throw new SyncError('BUSINESS', 'NO_SOURCE_FOR_REVERSAL', 'Bill was deleted and no earlier copy exists to build the credit note from. Reverse it by hand in Wafeq.');
    return this.reverseBill(ctx, { ...source, ID: billId }, 'delete');
  }

  private async upsertInvoice(ctx: SyncContext, bill: CliniceaBill): Promise<Outcome> {
    const hash = billFinancialHash(bill);
    const existing = await this.link(ctx, 'INVOICE', bill.ID);
    if (existing && existing.wafeqStatus !== 'DELETED') {
      if (existing.sourceHash === hash) {
        await this.applyExchangeCredit(ctx, bill, existing.wafeqId);
        return { status: 'SUCCEEDED', summary: 'Already in Wafeq, no financial change', reference: bill.InvoiceNo, wafeqRef: existing.wafeqId };
      }
      return this.handleEdit(ctx, bill, existing, hash);
    }

    const built = buildLines(bill, ctx.mappings);
    const contactId = await this.ensureContact(ctx, bill);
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
        this.key(ctx, 'create-invoice', bill.ID, hash),
      );
      step(ctx, 'wafeq.createInvoice', { id: inv.id, status: inv.status, amount: inv.amount });
    }
    inv = await this.validateAndFinalize(ctx, inv, built, bill);
    await this.saveLink(ctx, 'INVOICE', bill.ID, inv, {
      sourceHash: hash,
      amount: built.totalFils,
      tax: built.taxFils,
      clinicId: bill.OrganisationID,
      docDate: inv.invoice_date,
      reference: inv.invoice_number,
      related: bill.BillParentID ?? null,
      contact: contactId,
    });
    await this.applyExchangeCredit(ctx, bill, inv.id);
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
      inv = await ctx.wafeq.patchInvoice(inv.id, { status: 'FINALIZED' }, this.key(ctx, 'finalize-invoice', bill.ID, inv.id));
      step(ctx, 'wafeq.finalizeInvoice', { id: inv.id });
    }
    return inv;
  }

  /** Bill changed after it reached Wafeq (decision D3). */
  private async handleEdit(ctx: SyncContext, bill: CliniceaBill, link: { id: string; wafeqId: string; externalId: string | null; sourceHash: string | null; reference: string | null }, hash: string): Promise<Outcome> {
    const inv = await ctx.wafeq.getInvoice(link.wafeqId);
    if (!inv) throw new SyncError('BUSINESS', 'INVOICE_MISSING_IN_WAFEQ', `Invoice ${link.reference} was removed from Wafeq by hand. Check it before re-syncing.`);
    const built = buildLines(bill, ctx.mappings);
    if (inv.status === 'DRAFT') {
      const patched = await ctx.wafeq.patchInvoice(inv.id, { line_items: built.lines, branch: built.branch, place_of_supply: built.placeOfSupply }, this.key(ctx, 'edit-invoice', bill.ID, hash));
      step(ctx, 'wafeq.updateDraft', { id: inv.id });
      const final = await this.validateAndFinalize(ctx, patched, built, bill);
      await this.markLink(ctx, link.id, { sourceHash: hash, amount: fromFils(built.totalFils), taxAmount: fromFils(built.taxFils), wafeqStatus: final.status });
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
    const cn = await this.issueCreditNote(ctx, inv, bill, `reissue${n}`, inv.line_items, toFils(inv.amount), toFils(inv.tax_amount), cnDate);
    await this.applyCredit(ctx, inv.id, cn.id, cn.cnId, cnDate);
    const contactId = await this.ensureContact(ctx, bill);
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
      this.key(ctx, 'reissue-invoice', bill.ID, String(n)),
    );
    fresh = await this.validateAndFinalize(ctx, fresh, built, bill);
    // Keep the replaced invoice visible (reconciliation, audit) under its own link.
    await this.saveLink(ctx, 'INVOICE', `${bill.ID}:superseded${n}`, { id: inv.id, external_id: inv.external_id, status: 'SUPERSEDED' }, {
      sourceHash: link.sourceHash ?? undefined,
      amount: toFils(inv.amount),
      tax: toFils(inv.tax_amount),
      clinicId: bill.OrganisationID,
      docDate: inv.invoice_date,
      reference: inv.invoice_number,
      contact: inv.contact,
    });
    await this.markLink(ctx, link.id, { wafeqId: fresh.id, externalId: `${ext.bill(bill.ID)}-r${n}`, sourceHash: hash, amount: fromFils(built.totalFils), taxAmount: fromFils(built.taxFils), reference: fresh.invoice_number, wafeqStatus: fresh.status });
    return { status: 'SUCCEEDED', summary: `Invoice re-issued as ${fresh.invoice_number}`, reference: bill.InvoiceNo, wafeqRef: fresh.id };
  }

  /** Cancelled, exchanged or deleted bill: full credit note against the synced invoice. */
  private async reverseBill(ctx: SyncContext, bill: CliniceaBill, reason: 'cancel' | 'exchange' | 'delete'): Promise<Outcome> {
    let link = await this.link(ctx, 'INVOICE', bill.ID);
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
      await this.upsertInvoice(ctx, { ...bill, BillStatus: '' });
      link = await this.link(ctx, 'INVOICE', bill.ID);
      if (!link) throw new SyncError('TRANSIENT', 'LINK_NOT_SAVED', 'Original invoice was created but its link is missing');
    }
    const inv = await ctx.wafeq.getInvoice(link.wafeqId);
    if (!inv) throw new SyncError('BUSINESS', 'INVOICE_MISSING_IN_WAFEQ', `Invoice ${link.reference} is no longer in Wafeq.`);
    if (inv.status === 'DRAFT') {
      await ctx.wafeq.deleteInvoice(inv.id, this.key(ctx, 'delete-invoice', bill.ID));
      await this.markLink(ctx, link.id, { wafeqStatus: 'DELETED' });
      return { status: 'SUCCEEDED', summary: `Draft invoice ${inv.invoice_number} deleted (${reason})`, reference: bill.InvoiceNo, wafeqRef: inv.id };
    }
    const cnDate = localDate(bill.ModifiedDatetime, ctx.timezone) ?? localDate(new Date().toISOString(), ctx.timezone)!;
    const cn = await this.issueCreditNote(ctx, inv, bill, reason, inv.line_items, toFils(inv.amount), toFils(inv.tax_amount), cnDate);
    if (reason === 'exchange') {
      // Apply to the original's open balance first; whatever is left offsets the new bill's invoice.
      await this.applyCredit(ctx, inv.id, cn.id, cn.cnId, cnDate);
      const child = await this.prisma.externalLink.findFirst({ where: { tenantId: ctx.tenantId, entityType: 'INVOICE', relatedCliniceaId: bill.ID } });
      if (child) await this.applyCredit(ctx, child.wafeqId, cn.id, cn.cnId, cnDate);
    } else {
      await this.applyCredit(ctx, inv.id, cn.id, cn.cnId, cnDate);
    }
    return { status: 'SUCCEEDED', summary: `Credit note ${cn.number} issued against ${inv.invoice_number} (${reason})`, reference: bill.InvoiceNo, wafeqRef: cn.cnId };
  }

  /** Return / refund bill: credit note with the returned items, applied to the original invoice. */
  private async returnBill(ctx: SyncContext, bill: CliniceaBill): Promise<Outcome> {
    if (!bill.BillParentID) throw new SyncError('BUSINESS', 'RETURN_WITHOUT_ORIGINAL', `Return bill ${bill.InvoiceNo} has no original bill (BillParentID).`);
    const parent = await this.link(ctx, 'INVOICE', bill.BillParentID);
    if (!parent) throw new DependencyError(`Original bill ${bill.BillParentInvoiceNo ?? bill.BillParentID} is not in Wafeq yet`, { entity: 'BILL', cliniceaId: bill.BillParentID });
    const inv = await ctx.wafeq.getInvoice(parent.wafeqId);
    if (!inv) throw new SyncError('BUSINESS', 'INVOICE_MISSING_IN_WAFEQ', `Original invoice ${parent.reference} is no longer in Wafeq.`);
    const built = buildLines(bill, ctx.mappings);
    if (built.totalFils > toFils(inv.amount)) {
      throw new SyncError('BUSINESS', 'RETURN_EXCEEDS_INVOICE', `Return ${fmt(built.totalFils)} is larger than the original invoice ${inv.amount}.`);
    }
    const date = localDate(bill.BillDate, ctx.timezone) ?? localDate(new Date().toISOString(), ctx.timezone)!;
    const cn = await this.issueCreditNote(ctx, inv, bill, 'return', built.lines, built.totalFils, built.taxFils, date, bill.InvoiceNo);
    await this.applyCredit(ctx, inv.id, cn.id, cn.cnId, date);
    return { status: 'SUCCEEDED', summary: `Credit note ${cn.number} for ${fmt(built.totalFils)} against ${inv.invoice_number}`, reference: bill.InvoiceNo, wafeqRef: cn.cnId };
  }

  /**
   * Balance of a bill written off in Clinicea: a credit note for the written-off amount (VAT as Clinicea
   * reversed it) against the original invoice, booked to the bad-debt account when one is set.
   * The adjustment bill names its original only by number (BillParentInvoiceNo), not by ID.
   */
  private async writeOffBill(ctx: SyncContext, bill: CliniceaBill): Promise<Outcome> {
    const parentId = bill.BillParentID || (await this.billIdByNumber(ctx, bill.BillParentInvoiceNo));
    if (!parentId) throw new SyncError('BUSINESS', 'WRITE_OFF_WITHOUT_ORIGINAL', `Write-off ${bill.InvoiceNo} names original ${bill.BillParentInvoiceNo ?? '?'}, which has not been synced yet.`);
    const parent = await this.link(ctx, 'INVOICE', parentId);
    if (!parent) throw new DependencyError(`Original bill ${bill.BillParentInvoiceNo ?? parentId} is not in Wafeq yet`, { entity: 'BILL', cliniceaId: parentId });
    const inv = await ctx.wafeq.getInvoice(parent.wafeqId);
    if (!inv) throw new SyncError('BUSINESS', 'INVOICE_MISSING_IN_WAFEQ', `Original invoice ${parent.reference} is no longer in Wafeq.`);
    const built = buildLines(bill, ctx.mappings);
    const account = ctx.settings.writeOffAccountId;
    if (!account) ctx.warnings.push('WRITE_OFF_BOOKED_AGAINST_INCOME');
    const lines = account ? built.lines.map((l) => ({ ...l, account })) : built.lines;
    const date = localDate(bill.BillDate, ctx.timezone) ?? localDate(new Date().toISOString(), ctx.timezone)!;
    const cn = await this.issueCreditNote(ctx, inv, bill, 'writeoff', lines, built.totalFils, built.taxFils, date, `CN-${inv.invoice_number}-WRITEOFF`);
    await this.applyCredit(ctx, inv.id, cn.id, cn.cnId, date);
    return { status: 'SUCCEEDED', summary: `Write-off: credit note ${cn.number} for ${fmt(built.totalFils)} against ${inv.invoice_number}`, reference: bill.InvoiceNo, wafeqRef: cn.cnId };
  }

  /** Clinicea bill ID from its invoice number, using the bills already synced. */
  private async billIdByNumber(ctx: SyncContext, invoiceNo: string | undefined) {
    if (!invoiceNo) return null;
    const s = await this.prisma.sourceSnapshot.findFirst({ where: { tenantId: ctx.tenantId, kind: 'BILL', reference: invoiceNo }, select: { cliniceaId: true } });
    return s?.cliniceaId ?? null;
  }

  private async issueCreditNote(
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
    const existing = await this.link(ctx, 'CREDIT_NOTE', linkKey);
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
          place_of_supply: inv.place_of_supply ?? clinicMapping(ctx.mappings, bill.OrganisationID).placeOfSupply ?? 'DUBAI',
          line_items: lines.map((l) => ({ description: l.description, quantity: l.quantity, unit_amount: l.unit_amount, account: l.account, tax_rate: l.tax_rate, cost_center: l.cost_center })),
        },
        this.key(ctx, 'create-credit-note', linkKey),
      );
      step(ctx, 'wafeq.createCreditNote', { id: cn.id, amount: cn.amount, reason });
    }
    const check = checkTotals({ totalFils, taxFils }, cn, ctx.settings.toleranceFils);
    if (!check.ok) {
      throw new SyncError('VALIDATION', 'CREDIT_NOTE_TOTALS_MISMATCH', `Credit note ${cn.credit_note_number} totals ${check.detail.wafeqTotal} but should be ${check.detail.cliniceaTotal}.`, check.detail);
    }
    const saved = await this.saveLink(ctx, 'CREDIT_NOTE', linkKey, { id: cn.id, external_id: externalId, status: cn.status }, {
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
  private async applyCredit(ctx: SyncContext, invoiceId: string, linkId: string, creditNoteId: string, date: string | null) {
    // Two jobs (e.g. both halves of an exchange) may credit the same invoice at once: the PATCH
    // replaces the invoice's credit_notes list, so read-modify-write must be serialised.
    return this.redis.withLock(`${ctx.tenantId}:invoice:${invoiceId}`, () => this.applyCreditLocked(ctx, invoiceId, linkId, creditNoteId, date));
  }

  private async applyCreditLocked(ctx: SyncContext, invoiceId: string, _linkId: string, creditNoteId: string, date: string | null) {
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
      await ctx.wafeq.patchInvoice(inv.id, { credit_notes }, this.key(ctx, 'apply-credit-topup', inv.id, creditNoteId, String(topped)));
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
    await ctx.wafeq.patchInvoice(inv.id, { credit_notes }, this.key(ctx, 'apply-credit', inv.id, creditNoteId));
    step(ctx, 'wafeq.applyCreditNote', { invoice: inv.invoice_number, amount: fmt(amountFils) });
  }

  /** New bill of an exchange: use whatever credit is left on the original's exchange credit note. */
  private async applyExchangeCredit(ctx: SyncContext, bill: CliniceaBill, invoiceId: string) {
    if (!bill.BillParentID) return;
    const cn = await this.link(ctx, 'CREDIT_NOTE', `${bill.BillParentID}:exchange`);
    if (cn) await this.applyCredit(ctx, invoiceId, cn.id, cn.wafeqId, localDate(bill.BillDate, ctx.timezone));
  }

  // ------------------------------------------------------------------ contacts

  /** Patient -> one contact per patient (decision D4); corporate / insurer -> its own contact. */
  async ensureContact(ctx: SyncContext, bill: CliniceaBill): Promise<string> {
    const party = billParty(bill);
    if (!party.id) throw new SyncError('VALIDATION', 'NO_BILL_PARTY', `Bill ${bill.InvoiceNo} has no patient or company to bill.`);
    const key = party.kind === 'CORPORATE' ? `corp:${party.id}` : `pat:${party.id}`;
    const existing = await this.link(ctx, 'CONTACT', key);
    if (existing) return existing.wafeqId;
    // Several bills for the same new patient can be processed at the same moment by different
    // workers; without the lock each would create its own Wafeq contact.
    return this.redis.withLock(`${ctx.tenantId}:contact:${key}`, () => this.createContactLocked(ctx, bill, party, key));
  }

  private async createContactLocked(ctx: SyncContext, bill: CliniceaBill, party: ReturnType<typeof billParty>, key: string): Promise<string> {
    const again = await this.link(ctx, 'CONTACT', key);
    if (again) return again.wafeqId;

    const externalId = party.kind === 'CORPORATE' ? ext.corporate(party.id) : ext.patient(party.id);
    let contact = await ctx.wafeq.findContact(externalId);
    if (!contact) {
      let name = party.name;
      let email: string | undefined;
      let phone: string | undefined;
      let code: string | undefined;
      let trn: string | undefined;
      if (party.kind === 'PATIENT') {
        // The bill already carries the patient's details: no extra Clinicea call needed.
        email = cleanEmail(bill.BillForEmailID);
        phone = cleanPhone(bill.BillForMobileNo);
        code = bill.BillForFileNo || undefined;
      } else {
        const ab = await ctx.clinicea.getAddressBook(party.id);
        step(ctx, 'clinicea.getAddressBook', { id: party.id, found: !!ab });
        if (ab) {
          name = (ab.Name as string) || name;
          email = cleanEmail(ab.Email as string);
          phone = cleanPhone((ab.Mobile as string) || (ab.Phone as string));
          const t = (ab.TRN as string) || (ab.TaxNo as string) || (ab.TaxRegistrationNo as string);
          trn = t && /^\d{15}$/.test(String(t).replace(/\s/g, '')) ? String(t).replace(/\s/g, '') : undefined;
        }
      }
      if (!name) throw new SyncError('VALIDATION', 'CONTACT_WITHOUT_NAME', `Bill ${bill.InvoiceNo}: the ${party.kind.toLowerCase()} has no name.`);
      if (!email && !phone) ctx.warnings.push('CONTACT_WITHOUT_EMAIL_OR_PHONE');
      contact = await ctx.wafeq.createContact(
        {
          name,
          email,
          phone,
          code,
          external_id: externalId,
          tax_registration_number: trn,
          is_customer: true,
          party_type: party.kind === 'CORPORATE' ? 'business' : 'individual',
          country: 'AE',
        },
        this.key(ctx, 'create-contact', key),
      );
      step(ctx, 'wafeq.createContact', { id: contact.id, kind: party.kind });
    }
    await this.saveLink(ctx, 'CONTACT', key, { id: contact.id, external_id: externalId, status: 'ACTIVE' }, { reference: contact.name });
    return contact.id;
  }

  // ------------------------------------------------------------------ payments

  async runPayment(ctx: SyncContext, paymentId: string): Promise<Outcome> {
    const p = await this.latestPayment(ctx, paymentId);
    if (!p) {
      // An unconfirmed webhook is never grounds for removing a payment: the scheduled check decides.
      if (ctx.hints.untrusted === true) return { status: 'SKIPPED', summary: 'Payment not confirmed by Clinicea yet; the scheduled check will pick it up' };
      const link = await this.link(ctx, 'PAYMENT', paymentId);
      if (link && link.wafeqStatus !== 'DELETED') return this.voidPayment(ctx, paymentId, 'no longer returned by Clinicea');
      return { status: 'SKIPPED', summary: 'Payment not found in Clinicea' };
    }
    await this.snapshotPayment(ctx, p);
    const kind = classifyPayment(p);
    step(ctx, 'classified', { kind, type: p.PaymentType });
    if (kind === 'VOID') return this.voidPayment(ctx, p.ID, 'cancelled or deleted in Clinicea', p.PaymentReceiptNo);

    const payDate = localDate(p.PaymentDate, ctx.timezone);
    const hash = paymentHash(p);
    const existing = await this.link(ctx, 'PAYMENT', p.ID);
    if (existing && existing.wafeqStatus !== 'DELETED') {
      if (existing.sourceHash === hash) return { status: 'SUCCEEDED', summary: 'Already in Wafeq', reference: p.PaymentReceiptNo, wafeqRef: existing.wafeqId };
      // Same money, same day: only the allocations moved (the bill was cancelled, or the advance was
      // used on another bill). The cash stays where it was received; the credit is moved instead.
      const sameMoney = toFils(existing.amount ?? 0) === Math.abs(toFils(p.PaymentPaidAmt)) * (kind === 'REFUND' ? -1 : 1);
      const sameDay = existing.docDate?.toISOString().slice(0, 10) === payDate;
      if (sameMoney && sameDay) {
        const used = kind === 'REFUND' ? 0 : await this.applyAdvanceUse(ctx, p, Math.abs(toFils(p.PaymentPaidAmt)), payDate);
        await this.markLink(ctx, existing.id, { sourceHash: hash });
        return { status: 'SUCCEEDED', summary: used ? `Advance of ${fmt(used)} ${ctx.currency} from ${p.PaymentReceiptNo} applied to a new bill` : 'Already in Wafeq; allocations updated', reference: p.PaymentReceiptNo, wafeqRef: existing.wafeqId };
      }
      // Payments are not tax documents: replace the Wafeq payment with the corrected one.
      await ctx.wafeq.deletePayment(existing.wafeqId, this.key(ctx, 'delete-payment', p.ID, existing.sourceHash ?? ''));
      step(ctx, 'wafeq.deletePayment', { id: existing.wafeqId, reason: 'edited in Clinicea' });
      await this.markLink(ctx, existing.id, { wafeqStatus: 'DELETED' });
    } else if (ctx.settings.syncStartDate && payDate && payDate < ctx.settings.syncStartDate.toISOString().slice(0, 10)) {
      return { status: 'SKIPPED', summary: `Payment dated ${payDate}, before the sync start date`, reference: p.PaymentReceiptNo };
    }

    const amountFils = Math.abs(toFils(p.PaymentPaidAmt));
    if (amountFils === 0) return { status: 'SKIPPED', summary: 'Zero-value payment', reference: p.PaymentReceiptNo };
    const account = paymentAccount(ctx.mappings, p.PaymentMode);
    // Allocations (live data, 2026-12-03): Clinicea keeps the history in BillPay. Cancelling a paid bill
    // adds a negative line (the money becomes the patient's advance); using the advance on another
    // bill adds a positive line there. The cash is booked where it was first received; the advance
    // is the cancelled invoice's open credit note, applied to the new bill (applyAdvanceUse).
    const allocations = kind === 'REFUND' ? refundAllocations(p) : receiptAllocations(p, amountFils);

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
        const cn = (await this.link(ctx, 'CREDIT_NOTE', a.billId)) ?? (await this.findReversal(ctx, a.billId));
        if (!cn) throw new DependencyError(`Credit note for bill ${a.billId} is not in Wafeq yet`, { entity: 'BILL', cliniceaId: a.billId });
        contact = contact ?? cn.contactWafeqId;
        cnPays.push({ credit_note: cn.wafeqId, amount: fromFils(a.fils), amount_to_pcy: fromFils(a.fils) });
      }
      if (!cnPays.length) {
        // Refund of the patient's advance (no bill on it, as Clinicea's "Issue Refund" does).
        contact = await this.paymentContact(ctx, p);
        cnPays.push(...(await this.openCredit(ctx, contact, amountFils)).map((c) => ({ credit_note: c.creditNoteId, amount: fromFils(c.fils), amount_to_pcy: fromFils(c.fils) })));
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
        const inv = await this.link(ctx, 'INVOICE', a.billId);
        if (!inv || inv.wafeqStatus === 'DELETED') throw new DependencyError(`Invoice for bill ${a.billId} is not in Wafeq yet`, { entity: 'BILL', cliniceaId: a.billId });
        await this.makeRoomForPayment(ctx, inv.wafeqId, a.billId, a.fils);
        contact = contact ?? inv.contactWafeqId;
        invPays.push({ invoice: inv.wafeqId, amount: fromFils(a.fils), amount_to_pcy: fromFils(a.fils) });
      }
      const allocated = invPays.reduce((s, x) => s + toFils(x.amount), 0);
      if (allocated > amountFils) throw new SyncError('VALIDATION', 'ALLOCATION_EXCEEDS_PAYMENT', `Payment ${p.PaymentReceiptNo} allocates ${fmt(allocated)} but only ${fmt(amountFils)} was received.`);
      if (allocated < amountFils) ctx.warnings.push('UNALLOCATED_AMOUNT_KEPT_AS_CREDIT');
      if (invPays.length) body.invoice_payments = invPays;
    }
    if (!contact) contact = await this.paymentContact(ctx, p);
    body.contact = contact;

    if (!wp) {
      wp = await ctx.wafeq.createPayment(body, this.key(ctx, 'create-payment', p.ID, hash));
      step(ctx, 'wafeq.createPayment', { id: wp.id, amount: body.amount, invoices: body.invoice_payments?.length ?? 0, creditNotes: body.credit_note_payments?.length ?? 0 });
    }
    if (kind !== 'REFUND') await this.applyAdvanceUse(ctx, p, amountFils, payDate);
    await this.saveLink(ctx, 'PAYMENT', p.ID, { id: wp.id, external_id: externalId, status: 'POSTED' }, {
      sourceHash: hash,
      amount: amountFils * (kind === 'REFUND' ? -1 : 1),
      clinicId: p.OrganisationID,
      docDate: body.date,
      reference: p.PaymentReceiptNo,
      contact,
    });
    return {
      status: 'SUCCEEDED',
      summary: `${kind === 'REFUND' ? 'Refund' : 'Payment'} ${p.PaymentReceiptNo ?? ''} of ${fmt(amountFils)} ${ctx.currency} recorded`,
      reference: p.PaymentReceiptNo,
      wafeqRef: wp.id,
    };
  }

  private async voidPayment(ctx: SyncContext, paymentId: string, why: string, reference?: string): Promise<Outcome> {
    const link = await this.link(ctx, 'PAYMENT', paymentId);
    if (!link || link.wafeqStatus === 'DELETED') return { status: 'SKIPPED', summary: `Payment ${why}; nothing was in Wafeq`, reference };
    await ctx.wafeq.deletePayment(link.wafeqId, this.key(ctx, 'delete-payment', paymentId, 'void'));
    await this.markLink(ctx, link.id, { wafeqStatus: 'DELETED' });
    step(ctx, 'wafeq.deletePayment', { id: link.wafeqId, why });
    return { status: 'SUCCEEDED', summary: `Payment ${reference ?? link.reference ?? ''} removed from Wafeq (${why})`, reference: reference ?? link.reference ?? undefined, wafeqRef: link.wafeqId };
  }

  /** Clinicea has no get-payment-by-ID: read the payments of the bill(s) it belongs to, else use the event payload. */
  private async latestPayment(ctx: SyncContext, paymentId: string): Promise<CliniceaPayment | null> {
    let payload = ctx.hints.payload as CliniceaPayment | undefined;
    let billIds = (ctx.hints.billIds as string[] | undefined) ?? [];
    if (ctx.hints.untrusted === true) {
      // A webhook body is only a trigger: anyone holding the URL could send one. Replace it with the
      // same payment as read from Clinicea's change feed; if Clinicea doesn't confirm it, use nothing.
      payload = (await this.paymentFromFeed(ctx, paymentId, payload?.ModifiedDatetime)) ?? undefined;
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
      if (billIds.length) {
        // The bill's payment list no longer has it: Clinicea removed it.
        return { ...payload, IsDeleted: true };
      }
      ctx.warnings.push('USED_EVENT_PAYLOAD');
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
  private async applyAdvanceUse(ctx: SyncContext, p: CliniceaPayment, amountFils: number, date: string | null): Promise<number> {
    const uses = advanceAllocations(p, amountFils);
    if (!uses.length) return 0;
    const sources = [...new Set((p.BillPay ?? []).filter((a) => a.BillingID && toFils(a.PaidAmt) < 0).map((a) => a.BillingID as string))];
    let applied = 0;
    for (const use of uses) {
      const inv = await this.link(ctx, 'INVOICE', use.billId);
      if (!inv || inv.wafeqStatus === 'DELETED') throw new DependencyError(`Invoice for bill ${use.billId} is not in Wafeq yet`, { entity: 'BILL', cliniceaId: use.billId });
      for (const src of sources) {
        const cn = await this.findReversal(ctx, src);
        if (!cn) throw new DependencyError(`Credit note for cancelled bill ${src} is not in Wafeq yet`, { entity: 'BILL', cliniceaId: src });
        const before = await ctx.wafeq.getInvoice(inv.wafeqId);
        await this.applyCredit(ctx, inv.wafeqId, cn.id, cn.wafeqId, date);
        const after = await ctx.wafeq.getInvoice(inv.wafeqId);
        applied += Math.max(0, toFils(before?.balance ?? 0) - toFils(after?.balance ?? 0));
      }
    }
    return applied;
  }

  /** Open credit (balance > 0) on this contact's credit notes, oldest first, up to `fils`. */
  private async openCredit(ctx: SyncContext, contact: string, fils: number) {
    const links = await this.prisma.externalLink.findMany({ where: { tenantId: ctx.tenantId, entityType: 'CREDIT_NOTE', contactWafeqId: contact }, orderBy: { createdAt: 'asc' } });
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
  private async makeRoomForPayment(ctx: SyncContext, invoiceId: string, billId: string, needFils: number) {
    const cnLink = await this.findReversal(ctx, billId);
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
      await ctx.wafeq.patchInvoice(inv.id, { credit_notes }, this.key(ctx, 'make-room', inv.id, cnLink.wafeqId, String(remaining)));
      step(ctx, 'wafeq.reduceCreditApplication', { invoice: inv.invoice_number, creditNow: fmt(remaining) });
    });
  }

  private async paymentContact(ctx: SyncContext, p: CliniceaPayment): Promise<string> {
    const corp = /corp|insur|company/i.test(p.PayByType ?? '');
    const id = corp ? p.PayByID : p.PatientID || p.PayByID;
    if (!id) throw new SyncError('VALIDATION', 'NO_PAYER', `Payment ${p.PaymentReceiptNo} has no payer.`);
    const fakeBill: CliniceaBill = {
      ID: p.ID,
      InvoiceNo: p.PaymentReceiptNo,
      BillToType: corp ? 'Corporate' : 'Patient',
      BillToID: id,
      BillToName: p.PayByName || p.PatientName,
      BillForID: p.PatientID,
      BillForName: p.PatientName,
      BillForFileNo: p.PatientFileNo,
    };
    return this.ensureContact(ctx, fakeBill);
  }

  private async findReversal(ctx: SyncContext, billId: string) {
    return this.prisma.externalLink.findFirst({
      where: { tenantId: ctx.tenantId, entityType: 'CREDIT_NOTE', cliniceaId: { in: [`${billId}:cancel`, `${billId}:exchange`, `${billId}:delete`] } },
    });
  }

  // ------------------------------------------------------------------ persistence helpers

  private key(ctx: SyncContext, ...parts: string[]) {
    return this.crypto.idempotencyKey(ctx.tenantId, ...parts);
  }

  private link(ctx: SyncContext, entityType: 'CONTACT' | 'INVOICE' | 'CREDIT_NOTE' | 'PAYMENT', cliniceaId: string) {
    return this.prisma.externalLink.findUnique({ where: { tenantId_entityType_cliniceaId: { tenantId: ctx.tenantId, entityType, cliniceaId } } });
  }

  private markLink(_ctx: SyncContext, id: string, data: Record<string, unknown>) {
    return this.prisma.externalLink.update({ where: { id }, data: { ...data, lastSyncedAt: new Date() } });
  }

  private async saveLink(
    ctx: SyncContext,
    entityType: 'CONTACT' | 'INVOICE' | 'CREDIT_NOTE' | 'PAYMENT',
    cliniceaId: string,
    w: { id: string; external_id: string; status?: string },
    o: { sourceHash?: string; amount?: number; tax?: number; clinicId?: string; docDate?: string | null; reference?: string; related?: string | null; contact?: string | null },
  ) {
    const data = {
      wafeqId: w.id,
      externalId: w.external_id,
      wafeqStatus: w.status ?? null,
      sourceHash: o.sourceHash ?? null,
      amount: o.amount !== undefined ? fromFils(o.amount) : null,
      taxAmount: o.tax !== undefined ? fromFils(o.tax) : null,
      clinicId: o.clinicId ?? null,
      docDate: o.docDate ? new Date(o.docDate + 'T00:00:00Z') : null,
      reference: o.reference ?? null,
      relatedCliniceaId: o.related ?? null,
      contactWafeqId: o.contact ?? null,
      lastSyncedAt: new Date(),
    };
    return this.prisma.externalLink.upsert({
      where: { tenantId_entityType_cliniceaId: { tenantId: ctx.tenantId, entityType, cliniceaId } },
      create: { tenantId: ctx.tenantId, entityType, cliniceaId, ...data },
      update: data,
    });
  }

  private async snapshotBill(ctx: SyncContext, bill: CliniceaBill, kind: BillKind) {
    const data = {
      clinicId: bill.OrganisationID ?? null,
      ...snapshotDates('BILL', kind, bill as object as Record<string, unknown>, ctx.timezone),
      docType: kind,
      total: Math.abs(Number(bill.BillTotal ?? 0)),
      tax: (bill.BillItems ?? []).reduce((s, i) => s + Math.abs(Number(i.TaxAmount ?? 0)), 0),
      isDeleted: kind === 'DELETED',
      hash: billFinancialHash(bill),
      reference: bill.InvoiceNo ?? null,
      raw: bill as object,
    };
    await this.prisma.sourceSnapshot.upsert({
      where: { tenantId_kind_cliniceaId: { tenantId: ctx.tenantId, kind: 'BILL', cliniceaId: bill.ID } },
      create: { tenantId: ctx.tenantId, kind: 'BILL', cliniceaId: bill.ID, ...data },
      update: data,
    });
  }

  private async snapshotPayment(ctx: SyncContext, p: CliniceaPayment) {
    const kind = classifyPayment(p);
    const data = {
      clinicId: p.OrganisationID ?? null,
      ...snapshotDates('PAYMENT', kind, p as object as Record<string, unknown>, ctx.timezone),
      docType: kind,
      total: Math.abs(Number(p.PaymentPaidAmt ?? 0)),
      isDeleted: kind === 'VOID',
      hash: paymentHash(p),
      reference: p.PaymentReceiptNo ?? null,
      raw: p as object,
    };
    await this.prisma.sourceSnapshot.upsert({
      where: { tenantId_kind_cliniceaId: { tenantId: ctx.tenantId, kind: 'PAYMENT', cliniceaId: p.ID } },
      create: { tenantId: ctx.tenantId, kind: 'PAYMENT', cliniceaId: p.ID, ...data },
      update: data,
    });
  }

  private async snapshotRaw(ctx: SyncContext, billId: string) {
    const s = await this.prisma.sourceSnapshot.findUnique({ where: { tenantId_kind_cliniceaId: { tenantId: ctx.tenantId, kind: 'BILL', cliniceaId: billId } } });
    return s?.raw ?? null;
  }
}
