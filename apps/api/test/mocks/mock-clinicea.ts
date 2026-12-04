/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * In-memory Clinicea API for tests and demos: the read endpoints the integration uses, with the
 * shapes from https://api.clinicea.com/swagger/docs/v3 (DTOPatientBill, DTOPatientPayment...).
 * Helpers create bills/payments the way Clinicea would and can POST webhooks to the middleware.
 */
import express from 'express';
import type { Server } from 'http';
import { randomUUID } from 'crypto';

type Doc = Record<string, any>;

export const CLINICS = [
  { ID: 'clinic-dxb', Name: 'Dubai Clinic', OrganisationName: 'Dubai Clinic', HeadOrganisationID: 'head-1', IsHeadOrganization: true },
  { ID: 'clinic-shj', Name: 'Sharjah Clinic', OrganisationName: 'Sharjah Clinic', HeadOrganisationID: 'head-1', IsHeadOrganization: false },
];

export const TAXES = [
  { ID: 'ctax-vat5', Name: 'VAT 5%', TaxPercentage: '5' },
  { ID: 'ctax-exempt', Name: 'Exempt', TaxPercentage: '0' },
];

export interface ItemSpec {
  name: string;
  qty?: number;
  /** Tax-inclusive line total after discount. */
  total: number;
  vat?: boolean;
  category?: string;
  type?: string;
}

function round2(n: number) {
  return Math.round(n * 100) / 100;
}

export class MockClinicea {
  apiKey: string;
  bills = new Map<string, Doc>();
  payments = new Map<string, Doc>();
  deletedBills: Doc[] = [];
  /** Income/expense vouchers and stock movements (purchase side), shaped like the live API. */
  vouchers = new Map<string, Doc>();
  stockTx: Doc[] = [];
  addressBook = new Map<string, Doc>([['corp-axa', { ID: 'corp-axa', Name: 'AXA Insurance Gulf', Email: 'claims@axa.example', Mobile: '0501234567', TRN: '100987654300003' }]]);
  calls: { path: string; query: any }[] = [];
  /** Forced failures; `skip` lets that many matching calls through first (e.g. fail on page 2). */
  failures: { prefix: string; status: number; remaining: number; skip?: number }[] = [];
  private seq = 1000;
  private server?: Server;
  port = 0;

  constructor(apiKey = 'clinicea-test-key-123456') {
    this.apiKey = apiKey;
  }

  get url() {
    return `http://127.0.0.1:${this.port}`;
  }

  reset() {
    this.bills.clear();
    this.payments.clear();
    this.deletedBills = [];
    this.vouchers.clear();
    this.stockTx = [];
    this.calls = [];
    this.failures = [];
  }

  private stamp() {
    return new Date().toISOString().slice(0, 19);
  }

  /** Builds a bill like Clinicea's DTOPatientBill. VAT is inside the item totals (tax-inclusive). */
  createBill(o: {
    items: ItemSpec[];
    patientId?: string;
    patientName?: string;
    email?: string;
    mobile?: string;
    clinicId?: string;
    date?: string;
    billTo?: { type: 'Corporate'; id: string; name: string };
    type?: string;
    status?: string;
    parentId?: string;
    insuranceShare?: number;
    id?: string;
  }): Doc {
    const id = o.id ?? `bill-${randomUUID().slice(0, 8)}`;
    const n = ++this.seq;
    const items = o.items.map((it, i) => {
      const qty = it.qty ?? 1;
      const vat = it.vat !== false;
      const tax = vat ? round2(it.total - it.total / 1.05) : 0;
      return {
        ID: `${id}-i${i}`,
        BillID: id,
        ItemID: `item-${it.name.toLowerCase().replace(/\W+/g, '-')}`,
        ItemName: it.name,
        ItemCategory: it.category ?? 'Consultation',
        ItemType: it.type ?? 'Service',
        Quantity: qty,
        SellingPrice: round2(it.total / qty),
        DiscountAmount: 0,
        TaxID: vat ? 'ctax-vat5' : 'ctax-exempt',
        TaxName: vat ? 'VAT 5%' : 'Exempt',
        TaxRate: vat ? 5 : 0,
        TaxAmount: tax,
        TotalAmount: it.total,
      };
    });
    const total = round2(items.reduce((s, i) => s + i.TotalAmount, 0));
    const patientId = o.patientId ?? 'pat-1';
    const bill: Doc = {
      ID: id,
      InvoiceNo: `INV-${n}`,
      BillDate: (o.date ?? new Date().toISOString().slice(0, 10)) + 'T10:15:00',
      BillDueDate: (o.date ?? new Date().toISOString().slice(0, 10)) + 'T10:15:00',
      BillType: o.type ?? 'Bill',
      BillStatus: o.status ?? 'Due',
      BillParentID: o.parentId,
      BillForID: patientId,
      BillForName: o.patientName ?? 'Aisha Rahman',
      BillForFileNo: `F-${patientId}`,
      BillForMobileNo: o.mobile ?? '0501112233',
      BillForEmailID: o.email ?? 'aisha@example.com',
      BillToID: o.billTo?.id ?? patientId,
      BillToName: o.billTo?.name ?? o.patientName ?? 'Aisha Rahman',
      BillToType: o.billTo?.type ?? 'Patient',
      BillTotal: o.type && /return/i.test(o.type) ? -total : total,
      BillPaid: 0,
      BillDue: total,
      BillInsuranceTotalAmount: o.insuranceShare ?? 0,
      BillPatientTotalAmount: o.insuranceShare ? round2(total - o.insuranceShare) : total,
      IsBillProforma: false,
      IsDeleted: false,
      DataStatus: 1,
      OrganisationID: o.clinicId ?? 'clinic-dxb',
      OrganisationName: CLINICS.find((c) => c.ID === (o.clinicId ?? 'clinic-dxb'))?.Name,
      CreatedDatetime: this.stamp(),
      ModifiedDatetime: this.stamp(),
      BillItems: items,
    };
    if (o.parentId) bill.BillParentInvoiceNo = this.bills.get(o.parentId)?.InvoiceNo;
    this.bills.set(id, bill);
    return bill;
  }

