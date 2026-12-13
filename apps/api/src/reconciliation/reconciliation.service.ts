import { Injectable, NotFoundException } from '@nestjs/common';
import { Actor, AuditService } from '../audit/audit.service';
import { fmt, fromFils, inclusiveTaxFils, toFils } from '../common/money';
import { PrismaService } from '../common/prisma.service';
import { ConnectionsService } from '../integrations/connections.service';
import { asPercent } from '../mapping/mapping.rules';

interface Totals {
  bills: number;
  returns: number;
  payments: number;
  /** Cash paid back to patients (Clinicea "Issue Refund" / refund payments). */
  refunds: number;
  vat: number;
  /** Purchase side: expenses + supplier bills, supplier returns, paid to suppliers net of refunds, input VAT. */
  purchases: number;
  purchaseReturns: number;
  supplierPayments: number;
  inputVat: number;
}

const PURCHASE_KINDS = ['EXPENSE', 'STOCK_BILL', 'SUPPLIER_BILL'];

/**
 * Daily control totals per clinic (decision D1).
 *  Clinicea side: the bills and payments the middleware read from Clinicea, by clinic and date.
 *    bills    = bills dated D that were synced as invoices (including ones later cancelled/exchanged)
 *    returns  = return bills dated D + cancellations/exchanges/deletions reversed on D
 *    payments = payments received on D (refunds excluded)
 *    refunds  = cash refunded to patients on D  <->  Wafeq refund payments (on credit notes)
 *  Wafeq side: read live from Wafeq (invoices, credit notes, payments dated D whose external_id
 *    belongs to this integration and whose link points to the clinic).
 *  Closing: figures typed in from the clinic's daily Closing report (Clinicea has no Closing API).
 *
 *  Purchases (Clinicea income/expense vouchers):
 *    purchases        = expenses and supplier bills dated D      <-> Wafeq expenses + bills dated D
 *    purchaseReturns  = returns to suppliers dated D             <-> Wafeq debit notes dated D
 *    supplierPayments = bills paid on D - supplier refunds on D  <-> Wafeq bill payments - debit note refunds
 *  Matched on net purchases and supplier payments. Clinicea vouchers carry no VAT figure, so input VAT
 *  is reported from Wafeq (for the VAT return) and not compared.
 */
