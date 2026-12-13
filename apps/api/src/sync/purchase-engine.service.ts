import { Injectable } from '@nestjs/common';
import { CryptoService } from '../common/crypto.service';
import { SyncError } from '../common/errors';
import { fromFils, inclusiveTaxFils, toFils } from '../common/money';
import { PrismaService } from '../common/prisma.service';
import { RedisService } from '../common/redis.service';
import type { CliniceaStockTransaction, CliniceaVoucher } from '../integrations/clinicea.types';
import { localDate, snapshotDates } from './classify';
import { buildPurchaseLines, classifyVoucher, describeTotals, expenseAccount, isPaid, purchaseTax, VoucherKind, voucherClinic, voucherHash, voucherVendor } from './purchases';
import { Outcome, step, SyncContext } from './sync-context';
import { paymentAccount } from './transform';

type LinkType = 'CONTACT' | 'EXPENSE' | 'BILL' | 'DEBIT_NOTE' | 'BILL_PAYMENT';

/** Deterministic external_ids for purchase documents (see `ext` in sync-engine for the sales side). */
export const purchaseExt = {
  vendor: (id: string) => `cl-vendor-${id}`,
  expense: (id: string) => `cl-exp-${id}`,
  bill: (id: string) => `cl-pbill-${id}`,
  debitNote: (id: string) => `cl-dn-${id}`,
  billPayment: (id: string) => `cl-pbpay-${id}`,
  debitNoteRefund: (id: string) => `cl-dnref-${id}`,
};

/**
 * Books Clinicea income/expense vouchers in Wafeq: expenses, supplier bills (stock received),
 * debit notes (stock returned) and the payment of a bill once Clinicea records it as paid.
 * Same safety rules as the sales side: link lookup, then external_id lookup, then an idempotent write.
 */