  updateBill(id: string, patch: Doc) {
    const b = this.bills.get(id);
    if (!b) throw new Error('no bill ' + id);
    Object.assign(b, patch, { ModifiedDatetime: this.stamp(), DataStatus: 2 });
    return b;
  }

  deleteBill(id: string) {
    const b = this.bills.get(id);
    if (!b) throw new Error('no bill ' + id);
    this.bills.delete(id);
    const d = { ...b, IsDeleted: true, DataStatus: 3, ModifiedDatetime: this.stamp() };
    this.deletedBills.push(d);
    return d;
  }

  createPayment(o: { amount: number; allocations?: { billId: string; amount: number }[]; mode?: string; type?: string; patientId?: string; date?: string; id?: string; payBy?: { type: string; id: string; name: string } }): Doc {
    const id = o.id ?? `pay-${randomUUID().slice(0, 8)}`;
    const n = ++this.seq;
    const p: Doc = {
      ID: id,
      PaymentDate: (o.date ?? new Date().toISOString().slice(0, 10)) + 'T11:00:00',
      PaymentMode: o.mode ?? 'Cash',
      PaymentPaidAmt: o.amount,
      PaymentBalAmt: 0,
      PaymentReceiptNo: `RCPT-${n}`,
      PatientID: o.patientId ?? 'pat-1',
      PatientName: 'Aisha Rahman',
      PatientFileNo: `F-${o.patientId ?? 'pat-1'}`,
      PaymentType: o.type ?? 'Payment',
      PaymentBillID: o.allocations?.[0]?.billId,
      PayByType: o.payBy?.type ?? 'Patient',
      PayByID: o.payBy?.id ?? o.patientId ?? 'pat-1',
      PayByName: o.payBy?.name ?? 'Aisha Rahman',
      BillPay: (o.allocations ?? []).map((a) => ({ BillingID: a.billId, BillInvoiceNo: this.bills.get(a.billId)?.InvoiceNo, PaidAmt: a.amount })),
      IsDeleted: false,
      DataStatus: 1,
      OrganisationID: this.bills.get(o.allocations?.[0]?.billId ?? '')?.OrganisationID ?? 'clinic-dxb',
      ModifiedDatetime: this.stamp(),
    };
    this.payments.set(id, p);
    for (const a of o.allocations ?? []) {
      const b = this.bills.get(a.billId);
      if (b && !/refund/i.test(p.PaymentType)) {
        b.BillPaid = round2((b.BillPaid ?? 0) + a.amount);
        b.BillDue = round2(Math.abs(b.BillTotal) - b.BillPaid);
        b.BillStatus = b.BillDue <= 0 ? 'Paid' : 'Partially Paid';
        b.ModifiedDatetime = this.stamp();
      }
    }
    return p;
  }

  /** An income/expense voucher. Amount is negative for expenses and returns, as Clinicea stores it. */
  createVoucher(o: Doc): Doc {
    const id = o.ID ?? `vou-${randomUUID().slice(0, 8)}`;
    const v: Doc = { ID: id, InvoiceNo: String(++this.seq), VoucherType: 'Expense', VoucherDate: new Date().toISOString().slice(0, 10) + 'T09:00:00', PaymentDate: '0001-01-01T00:00:00Z', ClinicID: 'clinic-dxb', IsDeleted: false, DataStatus: 1, ModifiedDatetime: this.stamp(), ...o };
    this.vouchers.set(id, v);
    return v;
  }