@Injectable()
export class ReconciliationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly connections: ConnectionsService,
    private readonly audit: AuditService,
  ) {}

  async run(tenantId: string, date: string) {
    const day = new Date(date + 'T00:00:00Z');
    const settings = await this.prisma.tenantSettings.findUnique({ where: { tenantId } });
    const tol = toFils(settings?.totalsTolerance ?? 0.01);
    const clinics = await this.prisma.clinicMapping.findMany({ where: { tenantId, enabled: true } });

    // ---- Clinicea side from snapshots (only the day's records are loaded, so cost doesn't grow with history)
    const snaps = await this.prisma.sourceSnapshot.findMany({
      where: { tenantId, OR: [{ docDate: day }, { reversalDate: day }] },
    });
    const billIds = snaps.filter((x) => x.kind === 'BILL').map((x) => x.cliniceaId);
    const invoiceLinks = billIds.length ? await this.prisma.externalLink.findMany({ where: { tenantId, entityType: 'INVOICE', cliniceaId: { in: billIds } } }) : [];
    const invoiceLinkByBill = new Map(invoiceLinks.map((l) => [l.cliniceaId, l]));
    // A voucher dated before the sync start date counts only if it was booked anyway (see PurchaseEngine).
    const voucherIds = snaps.filter((x) => x.kind === 'VOUCHER').map((x) => x.cliniceaId);
    const voucherLinks = voucherIds.length ? await this.prisma.externalLink.findMany({ where: { tenantId, cliniceaId: { in: voucherIds }, entityType: { in: ['EXPENSE', 'BILL', 'DEBIT_NOTE'] } } }) : [];
    const bookedVouchers = new Set(voucherLinks.filter((l) => l.wafeqStatus !== 'DELETED').map((l) => l.cliniceaId));
    const startDate = settings?.syncStartDate ?? null;
    const clin = new Map<string, Totals>();
    const get = (m: Map<string, Totals>, k: string) => {
      if (!m.has(k)) m.set(k, { bills: 0, returns: 0, payments: 0, refunds: 0, vat: 0, purchases: 0, purchaseReturns: 0, supplierPayments: 0, inputVat: 0 });
      return m.get(k) as Totals;
    };
    for (const s of snaps) {
      const t = get(clin, s.clinicId ?? '');
      const onDocDate = s.docDate?.getTime() === day.getTime();
      const onReversal = s.reversalDate?.getTime() === day.getTime();
      if (s.kind === 'BILL') {
        const link = invoiceLinkByBill.get(s.cliniceaId);
        const synced = !!link && link.wafeqStatus !== 'DELETED';
        // A write-off reduces net sales and VAT like a return (it becomes a credit note in Wafeq).
        if ((s.docType === 'RETURN' || s.docType === 'WRITE_OFF') && onDocDate) {
          t.returns += toFils(s.total);
          t.vat -= toFils(s.tax);
        } else if (['INVOICE', 'CANCELLED', 'EXCHANGED', 'DELETED'].includes(s.docType)) {
          if (onDocDate && (s.docType === 'INVOICE' || synced)) {
            t.bills += toFils(s.total);
            t.vat += toFils(s.tax);
          }
          if (onReversal && s.docType !== 'INVOICE' && synced) {
            t.returns += toFils(s.total);
            t.vat -= toFils(s.tax);
          }
        }
      } else if (s.kind === 'PAYMENT' && onDocDate && s.docType === 'PAYMENT') {
        t.payments += toFils(s.total);
      } else if (s.kind === 'PAYMENT' && onDocDate && s.docType === 'REFUND') {
        t.refunds += Math.abs(toFils(s.total));
      } else if (s.kind === 'VOUCHER' && (bookedVouchers.has(s.cliniceaId) || !startDate || (!!s.docDate && s.docDate >= startDate))) {
        const ret = s.docType === 'SUPPLIER_RETURN';
        if (!ret && !PURCHASE_KINDS.includes(s.docType)) continue; // other income, deleted
        if (onDocDate) {
          if (ret) t.purchaseReturns += toFils(s.total);
          else t.purchases += toFils(s.total);
        }
        // On a voucher, reversalDate is the day the bill was paid or the return refunded.
        if (onReversal) t.supplierPayments += ret ? -toFils(s.total) : toFils(s.total);
      }
    }

    // ---- Wafeq side, read live
    const wafeq = await this.connections.wafeq(tenantId);
    const purchasesOn = !!settings?.syncPurchases || voucherIds.length > 0;
    const [invoices, creditNotes, payments, expenses, bills, debitNotes, purchaseRates] = await Promise.all([
      wafeq.listInvoices({ invoice_date: date }),
      wafeq.listCreditNotes({ credit_note_date: date }),
      wafeq.listPayments({ date }),
      purchasesOn ? wafeq.listExpenses({ date }) : Promise.resolve([]),
      purchasesOn ? wafeq.listBills({ bill_date: date }) : Promise.resolve([]),
      purchasesOn ? wafeq.listDebitNotes({ debit_note_date: date }) : Promise.resolve([]),
      purchasesOn ? wafeq.listTaxRates('PURCHASES') : Promise.resolve([]),
    ]);
    const ours = <T extends { external_id?: string }>(rows: T[], prefix: string, day: (x: T) => string | undefined) => rows.filter((x) => x.external_id?.startsWith(prefix) && day(x) === date);
    const exps = ours(expenses, 'cl-exp-', (x) => x.date);
    const pbills = ours(bills, 'cl-pbill-', (x) => x.bill_date);
    const dns = ours(debitNotes, 'cl-dn-', (x) => x.debit_note_date);
    const wafeqIds = [...invoices, ...creditNotes, ...payments, ...exps, ...pbills, ...dns].map((x) => x.id);
    const wafeqLinks = wafeqIds.length ? await this.prisma.externalLink.findMany({ where: { tenantId, wafeqId: { in: wafeqIds } } }) : [];
    const byWafeqId = new Map(wafeqLinks.map((l) => [l.wafeqId, l]));
    // Supplier payment links made before they carried a clinic take it from their bill / debit note.
    const payVoucherIds = wafeqLinks.filter((l) => l.entityType === 'BILL_PAYMENT' && !l.clinicId).map((l) => l.cliniceaId);
    const docLinks = payVoucherIds.length ? await this.prisma.externalLink.findMany({ where: { tenantId, cliniceaId: { in: payVoucherIds }, entityType: { in: ['BILL', 'DEBIT_NOTE'] } } }) : [];
    const docClinic = new Map(docLinks.map((l) => [l.cliniceaId, l.clinicId]));
    const clinicOf = (wafeqId: string) => {
      const l = byWafeqId.get(wafeqId);
      return l ? (l.clinicId ?? docClinic.get(l.cliniceaId) ?? '') : null;
    };
    const rateOf = new Map(purchaseRates.map((r) => [r.id, asPercent(r.rate)]));
    const waf = new Map<string, Totals>();
    for (const inv of invoices) {
      const l = byWafeqId.get(inv.id);
      if (!l || !inv.external_id?.startsWith('cl-')) continue;
      const t = get(waf, l.clinicId ?? '');
      t.bills += toFils(inv.amount);
      t.vat += toFils(inv.tax_amount);
    }
    for (const cn of creditNotes) {
      const l = byWafeqId.get(cn.id);
      if (!l || !cn.external_id?.startsWith('cl-')) continue;
      const t = get(waf, l.clinicId ?? '');
      t.returns += toFils(cn.amount);
      t.vat -= toFils(cn.tax_amount);
    }
    for (const p of payments) {
      const clinic = clinicOf(p.id);
      if (clinic === null || !p.external_id?.startsWith('cl-')) continue;
      if (p.external_id.startsWith('cl-pbpay-')) get(waf, clinic).supplierPayments += toFils(p.amount);
      else if (p.external_id.startsWith('cl-dnref-')) get(waf, clinic).supplierPayments -= toFils(p.amount);
      else if (p.credit_note_payments?.length) get(waf, clinic).refunds += Math.abs(toFils(p.amount));
      else get(waf, clinic).payments += toFils(p.amount);
    }
    for (const e of exps) {
      const clinic = clinicOf(e.id);
      if (clinic === null) continue;
      const t = get(waf, clinic);
      t.purchases += toFils(e.amount);
      // Wafeq's expense responses carry no tax amount: work it out from the rate, as Wafeq does.
      t.inputVat += e.tax_amount !== undefined ? toFils(e.tax_amount) : inclusiveTaxFils(toFils(e.amount), e.tax_rate ? (rateOf.get(e.tax_rate) ?? 0) : 0);
    }
    for (const b of pbills) {
      const clinic = clinicOf(b.id);
      if (clinic === null) continue;
      get(waf, clinic).purchases += toFils(b.amount);
      get(waf, clinic).inputVat += toFils(b.tax_amount);
    }
    for (const d of dns) {
      const clinic = clinicOf(d.id);
      if (clinic === null) continue;
      get(waf, clinic).purchaseReturns += toFils(d.amount);
      get(waf, clinic).inputVat -= toFils(d.tax_amount);
    }

    const results = [];
    for (const c of clinics) {
      const a = get(clin, c.cliniceaClinicId);
      const b = get(waf, c.cliniceaClinicId);
      const existing = await this.prisma.reconciliationDay.findUnique({ where: { tenantId_clinicId_date: { tenantId, clinicId: c.cliniceaClinicId, date: day } } });
      // Matched on net sales (bills - returns), payments and VAT. Gross and returns can differ
      // legitimately, e.g. a re-issued invoice books a credit note plus a new invoice.
      const diffs = {
        netSales: a.bills - a.returns - (b.bills - b.returns),
        payments: a.payments - b.payments,
        refunds: a.refunds - b.refunds,
        vat: a.vat - b.vat,
        netPurchases: a.purchases - a.purchaseReturns - (b.purchases - b.purchaseReturns),
        supplierPayments: a.supplierPayments - b.supplierPayments,
      };
      const gross = { bills: a.bills - b.bills, returns: a.returns - b.returns, purchases: a.purchases - b.purchases, purchaseReturns: a.purchaseReturns - b.purchaseReturns };
      const difference = Object.values(diffs).reduce((sum, d) => sum + Math.abs(d), 0);
      const closingIssues: string[] = [];
      if (existing?.closingBills !== null && existing?.closingBills !== undefined && Math.abs(toFils(existing.closingBills) - a.bills) > tol) closingIssues.push('bills');
      if (existing?.closingPayments !== null && existing?.closingPayments !== undefined && Math.abs(toFils(existing.closingPayments) - a.payments) > tol) closingIssues.push('payments');
      if (existing?.closingRefunds !== null && existing?.closingRefunds !== undefined && Math.abs(toFils(existing.closingRefunds) - a.refunds) > tol) closingIssues.push('refunds');
      const status = Object.values(diffs).some((d) => Math.abs(d) > tol) ? 'MISMATCH' : closingIssues.length ? 'CLOSING_MISMATCH' : 'MATCHED';
      const data = {
        cliniceaBills: fromFils(a.bills),
        cliniceaReturns: fromFils(a.returns),
        cliniceaPayments: fromFils(a.payments),
        cliniceaVat: fromFils(a.vat),
        wafeqInvoices: fromFils(b.bills),
        wafeqCreditNotes: fromFils(b.returns),
        wafeqPayments: fromFils(b.payments),
        wafeqVat: fromFils(b.vat),
        cliniceaPurchases: fromFils(a.purchases),
        cliniceaPurchaseReturns: fromFils(a.purchaseReturns),
        cliniceaSupplierPayments: fromFils(a.supplierPayments),
        wafeqPurchases: fromFils(b.purchases),
        wafeqDebitNotes: fromFils(b.purchaseReturns),
        wafeqSupplierPayments: fromFils(b.supplierPayments),
        wafeqInputVat: fromFils(b.inputVat),
        difference: fromFils(difference),
        status: status as 'MATCHED' | 'MISMATCH' | 'CLOSING_MISMATCH',
        details: { refunds: { clinicea: fmt(a.refunds), wafeq: fmt(b.refunds) }, differences: Object.fromEntries(Object.entries(diffs).map(([k, v]) => [k, fmt(v)])), grossDifferences: Object.fromEntries(Object.entries(gross).map(([k, v]) => [k, fmt(v)])), closingIssues },
        computedAt: new Date(),
      };
      const row = await this.prisma.reconciliationDay.upsert({
        where: { tenantId_clinicId_date: { tenantId, clinicId: c.cliniceaClinicId, date: day } },
        create: { tenantId, clinicId: c.cliniceaClinicId, date: day, ...data },
        update: data,
      });
      results.push({ ...row, clinicName: c.clinicName });
    }
    return results;
  }

  async list(tenantId: string, from: string, to: string) {
    const rows = await this.prisma.reconciliationDay.findMany({
      where: { tenantId, date: { gte: new Date(from + 'T00:00:00Z'), lte: new Date(to + 'T00:00:00Z') } },
      orderBy: [{ date: 'desc' }, { clinicId: 'asc' }],
    });
    const clinics = await this.prisma.clinicMapping.findMany({ where: { tenantId } });
    const names = new Map(clinics.map((c) => [c.cliniceaClinicId, c.clinicName]));
    return rows.map((r) => ({ ...r, clinicName: names.get(r.clinicId) ?? r.clinicId }));
  }

  /** Records under a date that explain a difference: what Clinicea had vs what was synced. */
  async drilldown(tenantId: string, clinicId: string, date: string) {
    const day = new Date(date + 'T00:00:00Z');
    const snaps = await this.prisma.sourceSnapshot.findMany({ where: { tenantId, clinicId, OR: [{ docDate: day }, { reversalDate: day }] }, orderBy: { reference: 'asc' } });
    const links = await this.prisma.externalLink.findMany({ where: { tenantId, cliniceaId: { in: snaps.map((s) => s.cliniceaId) } } });
    const jobs = await this.prisma.syncJob.findMany({ where: { tenantId, cliniceaId: { in: snaps.map((s) => s.cliniceaId) } }, orderBy: { createdAt: 'desc' } });
    return snaps.map((s) => {
      const types = s.kind === 'PAYMENT' ? ['PAYMENT'] : s.kind === 'VOUCHER' ? ['EXPENSE', 'BILL', 'DEBIT_NOTE'] : ['INVOICE'];
      const link = links.find((l) => l.cliniceaId === s.cliniceaId && types.includes(l.entityType));
      const job = jobs.find((j) => j.cliniceaId === s.cliniceaId);
      return {
        kind: s.kind,
        type: s.docType,
        reference: s.reference,
        total: Number(s.total),
        wafeqRef: link?.reference ?? null,
        wafeqAmount: link?.amount !== null && link?.amount !== undefined ? Number(link.amount) : null,
        wafeqStatus: link?.wafeqStatus ?? null,
        drift: link?.drift ?? null,
        jobStatus: job?.status ?? null,
        jobId: job?.id ?? null,
      };
    });
  }

  async setClosing(tenantId: string, clinicId: string, date: string, v: { bills?: number | null; payments?: number | null; refunds?: number | null }, actor: Actor) {
    const clinic = await this.prisma.clinicMapping.findUnique({ where: { tenantId_cliniceaClinicId: { tenantId, cliniceaClinicId: clinicId } } });
    if (!clinic) throw new NotFoundException('This clinic was not found, or you don’t have access to it.');
    const day = new Date(date + 'T00:00:00Z');
    const data = { closingBills: v.bills ?? null, closingPayments: v.payments ?? null, closingRefunds: v.refunds ?? null };
    await this.prisma.reconciliationDay.upsert({
      where: { tenantId_clinicId_date: { tenantId, clinicId, date: day } },
      create: { tenantId, clinicId, date: day, ...data },
      update: data,
    });
    await this.audit.record('reconciliation.closing_entered', { tenantId, actor, target: `${clinic.clinicName} ${date}`, details: v });
    return this.run(tenantId, date);
  }
}