@Injectable()
export class PurchaseEngine {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly redis: RedisService,
  ) {}

  async runVoucher(ctx: SyncContext, voucherId: string): Promise<Outcome> {
    const v = (ctx.hints.payload as CliniceaVoucher | undefined) ?? (await this.snapshot(ctx, voucherId));
    if (!v || v.ID !== voucherId) throw new SyncError('VALIDATION', 'VOUCHER_NOT_FOUND', `Voucher ${voucherId} is not in the last poll; it will be picked up again by the next poll.`);
    let kind = classifyVoucher(v);
    // A vendor expense booked as a bill while unpaid stays a bill once it is paid: it gets a bill
    // payment, not a second (expense) booking.
    if (kind === 'EXPENSE' && (await this.link(ctx, 'BILL', v.ID))) kind = 'SUPPLIER_BILL';
    step(ctx, 'classify', { kind, type: v.VoucherType, link: v.LinkType, paid: isPaid(v) });
    await this.saveSnapshot(ctx, v, kind);
    const ref = `Voucher ${v.InvoiceNo ?? v.ID}`;

    if (kind === 'DELETED') return this.deleteVoucher(ctx, v, ref);
    if (kind === 'OTHER_INCOME') return { status: 'SKIPPED', summary: `Income voucher ${v.InvoiceNo}: other income is not synced`, reference: ref };
    // The start date only stops NEW documents: a voucher already in Wafeq keeps being followed
    // (e.g. its bill gets paid), even if Clinicea moves its date when it is edited.
    const booked = await this.prisma.externalLink.count({ where: { tenantId: ctx.tenantId, cliniceaId: v.ID, entityType: { in: ['EXPENSE', 'BILL', 'DEBIT_NOTE'] } } });
    if (!booked && ctx.settings.syncStartDate && (localDate(v.VoucherDate, ctx.timezone) ?? '') < ctx.settings.syncStartDate.toISOString().slice(0, 10)) {
      return { status: 'SKIPPED', summary: `Dated before the sync start date`, reference: ref };
    }
    if (kind === 'EXPENSE') return this.upsertExpense(ctx, v, ref);
    if (kind === 'SUPPLIER_RETURN') return this.upsertDebitNote(ctx, v, ref);
    return this.upsertBill(ctx, v, kind, ref);
  }

  // ------------------------------------------------------------------ expense

  private async upsertExpense(ctx: SyncContext, v: CliniceaVoucher, ref: string): Promise<Outcome> {
    const hash = voucherHash(v);
    const link = await this.link(ctx, 'EXPENSE', v.ID);
    if (link && link.sourceHash === hash) return { status: 'SUCCEEDED', summary: 'Already in Wafeq, no change', reference: ref, wafeqRef: link.wafeqId };
    if (link && link.wafeqStatus !== 'DELETED') {
      // An expense has no payments or allocations hanging off it: replacing it is safe.
      await ctx.wafeq.deleteExpense(link.wafeqId, this.key(ctx, 'delete-expense', v.ID, link.sourceHash ?? ''));
      step(ctx, 'wafeq.deleteExpense', { id: link.wafeqId, reason: 'edited in Clinicea' });
      // Keep the link (marked deleted) rather than removing it: if the replacement below fails, the
      // retry must still know a replacement is due and use the versioned external_id.
      await this.prisma.externalLink.update({ where: { id: link.id }, data: { wafeqStatus: 'DELETED', lastSyncedAt: new Date() } });
    }
    const totalFils = Math.abs(toFils(v.Amount));
    // Accrual: the expense is dated when it was incurred (voucher date), not when it was paid.
    const date = localDate(v.VoucherDate, ctx.timezone)!;
    const tax = purchaseTax(ctx.purchases, v, 'EXPENSE');
    const clinic = this.clinic(ctx, voucherClinic(v, 'EXPENSE'));
    // Wafeq keeps a deleted expense's external_id reserved: a replacement gets a versioned one.
    const externalId = link ? `${purchaseExt.expense(v.ID)}-${hash.slice(0, 8)}` : purchaseExt.expense(v.ID);
    let exp = await ctx.wafeq.findExpense(externalId);
    if (!exp) {
      const vendor = voucherVendor(v, 'EXPENSE');
      exp = await ctx.wafeq.createExpense(
        {
          account: expenseAccount(ctx.purchases, v.AccountHead),
          amount: fromFils(totalFils),
          currency: ctx.currency,
          date,
          description: [v.AccountHead, v.Comments].filter(Boolean).join(' · ') || `Clinicea expense ${v.InvoiceNo}`,
          paid_through_account: paymentAccount(ctx.mappings, v.PaymentMode),
          tax_amount_type: 'TAX_INCLUSIVE',
          tax_rate: tax?.id ?? null,
          contact: vendor ? await this.ensureVendor(ctx, vendor) : undefined,
          cost_center: clinic.costCenter,
          branch: clinic.branch,
          reference: [`Clinicea expense ${v.InvoiceNo}`, v.ReferenceNo].filter(Boolean).join(' / '),
          external_id: externalId,
        },
        this.key(ctx, 'create-expense', v.ID, hash),
      );
      step(ctx, 'wafeq.createExpense', { id: exp.id, amount: exp.amount, tax: exp.tax_amount });
    }
    if (Math.abs(toFils(exp.amount) - totalFils) > ctx.settings.toleranceFils) {
      throw new SyncError('VALIDATION', 'TOTALS_DIFFER', `Expense ${v.InvoiceNo}: ${describeTotals(totalFils, exp.amount)}`);
    }
    // Wafeq's expense responses carry no tax amount: work the VAT out of the inclusive total.
    const vatFils = exp.tax_amount !== undefined ? toFils(exp.tax_amount) : inclusiveTaxFils(totalFils, tax?.ratePercent ?? 0);
    await this.saveLink(ctx, 'EXPENSE', v.ID, exp.id, externalId, { hash, amount: totalFils, tax: vatFils, date, clinicId: voucherClinic(v, 'EXPENSE'), reference: ref, status: exp.status ?? 'CREATED' });
    return { status: 'SUCCEEDED', summary: `Expense ${v.InvoiceNo} booked for ${fromFils(totalFils).toFixed(2)} ${ctx.currency}${tax ? ' incl. VAT' : ''}`, reference: ref, wafeqRef: exp.id };
  }

  // ------------------------------------------------------------------ supplier bill

  private async upsertBill(ctx: SyncContext, v: CliniceaVoucher, kind: VoucherKind, ref: string): Promise<Outcome> {
    const hash = voucherHash(v);
    const totalFils = Math.abs(toFils(v.Amount));
    let link = await this.link(ctx, 'BILL', v.ID);
    let summary: string;
    let billId: string;

    if (link) {
      billId = link.wafeqId;
      // A voucher that only gained a payment date is the normal "paid" path; a different amount is an edit.
      if (toFils(Number(link.amount ?? 0)) !== totalFils) {
        const inWafeq = toFils((await ctx.wafeq.getBill(link.wafeqId))?.amount ?? 0);
        await this.acceptHandAdjustment(link.id, inWafeq, totalFils, `${ref} was changed in Clinicea after its bill was booked (now ${fromFils(totalFils).toFixed(2)}, Wafeq bill ${fromFils(inWafeq).toFixed(2)}). Change the Wafeq bill to ${fromFils(totalFils).toFixed(2)}, then click Retry.`);
      }
      summary = 'Bill already in Wafeq';
    } else {
      const vendor = voucherVendor(v, kind);
      if (!vendor) throw new SyncError('VALIDATION', 'NO_VENDOR', `${ref} has no vendor.`);
      const contact = await this.ensureVendor(ctx, vendor);
      const clinic = this.clinic(ctx, voucherClinic(v, kind));
      // With inventory valuation on, stock received goes onto the inventory account; it becomes a
      // cost only when used or sold (inventory journals).
      const account = kind === 'STOCK_BILL' && ctx.settings.inventoryAccountId ? ctx.settings.inventoryAccountId : expenseAccount(ctx.purchases, v.AccountHead);
      const tax = purchaseTax(ctx.purchases, v, kind);
      const txs = kind === 'STOCK_BILL' ? await this.stockLines(ctx, v, 'received') : [];
      const supplierRef = txs.find((t) => t.ReferenceNo)?.ReferenceNo;
      const built = buildPurchaseLines({ totalFils, txs, account, costCenter: clinic.costCenter, tax, fallbackDescription: kind === 'STOCK_BILL' ? `Stock received (Clinicea receive ${v.LinkTypeNo ?? ''})`.trim() : v.AccountHead || 'Purchase' });
      step(ctx, 'build-lines', { source: built.source, lines: built.lines.length, items: txs.length });
      if (built.source === 'single' && kind === 'STOCK_BILL') ctx.warnings.push('PURCHASE_ITEMS_NOT_ITEMISED');
      const date = localDate(v.VoucherDate, ctx.timezone)!;
      const externalId = purchaseExt.bill(v.ID);
      let bill = await ctx.wafeq.findBill(externalId);
      if (!bill) {
        bill = await ctx.wafeq.createBill(
          {
            contact,
            currency: ctx.currency,
            bill_date: date,
            bill_due_date: date,
            // The supplier's own invoice number when the receive carried one.
            bill_number: supplierRef || `CL-EXP-${v.InvoiceNo}`,
            reference: `Clinicea expense voucher ${v.InvoiceNo}`,
            order_number: kind === 'STOCK_BILL' && v.LinkTypeNo ? `Receive ${v.LinkTypeNo}` : undefined,
            external_id: externalId,
            tax_amount_type: built.taxAmountType,
            status: ctx.settings.finalizeInvoices ? 'AUTHORIZED' : 'DRAFT',
            branch: clinic.branch,
            line_items: built.lines,
          },
          this.key(ctx, 'create-bill', v.ID),
        );
        step(ctx, 'wafeq.createBill', { id: bill.id, amount: bill.amount, tax: bill.tax_amount, status: bill.status });
      }
      if (Math.abs(toFils(bill.amount) - totalFils) > ctx.settings.toleranceFils) {
        throw new SyncError('VALIDATION', 'TOTALS_DIFFER', `Bill for ${ref}: ${describeTotals(totalFils, bill.amount)}. Review bill ${bill.bill_number} in Wafeq.`);
      }
      link = await this.saveLink(ctx, 'BILL', v.ID, bill.id, externalId, { hash, amount: totalFils, tax: toFils(bill.tax_amount ?? 0), date, clinicId: voucherClinic(v, kind), reference: bill.bill_number, contact, status: bill.status });
      billId = bill.id;
      summary = `Bill ${bill.bill_number} booked for ${fromFils(totalFils).toFixed(2)} ${ctx.currency} (VAT ${fromFils(toFils(bill.tax_amount ?? 0)).toFixed(2)})`;
    }

    if (isPaid(v)) summary += await this.payBill(ctx, v, billId, link!.contactWafeqId, totalFils, voucherClinic(v, kind));
    else await this.prisma.externalLink.update({ where: { id: link!.id }, data: { sourceHash: hash } });
    return { status: 'SUCCEEDED', summary, reference: ref, wafeqRef: billId };
  }

  /** The vendor was paid in Clinicea: record the bill payment once. */
  private async payBill(ctx: SyncContext, v: CliniceaVoucher, billId: string, contact: string | null, totalFils: number, clinicId: string | undefined): Promise<string> {
    const done = await this.link(ctx, 'BILL_PAYMENT', v.ID);
    if (done) return '; payment already recorded';
    const bill = await ctx.wafeq.getBill(billId);
    if (bill && bill.status === 'DRAFT') {
      ctx.warnings.push('BILL_PAYMENT_WAITS_FOR_APPROVAL');
      return '; paid in Clinicea, payment waits until the bill is approved in Wafeq';
    }
    const externalId = purchaseExt.billPayment(v.ID);
    let pay = await ctx.wafeq.findPayment(externalId);
    const date = localDate(v.PaymentDate, ctx.timezone)!;
    if (!pay) {
      const amount = fromFils(totalFils);
      pay = await ctx.wafeq.createPayment(
        {
          amount,
          currency: ctx.currency,
          date,
          paid_through_account: paymentAccount(ctx.mappings, v.PaymentMode),
          contact: contact ?? undefined,
          reference: `Clinicea expense voucher ${v.InvoiceNo}`,
          external_id: externalId,
          bill_payments: [{ bill: billId, amount, amount_to_pcy: amount }],
        },
        this.key(ctx, 'pay-bill', v.ID),
      );
      step(ctx, 'wafeq.createPayment(bill)', { id: pay.id, amount });
    }
    await this.saveLink(ctx, 'BILL_PAYMENT', v.ID, pay.id, externalId, { hash: voucherHash(v), amount: totalFils, date, clinicId, reference: v.InvoiceNo, status: 'PAID' });
    return `; paid ${fromFils(totalFils).toFixed(2)} ${ctx.currency}`;
  }

  // ------------------------------------------------------------------ return to vendor

  private async upsertDebitNote(ctx: SyncContext, v: CliniceaVoucher, ref: string): Promise<Outcome> {
    const hash = voucherHash(v);
    const totalFils = Math.abs(toFils(v.Amount));
    const link = await this.link(ctx, 'DEBIT_NOTE', v.ID);
    if (link) {
      if (toFils(Number(link.amount ?? 0)) !== totalFils) {
        const inWafeq = toFils((link.externalId ? await ctx.wafeq.findDebitNote(link.externalId) : null)?.amount ?? 0);
        await this.acceptHandAdjustment(link.id, inWafeq, totalFils, `${ref} was changed in Clinicea after its debit note was booked (now ${fromFils(totalFils).toFixed(2)}, Wafeq ${fromFils(inWafeq).toFixed(2)}). Change the Wafeq debit note to ${fromFils(totalFils).toFixed(2)}, then click Retry.`);
      }
      const refund = isPaid(v) ? await this.refundDebitNote(ctx, v, link.wafeqId, link.contactWafeqId, totalFils, link.clinicId ?? undefined) : '';
      return { status: 'SUCCEEDED', summary: `Debit note already in Wafeq${refund}`, reference: ref, wafeqRef: link.wafeqId };
    }
    const vendor = voucherVendor(v, 'SUPPLIER_RETURN');
    if (!vendor) throw new SyncError('VALIDATION', 'NO_VENDOR', `${ref} has no vendor.`);
    const contact = await this.ensureVendor(ctx, vendor);
    const clinic = this.clinic(ctx, voucherClinic(v, 'SUPPLIER_RETURN'));
    const txs = await this.stockLines(ctx, v, 'returned');
    const built = buildPurchaseLines({
      totalFils,
      txs,
      account: ctx.settings.inventoryAccountId ?? expenseAccount(ctx.purchases, v.AccountHead),
      costCenter: clinic.costCenter,
      tax: purchaseTax(ctx.purchases, v, 'SUPPLIER_RETURN'),
      fallbackDescription: `Stock returned (Clinicea return ${v.LinkTypeNo ?? ''})`.trim(),
    });
    step(ctx, 'build-lines', { source: built.source, lines: built.lines.length, items: txs.length });
    const date = localDate(v.VoucherDate, ctx.timezone)!;
    const externalId = purchaseExt.debitNote(v.ID);
    let dn = await ctx.wafeq.findDebitNote(externalId);
    if (!dn) {
      dn = await ctx.wafeq.createDebitNote(
        {
          contact,
          currency: ctx.currency,
          debit_note_date: date,
          debit_note_number: `CL-DN-${v.InvoiceNo}`,
          reference: `Clinicea return ${v.LinkTypeNo ?? ''} / voucher ${v.InvoiceNo}`,
          external_id: externalId,
          tax_amount_type: built.taxAmountType,
          status: ctx.settings.finalizeInvoices ? 'POSTED' : 'DRAFT',
          branch: clinic.branch ?? undefined,
          line_items: built.lines,
        },
        this.key(ctx, 'create-debit-note', v.ID),
      );
      step(ctx, 'wafeq.createDebitNote', { id: dn.id, amount: dn.amount, tax: dn.tax_amount });
    }
    if (Math.abs(toFils(dn.amount) - totalFils) > ctx.settings.toleranceFils) {
      throw new SyncError('VALIDATION', 'TOTALS_DIFFER', `Debit note for ${ref}: ${describeTotals(totalFils, dn.amount)}`);
    }
    await this.saveLink(ctx, 'DEBIT_NOTE', v.ID, dn.id, externalId, { hash, amount: totalFils, tax: toFils(dn.tax_amount ?? 0), date, clinicId: voucherClinic(v, 'SUPPLIER_RETURN'), reference: dn.debit_note_number, contact, status: dn.status });
    // Clinicea does not say which receive a return belongs to, so the credit stays on the supplier's
    // account until the supplier refunds it (voucher marked paid) or an accountant applies it to a bill.
    const refund = isPaid(v) ? await this.refundDebitNote(ctx, v, dn.id, contact, totalFils, voucherClinic(v, 'SUPPLIER_RETURN')) : '';
    return { status: 'SUCCEEDED', summary: `Debit note ${dn.debit_note_number} for ${fromFils(totalFils).toFixed(2)} ${ctx.currency}${refund || ', left as supplier credit'}`, reference: ref, wafeqRef: dn.id };
  }

  /** The supplier refunded the return in Clinicea (return voucher marked paid): record the money received once. */
  private async refundDebitNote(ctx: SyncContext, v: CliniceaVoucher, debitNoteId: string, contact: string | null, totalFils: number, clinicId: string | undefined): Promise<string> {
    if (await this.link(ctx, 'BILL_PAYMENT', v.ID)) return '; refund already recorded';
    const externalId = purchaseExt.debitNoteRefund(v.ID);
    const date = localDate(v.PaymentDate, ctx.timezone)!;
    let pay = await ctx.wafeq.findPayment(externalId);
    if (!pay) {
      const amount = fromFils(totalFils);
      pay = await ctx.wafeq.createPayment(
        {
          amount,
          currency: ctx.currency,
          date,
          paid_through_account: paymentAccount(ctx.mappings, v.PaymentMode),
          contact: contact ?? undefined,
          reference: `Supplier refund, Clinicea voucher ${v.InvoiceNo}`,
          external_id: externalId,
          debit_note_payments: [{ debit_note: debitNoteId, amount, amount_to_pcy: amount }],
        },
        this.key(ctx, 'refund-debit-note', v.ID),
      );
      step(ctx, 'wafeq.createPayment(debit note refund)', { id: pay.id, amount });
    }
    await this.saveLink(ctx, 'BILL_PAYMENT', v.ID, pay.id, externalId, { hash: voucherHash(v), amount: totalFils, date, clinicId, reference: v.InvoiceNo, status: 'REFUNDED' });
    return `; supplier refunded ${fromFils(totalFils).toFixed(2)} ${ctx.currency}`;
  }

  // ------------------------------------------------------------------ deletion

  private async deleteVoucher(ctx: SyncContext, v: CliniceaVoucher, ref: string): Promise<Outcome> {
    const links = await this.prisma.externalLink.findMany({ where: { tenantId: ctx.tenantId, cliniceaId: v.ID, entityType: { in: ['EXPENSE', 'BILL', 'DEBIT_NOTE', 'BILL_PAYMENT'] }, NOT: { wafeqStatus: 'DELETED' } } });
    if (!links.length) return { status: 'SKIPPED', summary: 'Deleted in Clinicea before it reached Wafeq', reference: ref };
    // Payments first: Wafeq will not delete a bill or debit note that still has a payment on it.
    const order = ['BILL_PAYMENT', 'EXPENSE', 'BILL', 'DEBIT_NOTE'];
    links.sort((a, b) => order.indexOf(a.entityType) - order.indexOf(b.entityType));
    for (const l of links) {
      try {
        const k = this.key(ctx, 'delete', l.entityType, v.ID);
        if (l.entityType === 'EXPENSE') await ctx.wafeq.deleteExpense(l.wafeqId, k);
        else if (l.entityType === 'BILL') await ctx.wafeq.deleteBill(l.wafeqId, k);
        else if (l.entityType === 'DEBIT_NOTE') await ctx.wafeq.deleteDebitNote(l.wafeqId, k);
        else await ctx.wafeq.deletePayment(l.wafeqId, k);
      } catch (e) {
        throw new SyncError('BUSINESS', 'PURCHASE_DELETE_REFUSED', `${ref} was deleted in Clinicea, but Wafeq refused to delete ${l.entityType.toLowerCase().replace('_', ' ')} ${l.reference ?? l.wafeqId}: ${(e as Error).message}. Void it in Wafeq by hand.`);
      }
      step(ctx, `wafeq.delete(${l.entityType})`, { id: l.wafeqId });
      await this.prisma.externalLink.update({ where: { id: l.id }, data: { wafeqStatus: 'DELETED', lastSyncedAt: new Date() } });
    }
    return { status: 'SUCCEEDED', summary: `Deleted in Wafeq (${links.map((l) => l.entityType.toLowerCase().replace('_', ' ')).join(', ')})`, reference: ref };
  }

  // ------------------------------------------------------------------ helpers

  /**
   * Stock movements behind a receive or return: same voucher number, direction and vendor. Read from
   * a short window around the voucher (Clinicea has no get-by-ID for stock vouchers).
   */
  private async stockLines(ctx: SyncContext, v: CliniceaVoucher, dir: 'received' | 'returned'): Promise<CliniceaStockTransaction[]> {
    const created = new Date(v.ModifiedDatetime ?? v.VoucherDate ?? Date.now());
    const since = new Date(Math.min(created.getTime(), new Date(v.VoucherDate ?? created).getTime()) - 86_400_000);
    let txs: CliniceaStockTransaction[] = [];
    try {
      txs = await ctx.clinicea.getStockTransactions(since);
      if ((txs as { truncated?: boolean }).truncated) ctx.warnings.push('STOCK_LINES_TRUNCATED');
    } catch (e) {
      if ((e as SyncError).errorClass === 'RATE_LIMITED') throw e;
      ctx.warnings.push('STOCK_LINES_UNAVAILABLE');
      return [];
    }
    const vendor = voucherVendor(v, dir === 'returned' ? 'SUPPLIER_RETURN' : 'STOCK_BILL')?.id;
    const match = txs.filter(
      (t) =>
        !t.IsDeleted &&
        t.InvoiceNo === v.LinkTypeNo &&
        (dir === 'received' ? /receivedvendor/i.test(t.StockDirection ?? '') && t.SuppliedByID === vendor : /return/i.test(t.StockDirection ?? '') && t.SuppliedToID === vendor),
    );
    step(ctx, 'clinicea.getStockTransactions', { read: txs.length, matched: match.length });
    return match;
  }

  private clinic(ctx: SyncContext, clinicId: string | undefined) {
    const c = ctx.mappings.clinics.find((x) => x.cliniceaClinicId === clinicId);
    return { costCenter: c?.wafeqCostCenterId ?? null, branch: c?.wafeqBranchId ?? null };
  }

  async ensureVendor(ctx: SyncContext, vendor: { id: string; name: string }): Promise<string> {
    const key = `vendor:${vendor.id}`;
    const existing = await this.link(ctx, 'CONTACT', key);
    if (existing) return existing.wafeqId;
    return this.redis.withLock(`${ctx.tenantId}:contact:${key}`, async () => {
      const again = await this.link(ctx, 'CONTACT', key);
      if (again) return again.wafeqId;
      const externalId = purchaseExt.vendor(vendor.id);
      let contact = await ctx.wafeq.findContact(externalId);
      if (!contact) {
        contact = await ctx.wafeq.createContact({ name: vendor.name, external_id: externalId, is_supplier: true, party_type: 'business', country: ctx.country }, this.key(ctx, 'create-vendor', vendor.id));
        step(ctx, 'wafeq.createContact(supplier)', { id: contact.id });
      }
      await this.saveLink(ctx, 'CONTACT', key, contact.id, externalId, { reference: contact.name, status: 'ACTIVE' });
      return contact.id;
    });
  }

  private key(ctx: SyncContext, ...parts: string[]) {
    return this.crypto.idempotencyKey(ctx.tenantId, ...parts);
  }

  /**
   * A voucher whose amount changed after its Wafeq document was booked. Wafeq documents are corrected
   * by hand; once the Wafeq total matches Clinicea's, record that and carry on (e.g. book the payment),
   * so Retry works instead of comparing against the old amount for ever.
   */
  private async acceptHandAdjustment(linkId: string, wafeqFils: number, cliniceaFils: number, message: string) {
    if (wafeqFils !== cliniceaFils) throw new SyncError('BUSINESS', 'PURCHASE_EDITED_AFTER_SYNC', message);
    await this.prisma.externalLink.update({ where: { id: linkId }, data: { amount: fromFils(cliniceaFils) } });
  }

  private link(ctx: SyncContext, entityType: LinkType, cliniceaId: string) {
    return this.prisma.externalLink.findUnique({ where: { tenantId_entityType_cliniceaId: { tenantId: ctx.tenantId, entityType, cliniceaId } } });
  }

  private saveLink(
    ctx: SyncContext,
    entityType: LinkType,
    cliniceaId: string,
    wafeqId: string,
    externalId: string,
    o: { hash?: string; amount?: number; tax?: number; date?: string; clinicId?: string; reference?: string; contact?: string; status?: string },
  ) {
    const data = {
      wafeqId,
      externalId,
      wafeqStatus: o.status ?? null,
      sourceHash: o.hash ?? null,
      amount: o.amount !== undefined ? fromFils(o.amount) : null,
      taxAmount: o.tax !== undefined ? fromFils(o.tax) : null,
      clinicId: o.clinicId ?? null,
      docDate: o.date ? new Date(o.date + 'T00:00:00Z') : null,
      reference: o.reference ?? null,
      contactWafeqId: o.contact ?? null,
      lastSyncedAt: new Date(),
    };
    return this.prisma.externalLink.upsert({
      where: { tenantId_entityType_cliniceaId: { tenantId: ctx.tenantId, entityType, cliniceaId } },
      create: { tenantId: ctx.tenantId, entityType, cliniceaId, ...data },
      update: data,
    });
  }

  private async snapshot(ctx: SyncContext, id: string) {
    const s = await this.prisma.sourceSnapshot.findUnique({ where: { tenantId_kind_cliniceaId: { tenantId: ctx.tenantId, kind: 'VOUCHER', cliniceaId: id } } });
    return (s?.raw as CliniceaVoucher | undefined) ?? null;
  }

  private async saveSnapshot(ctx: SyncContext, v: CliniceaVoucher, kind: VoucherKind) {
    const data = {
      clinicId: voucherClinic(v, kind) ?? null,
      ...snapshotDates('VOUCHER', kind, v as object as Record<string, unknown>, ctx.timezone),
      docType: kind,
      total: Math.abs(Number(v.Amount ?? 0)),
      isDeleted: kind === 'DELETED',
      hash: voucherHash(v),
      reference: v.InvoiceNo ?? null,
      raw: v as object,
    };
    await this.prisma.sourceSnapshot.upsert({
      where: { tenantId_kind_cliniceaId: { tenantId: ctx.tenantId, kind: 'VOUCHER', cliniceaId: v.ID } },
      create: { tenantId: ctx.tenantId, kind: 'VOUCHER', cliniceaId: v.ID, ...data },
      update: data,
    });
  }
}