  updateVoucher(id: string, patch: Doc) {
    const v = this.vouchers.get(id);
    if (!v) throw new Error('no voucher ' + id);
    Object.assign(v, patch, { ModifiedDatetime: this.stamp(), DataStatus: 2 });
    return v;
  }

  /** A stock movement (BuyingPrice per unit, before tax). */
  addStockTx(o: Doc) {
    const t = { ID: `tx-${randomUUID().slice(0, 8)}`, VoucherDate: new Date().toISOString().slice(0, 10) + 'T09:00:00', IsDeleted: false, ModifiedDatetime: this.stamp(), ...o };
    this.stockTx.push(t);
    return t;
  }

  cancelPayment(id: string) {
    const p = this.payments.get(id);
    if (!p) throw new Error('no payment');
    p.PaymentType = 'Cancelled';
    p.IsDeleted = true;
    p.DataStatus = 3;
    p.ModifiedDatetime = this.stamp();
    return p;
  }

  /** Sends a webhook the way a Clinicea webhook entry configured with our per-event URL would. */
  async fire(webhookUrl: string, event: string, payload: Doc) {
    const r = await fetch(`${webhookUrl}?event=${event}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    return { status: r.status, body: await r.json().catch(() => null) };
  }

  async start(port = 0): Promise<this> {
    const app = express();
    app.use((req, res, next) => {
      this.calls.push({ path: req.path, query: req.query });
      if (req.headers.api_key !== this.apiKey) return res.status(401).json({ Message: 'Authorization has been denied for this request.' });
      const f = this.failures.find((x) => req.path.startsWith(x.prefix) && x.remaining > 0);
      if (f && f.skip) f.skip--;
      else if (f) {
        f.remaining--;
        return res.status(f.status).json({ Message: 'forced failure' });
      }
      next();
    });
    const since = (q: any) => String(q.lastSyncDTime ?? q.lastSyncDate ?? '2000-01-01T00:00:00');
    const page = (rows: Doc[], q: any) => {
      const p = Number(q.pageNo ?? q.intPageNo ?? 1);
      const size = Number(q.pageSize ?? 10);
      return rows.slice((p - 1) * size, p * size);
    };
    app.get('/api/v3/organization/getChanges', (_req, res) => res.json(CLINICS));
    app.get('/api/v3/tax/getChanges', (_req, res) => res.json(TAXES));
    app.get('/api/v3/bills/getBillsDetailsByID', (req, res) => {
      const b = this.bills.get(String(req.query.billingID));
      return b ? res.json(b) : res.status(404).json({ Message: 'Not found' });
    });
    app.get('/api/v3/bills/getChanges', (req, res) => {
      const rows = [...this.bills.values()].filter((b) => b.ModifiedDatetime >= since(req.query) && (!req.query.clinicID || b.OrganisationID === req.query.clinicID));
      res.json(page(rows, req.query));
    });
    app.get('/api/v1/bills/getDeletedBills', (req, res) => res.json(page(this.deletedBills.filter((b) => b.ModifiedDatetime >= since(req.query)), req.query)));
    app.get('/api/v3/payments/getPaymentsByBill', (req, res) =>
      res.json([...this.payments.values()].filter((p) => !p.IsDeleted && (p.BillPay ?? []).some((a: Doc) => a.BillingID === req.query.billID))),
    );
    app.get('/api/v3/payments/getChanges', (req, res) => res.json(page([...this.payments.values()].filter((p) => p.ModifiedDatetime >= since(req.query)), req.query)));
    app.get('/api/v3/incomeExpenseVoucher/getChanges', (req, res) => res.json(page([...this.vouchers.values()].filter((v) => v.ModifiedDatetime >= since(req.query)), req.query)));
    app.get('/api/v3/stockMovement/getTransactions', (req, res) => res.json(page(this.stockTx.filter((t) => t.ModifiedDatetime >= since(req.query)), req.query)));
    app.get('/api/v3/patients/getPatientByID', (req, res) => res.json({ ID: req.query.patientID, Name: 'Aisha Rahman', FileNo: `F-${req.query.patientID}`, Mobile: '0501112233', Email: 'aisha@example.com' }));
    app.get('/api/v3/addressbook/getAddressBookByID', (req, res) => {
      const a = this.addressBook.get(String(req.query.addressBookID));
      return a ? res.json(a) : res.status(404).json({ Message: 'Not found' });
    });
    await new Promise<void>((resolve) => {
      this.server = app.listen(port, '127.0.0.1', () => {
        this.port = (this.server!.address() as { port: number }).port;
        resolve();
      });
    });
    return this;
  }

  async stop() {
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }
}
