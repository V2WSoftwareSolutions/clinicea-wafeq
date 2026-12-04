/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * In-memory Wafeq API for tests and demos. Behaviour follows developer.wafeq.com:
 *  - Authorization: Api-Key <key>; 401 otherwise
 *  - X-Wafeq-Idempotency-Key must be a UUID v4; same key + method + path within 1 h replays the response
 *    with X-Wafeq-Idempotent-Replayed: true
 *  - list endpoints: { count, next, previous, results }, filters incl. external_id
 *  - tax per line, rounded half up to 2 dp; TAX_INCLUSIVE supported
 *  - organisation without VAT TRN: sales tax rate > 0% refused with code vat_trn_required
 *  - invoice balance = amount - invoice_payments - applied credit notes
 */
import express from 'express';
import type { Server } from 'http';
import { randomUUID } from 'crypto';

type Doc = Record<string, any>;
const PLACES = ['ABU_DHABI', 'AJMAN', 'DUBAI', 'FUJAIRAH', 'OUTSIDE_UAE', 'RAS_AL_KHAIMAH', 'SHARJAH', 'UMM_AL_QUWAIN'];

export interface MockWafeqOptions {
  apiKey?: string;
  hasTrn?: boolean;
}

type Kind = 'invoice' | 'credit' | 'payment' | 'contact' | 'expense' | 'bill' | 'debit';

export class MockWafeq {
  apiKey: string;
  hasTrn: boolean;
  orgId = 'org_mock';
  invoices: Doc[] = [];
  creditNotes: Doc[] = [];
  payments: Doc[] = [];
  expenses: Doc[] = [];
  bills: Doc[] = [];
  debitNotes: Doc[] = [];
  /** Like the live API: a deleted document's external_id stays taken. */
  reservedExternalIds = new Set<string>();
  contacts: Doc[] = [];
  calls: { method: string; path: string; body?: any; replay?: boolean }[] = [];
  /** Forced failures: next N calls to a path prefix answer with this status. */
  failures: { prefix: string; status: number; remaining: number; retryAfter?: number; method?: string }[] = [];
  private idem = new Map<string, { status: number; body: any; at: number }>();
  accounts = [
    { id: 'acc_sales', account_code: '4000', name_en: 'Sales', classification: 'REVENUE', sub_classification: 'INCOME', is_payment_enabled: false },
    { id: 'acc_services', account_code: '4010', name_en: 'Medical Services', classification: 'REVENUE', sub_classification: 'INCOME', is_payment_enabled: false },
    { id: 'acc_pharmacy', account_code: '4020', name_en: 'Pharmacy Sales', classification: 'REVENUE', sub_classification: 'INCOME', is_payment_enabled: false },
    { id: 'acc_cash', account_code: '1010', name_en: 'Petty Cash', classification: 'ASSET', sub_classification: 'CASH_EQUIVALENTS', is_payment_enabled: true },
    { id: 'acc_bank', account_code: '1020', name_en: 'Bank - ENBD', classification: 'ASSET', sub_classification: 'CASH_EQUIVALENTS', is_payment_enabled: true },
    { id: 'acc_card', account_code: '1030', name_en: 'Card Clearing', classification: 'ASSET', sub_classification: 'CASH_EQUIVALENTS', is_payment_enabled: true },
    { id: 'acc_cogs', account_code: '5110', name_en: 'Cost of Goods Sold', classification: 'EXPENSE', sub_classification: 'COST_OF_SALES', is_payment_enabled: false, is_posting: true },
    { id: 'acc_other_exp', account_code: '5360', name_en: 'Other Expenses', classification: 'EXPENSE', sub_classification: 'EXPENSE', is_payment_enabled: false, is_posting: true },
    { id: 'acc_baddebt', account_code: '5213', name_en: 'Bad Debt', classification: 'EXPENSE', sub_classification: 'EXPENSE', is_payment_enabled: false, is_posting: true },
  ];
  taxRates = [
    { id: 'tax_vat5', name: 'VAT on Sales', rate: 5, tax_type: 'SALES' },
    { id: 'tax_exempt', name: 'Exempt', rate: 0, tax_type: 'SALES' },
    { id: 'tax_zero', name: 'Zero-Rated Sales', rate: 0, tax_type: 'SALES' },
    { id: 'tax_in5', name: 'VAT on Purchases', rate: 5, tax_type: 'PURCHASES' },
  ];
  costCenters = [
    { id: 'cc_dubai', name_en: 'Dubai Clinic', is_active: true },
    { id: 'cc_sharjah', name_en: 'Sharjah Clinic', is_active: true },
  ];
  branches = [{ id: 'br_main', name: { en: 'Main branch' }, is_active: true }];
  private server?: Server;
  port = 0;

  constructor(opts: MockWafeqOptions = {}) {
    this.apiKey = opts.apiKey ?? 'wafeq-test-key-123456';
    this.hasTrn = opts.hasTrn ?? true;
  }

  get url() {
    return `http://127.0.0.1:${this.port}/v1`;
  }

  reset() {
    this.invoices = [];
    this.creditNotes = [];
    this.payments = [];
    this.expenses = [];
    this.bills = [];
    this.debitNotes = [];
    this.reservedExternalIds.clear();
    this.contacts = [];
    this.calls = [];
    this.failures = [];
    this.idem.clear();
  }

  writes() {
    return this.calls.filter((c) => c.method !== 'GET' && !c.replay);
  }

  private tax(rateId: string | null | undefined) {
    if (!rateId) return 0;
    const t = this.taxRates.find((x) => x.id === rateId);
    if (!t) throw { status: 400, body: { tax_rate: ['Invalid tax rate'] } };
    if (!this.hasTrn && t.rate > 0) throw { status: 400, body: { code: 'vat_trn_required', detail: 'VAT TRN required' } };
    return t.rate;
  }

  /** Tax-inclusive or exclusive totals, rounding each line half up to 2 dp. */
  private compute(doc: Doc) {
    let amount = 0;
    let tax = 0;
    doc.line_items = (doc.line_items ?? []).map((l: Doc, i: number) => {
      const rate = this.tax(l.tax_rate);
      const gross = Math.round(Number(l.quantity) * Number(l.unit_amount) * 100) / 100;
      let lineTax: number;
      let lineAmount: number;
      if (doc.tax_amount_type === 'TAX_INCLUSIVE') {
        lineTax = Math.round((gross - gross / (1 + rate / 100)) * 100 + 1e-9) / 100;
        lineAmount = gross;
      } else {
        lineTax = Math.round(gross * rate + 1e-9) / 100;
        lineAmount = gross + lineTax;
      }
      amount += lineAmount;
      tax += lineTax;
      return { id: l.id ?? `li_${randomUUID().slice(0, 8)}`, order: i, ...l, tax_amount: lineTax, line_amount: gross };
    });
    doc.amount = Math.round(amount * 100) / 100;
    doc.tax_amount = Math.round(tax * 100) / 100;
  }

  private invoiceBalance(inv: Doc) {
    const paid = this.payments.flatMap((p) => p.invoice_payments ?? []).filter((x: Doc) => x.invoice === inv.id).reduce((s: number, x: Doc) => s + Number(x.amount), 0);
    const credited = (inv.credit_notes ?? []).reduce((s: number, x: Doc) => s + Number(x.amount), 0);
    return Math.round((inv.amount - paid - credited) * 100) / 100;
  }

  private creditBalance(cn: Doc) {
    const applied = this.invoices.flatMap((i) => i.credit_notes ?? []).filter((x: Doc) => x.credit_note === cn.id).reduce((s: number, x: Doc) => s + Number(x.amount), 0);
    const refunded = this.payments.flatMap((p) => p.credit_note_payments ?? []).filter((x: Doc) => x.credit_note === cn.id).reduce((s: number, x: Doc) => s + Number(x.amount), 0);
    return Math.round((cn.amount - applied - refunded) * 100) / 100;
  }

  private billBalance(b: Doc) {
    const paid = this.payments.flatMap((p) => p.bill_payments ?? []).filter((x: Doc) => x.bill === b.id).reduce((s: number, x: Doc) => s + Number(x.amount), 0);
    return Math.round((b.amount - paid) * 100) / 100;
  }

  private debitBalance(d: Doc) {
    const refunded = this.payments.flatMap((p) => p.debit_note_payments ?? []).filter((x: Doc) => x.debit_note === d.id).reduce((s: number, x: Doc) => s + Number(x.amount), 0);
    return Math.round((d.amount - refunded) * 100) / 100;
  }

  /** external_id must be unique per organisation, including documents deleted earlier. */
  private takenExternalId(id: string | undefined) {
    if (!id) return false;
    return this.reservedExternalIds.has(id) || [...this.invoices, ...this.creditNotes, ...this.payments, ...this.expenses, ...this.bills, ...this.debitNotes].some((d) => d.external_id === id);
  }

  view(kind: Kind, d: Doc) {
    if (kind === 'invoice') return { ...d, balance: this.invoiceBalance(d) };
    if (kind === 'credit') return { ...d, balance: this.creditBalance(d) };
    if (kind === 'bill') return { ...d, balance: this.billBalance(d) };
    if (kind === 'debit') return { ...d, balance: this.debitBalance(d) };
    // Like the live API, an expense comes back without its tax amount (kept here for assertions).
    if (kind === 'expense') return { ...d, tax_amount: undefined };
    return d;
  }

  private list(req: express.Request, rows: Doc[], kind: Kind) {
    let r = rows;
    const q = req.query as Record<string, string>;
    if (q.external_id) r = r.filter((x) => x.external_id === q.external_id);
    if (q.invoice_date) r = r.filter((x) => x.invoice_date === q.invoice_date);
    if (q.credit_note_date) r = r.filter((x) => x.credit_note_date === q.credit_note_date);
    if (q.bill_date) r = r.filter((x) => x.bill_date === q.bill_date);
    if (q.debit_note_date) r = r.filter((x) => x.debit_note_date === q.debit_note_date);
    if (q.date) r = r.filter((x) => x.date === q.date);
    if (q.status) r = r.filter((x) => x.status === q.status);
    if (q.modified_ts_after) r = r.filter((x) => x.modified_ts > q.modified_ts_after);
    const size = Math.min(Number(q.page_size ?? 50), 100);
    const page = Number(q.page ?? 1);
    const slice = r.slice((page - 1) * size, page * size);
    const base = `${this.url}${req.path}`;
    const qs = (p: number) => {
      const u = new URLSearchParams({ ...q, page: String(p), page_size: String(size) });
      return `${base}?${u.toString()}`;
    };
    return { count: r.length, next: page * size < r.length ? qs(page + 1) : null, previous: page > 1 ? qs(page - 1) : null, results: slice.map((x) => this.view(kind, x)) };
  }

  async start(port = 0): Promise<this> {
    const app = this.buildApp();
    await new Promise<void>((resolve) => {
      this.server = app.listen(port, '127.0.0.1', () => {
        this.port = (this.server!.address() as { port: number }).port;
        resolve();
      });
    });
    return this;
  }

  buildApp() {
    const app = express();
    app.use(express.json());
    const now = () => new Date().toISOString();

    app.use((req, res, next) => {
      this.calls.push({ method: req.method, path: req.path, body: req.body });
      if (req.headers.authorization !== `Api-Key ${this.apiKey}`) return res.status(401).json({ detail: 'Invalid API key' });
      const f = this.failures.find((x) => req.path.startsWith(x.prefix) && x.remaining > 0 && (!x.method || x.method === req.method));
      if (f) {
        f.remaining--;
        if (f.retryAfter) res.set('Retry-After', String(f.retryAfter));
        return res.status(f.status).json({ detail: 'forced failure' });
      }
      if (req.method !== 'GET') {
        const key = req.headers['x-wafeq-idempotency-key'] as string | undefined;
        if (key) {
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(key)) return res.status(400).json({ detail: 'Invalid idempotency key' });
          const k = `${req.method}:${req.path}:${key}`;
          const hit = this.idem.get(k);
          if (hit && Date.now() - hit.at < 3600_000) {
            this.calls[this.calls.length - 1].replay = true;
            res.set('X-Wafeq-Idempotent-Replayed', 'true');
            return res.status(hit.status).json(hit.body);
          }
          const json = res.json.bind(res);
          res.json = (body: any) => {
            if (res.statusCode < 500) this.idem.set(k, { status: res.statusCode, body, at: Date.now() });
            return json(body);
          };
        }
      }
      next();
    });

    const wrap = (fn: (req: express.Request, res: express.Response) => any) => (req: express.Request, res: express.Response) => {
      try {
        fn(req, res);
      } catch (e: any) {
        if (e?.status) return res.status(e.status).json(e.body);
        res.status(500).json({ detail: String(e) });
      }
    };

    app.get('/v1/organization/', (_req, res) =>
      res.json({ id: this.orgId, name: { en: 'Mock Clinic Group LLC' }, financial_settings: { country: 'AE', base_currency: 'AED', tax_registration_number: this.hasTrn ? '100123456700003' : '' } }),
    );
    app.get('/v1/organizations/', (_req, res) => res.json({ count: 1, next: null, previous: null, results: [{ id: this.orgId, name: { en: 'Mock Clinic Group LLC' } }] }));
    app.get('/v1/accounts/', (req, res) => {
      let r = this.accounts;
      if (req.query.classification) r = r.filter((a) => a.classification === req.query.classification);
      if (req.query.is_payment_enabled) r = r.filter((a) => a.is_payment_enabled === (req.query.is_payment_enabled === 'true'));
      res.json({ count: r.length, next: null, previous: null, results: r });
    });
    app.get('/v1/tax-rates/', (_req, res) => res.json({ count: this.taxRates.length, next: null, previous: null, results: this.taxRates }));
    app.get('/v1/cost-centers/', (_req, res) => res.json({ count: this.costCenters.length, next: null, previous: null, results: this.costCenters }));
    app.get('/v1/branches/', (_req, res) => res.json({ count: this.branches.length, next: null, previous: null, results: this.branches }));

    // contacts
    app.get('/v1/contacts/', (req, res) => res.json(this.list(req, this.contacts, 'contact')));
    app.post('/v1/contacts/', wrap((req, res) => {
      if (!req.body.name) return res.status(400).json({ name: ['This field is required.'] });
      if (req.body.party_type && !['business', 'individual', 'government'].includes(req.body.party_type)) return res.status(400).json({ party_type: ['Not a valid choice.'] });
      const c = { id: `cnt_${randomUUID().slice(0, 12)}`, ...req.body, created_ts: now(), modified_ts: now() };
      this.contacts.push(c);
      res.status(201).json(c);
    }));

    // invoices
    app.get('/v1/invoices/', (req, res) => res.json(this.list(req, this.invoices, 'invoice')));
    app.get('/v1/invoices/:id/', (req, res) => {
      const inv = this.invoices.find((i) => i.id === req.params.id);
      return inv ? res.json(this.view('invoice', inv)) : res.status(404).json({ detail: 'Not found.' });
    });
    app.post('/v1/invoices/', wrap((req, res) => {
      const b = req.body;
      for (const f of ['contact', 'currency', 'invoice_date', 'invoice_due_date', 'invoice_number', 'line_items']) if (!b[f]) return res.status(400).json({ [f]: ['This field is required.'] });
      if (!this.contacts.some((c) => c.id === b.contact)) return res.status(400).json({ contact: ['Invalid contact'] });
      if (b.place_of_supply && !PLACES.includes(b.place_of_supply)) return res.status(400).json({ place_of_supply: ['Not a valid choice.'] });
      if ((b.line_items ?? []).some((l: Doc) => this.tax(l.tax_rate) > 0) && !b.place_of_supply) return res.status(400).json({ place_of_supply: ['Required for UAE VAT invoices.'] });
      const inv: Doc = { id: `inv_${randomUUID().slice(0, 12)}`, status: 'DRAFT', credit_notes: [], ...b, created_ts: now(), modified_ts: now() };
      this.compute(inv);
      this.invoices.push(inv);
      res.status(201).json(this.view('invoice', inv));
    }));
    app.patch('/v1/invoices/:id/', wrap((req, res) => {
      const inv = this.invoices.find((i) => i.id === req.params.id);
      if (!inv) return res.status(404).json({ detail: 'Not found.' });
      const b = req.body;
      if (inv.status !== 'DRAFT' && b.line_items) return res.status(400).json({ code: 'invoice_finalized', detail: 'Finalized invoices cannot be edited' });
      if (b.credit_notes) {
        for (const c of b.credit_notes) {
          const cn = this.creditNotes.find((x) => x.id === c.credit_note);
          if (!cn) return res.status(400).json({ credit_notes: ['Invalid credit note'] });
        }
        const before = inv.credit_notes;
        inv.credit_notes = b.credit_notes.map((c: Doc) => ({ id: `cna_${randomUUID().slice(0, 8)}`, journal: null, ...c }));
        if (this.invoiceBalance(inv) < -0.001) {
          inv.credit_notes = before;
          return res.status(400).json({ credit_notes: ['Applied amount exceeds invoice balance'] });
        }
      }
      Object.assign(inv, { ...b, credit_notes: inv.credit_notes, modified_ts: now() });
      if (b.line_items) this.compute(inv);
      res.json(this.view('invoice', inv));
    }));
    app.delete('/v1/invoices/:id/', (req, res) => {
      const inv = this.invoices.find((i) => i.id === req.params.id);
      if (!inv) return res.status(404).json({ detail: 'Not found.' });
      if (inv.status !== 'DRAFT') return res.status(400).json({ code: 'invoice_finalized', detail: 'Only draft invoices can be deleted' });
      this.invoices = this.invoices.filter((i) => i.id !== inv.id);
      res.status(204).send();
    });

    // credit notes
    app.get('/v1/credit-notes/', (req, res) => res.json(this.list(req, this.creditNotes, 'credit')));
    app.get('/v1/credit-notes/:id/', (req, res) => {
      const cn = this.creditNotes.find((i) => i.id === req.params.id);
      return cn ? res.json(this.view('credit', cn)) : res.status(404).json({ detail: 'Not found.' });
    });
    app.post('/v1/credit-notes/', wrap((req, res) => {
      const b = req.body;
      for (const f of ['contact', 'currency', 'credit_note_date', 'credit_note_number', 'line_items']) if (!b[f]) return res.status(400).json({ [f]: ['This field is required.'] });
      if ((b.line_items ?? []).some((l: Doc) => this.tax(l.tax_rate) > 0) && !b.place_of_supply) return res.status(400).json({ place_of_supply: ['Required for UAE VAT credit notes.'] });
      const cn: Doc = { id: `cn_${randomUUID().slice(0, 12)}`, status: 'DRAFT', ...b, created_ts: now(), modified_ts: now() };
      this.compute(cn);
      this.creditNotes.push(cn);
      res.status(201).json(this.view('credit', cn));
    }));

    // payments
    app.get('/v1/payments/', (req, res) => res.json(this.list(req, this.payments, 'payment')));
    app.post('/v1/payments/', wrap((req, res) => {
      const b = req.body;
      for (const f of ['amount', 'currency', 'date', 'paid_through_account']) if (b[f] === undefined) return res.status(400).json({ [f]: ['This field is required.'] });
      if (!this.accounts.some((a) => a.id === b.paid_through_account && a.is_payment_enabled)) return res.status(400).json({ paid_through_account: ['Not a payment account'] });
      for (const ip of b.invoice_payments ?? []) {
        const inv = this.invoices.find((i) => i.id === ip.invoice);
        if (!inv) return res.status(400).json({ invoice_payments: ['Invalid invoice'] });
        if (inv.status === 'DRAFT') return res.status(400).json({ invoice_payments: ['Cannot pay a draft invoice'] });
        if (Number(ip.amount) > this.invoiceBalance(inv) + 0.001) return res.status(400).json({ invoice_payments: ['Amount exceeds the invoice balance'] });
      }
      for (const cp of b.credit_note_payments ?? []) {
        const cn = this.creditNotes.find((i) => i.id === cp.credit_note);
        if (!cn) return res.status(400).json({ credit_note_payments: ['Invalid credit note'] });
        if (Number(cp.amount) > this.creditBalance(cn) + 0.001) return res.status(400).json({ credit_note_payments: ['Amount exceeds the credit note balance'] });
      }
      for (const bp of b.bill_payments ?? []) {
        const bill = this.bills.find((x) => x.id === bp.bill);
        if (!bill) return res.status(400).json({ bill_payments: ['Invalid bill'] });
        if (bill.status === 'DRAFT') return res.status(400).json({ bill_payments: ['Cannot pay a draft bill'] });
        if (Number(bp.amount) > this.billBalance(bill) + 0.001) return res.status(400).json({ bill_payments: ['Amount exceeds the bill balance'] });
      }
      for (const dp of b.debit_note_payments ?? []) {
        const dn = this.debitNotes.find((x) => x.id === dp.debit_note);
        if (!dn) return res.status(400).json({ debit_note_payments: ['Invalid debit note'] });
        if (Number(dp.amount) > this.debitBalance(dn) + 0.001) return res.status(400).json({ debit_note_payments: ['Amount exceeds the debit note balance'] });
      }
      if (this.takenExternalId(b.external_id)) return res.status(400).json({ type: 'validation_error', errors: [{ code: 'unique', detail: 'The fields organization, external_id must make a unique set.' }] });
      const p = { id: `pay_${randomUUID().slice(0, 12)}`, payment_type: 'RECEIVED', ...b, created_ts: now(), modified_ts: now() };
      this.payments.push(p);
      res.status(201).json(p);
    }));
    app.delete('/v1/payments/:id/', (req, res) => {
      const before = this.payments.length;
      const gone = this.payments.find((p) => p.id === req.params.id);
      if (gone?.external_id) this.reservedExternalIds.add(gone.external_id);
      this.payments = this.payments.filter((p) => p.id !== req.params.id);
      return before === this.payments.length ? res.status(404).json({ detail: 'Not found.' }) : res.status(204).send();
    });

    // purchase side: expenses (one account and amount), supplier bills, debit notes
    app.get('/v1/expenses/', (req, res) => res.json(this.list(req, this.expenses, 'expense')));
    app.post('/v1/expenses/', wrap((req, res) => {
      const b = req.body;
      for (const f of ['account', 'amount', 'currency', 'date', 'description', 'paid_through_account']) if (b[f] === undefined) return res.status(400).json({ [f]: ['This field is required.'] });
      if (this.takenExternalId(b.external_id)) return res.status(400).json({ type: 'validation_error', errors: [{ code: 'unique', detail: 'external_id must be unique' }] });
      const rate = this.tax(b.tax_rate);
      const amount = Number(b.amount);
      const tax = b.tax_amount_type === 'TAX_EXCLUSIVE' ? Math.round(amount * rate) / 100 : Math.round((amount - amount / (1 + rate / 100)) * 100 + 1e-9) / 100;
      const e: Doc = { id: `exp_${randomUUID().slice(0, 12)}`, status: 'POSTED', ...b, amount: b.tax_amount_type === 'TAX_EXCLUSIVE' ? amount + tax : amount, tax_amount: tax, created_ts: now(), modified_ts: now() };
      this.expenses.push(e);
      res.status(201).json(this.view('expense', e));
    }));
    app.delete('/v1/expenses/:id/', (req, res) => {
      const gone = this.expenses.find((x) => x.id === req.params.id);
      if (!gone) return res.status(404).json({ detail: 'Not found.' });
      if (gone.external_id) this.reservedExternalIds.add(gone.external_id);
      this.expenses = this.expenses.filter((x) => x.id !== req.params.id);
      return res.status(204).send();
    });
    app.get('/v1/bills/', (req, res) => res.json(this.list(req, this.bills, 'bill')));
    app.get('/v1/bills/:id/', (req, res) => {
      const b = this.bills.find((x) => x.id === req.params.id);
      return b ? res.json(this.view('bill', b)) : res.status(404).json({ detail: 'Not found.' });
    });
    app.post('/v1/bills/', wrap((req, res) => {
      const b = req.body;
      for (const f of ['contact', 'currency', 'bill_date', 'bill_due_date', 'bill_number', 'line_items']) if (!b[f]) return res.status(400).json({ [f]: ['This field is required.'] });
      if (this.takenExternalId(b.external_id)) return res.status(400).json({ type: 'validation_error', errors: [{ code: 'unique', detail: 'external_id must be unique' }] });
      const bill: Doc = { id: `bi_${randomUUID().slice(0, 12)}`, status: 'DRAFT', ...b, created_ts: now(), modified_ts: now() };
      this.compute(bill);
      this.bills.push(bill);
      res.status(201).json(this.view('bill', bill));
    }));
    app.get('/v1/debit-notes/', (req, res) => res.json(this.list(req, this.debitNotes, 'debit')));
    app.post('/v1/debit-notes/', wrap((req, res) => {
      const b = req.body;
      for (const f of ['contact', 'currency', 'debit_note_date', 'debit_note_number', 'line_items']) if (!b[f]) return res.status(400).json({ [f]: ['This field is required.'] });
      if (this.takenExternalId(b.external_id)) return res.status(400).json({ type: 'validation_error', errors: [{ code: 'unique', detail: 'external_id must be unique' }] });
      const dn: Doc = { id: `dn_${randomUUID().slice(0, 12)}`, status: 'DRAFT', ...b, created_ts: now(), modified_ts: now() };
      this.compute(dn);
      this.debitNotes.push(dn);
      res.status(201).json(this.view('debit', dn));
    }));

    return app;
  }

  async stop() {
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }
}

/** One listening port, several Wafeq organisations: requests are routed by API key. */
export class MockWafeqHub {
  orgs: MockWafeq[] = [];
  private apps = new Map<string, express.Express>();
  private server?: Server;
  port = 0;

  get url() {
    return `http://127.0.0.1:${this.port}/v1`;
  }

  add(org: MockWafeq) {
    this.orgs.push(org);
    this.apps.set(`Api-Key ${org.apiKey}`, org.buildApp());
    org.port = this.port;
    return org;
  }

  async start(port = 0) {
    const hub = express();
    hub.use((req, res, next) => {
      const app = this.apps.get(String(req.headers.authorization ?? ''));
      if (!app) {
        this.orgs[0]?.calls.push({ method: req.method, path: req.path });
        return res.status(401).json({ detail: 'Invalid API key' });
      }
      return app(req, res, next);
    });
    await new Promise<void>((resolve) => {
      this.server = hub.listen(port, '127.0.0.1', () => {
        this.port = (this.server!.address() as { port: number }).port;
        for (const o of this.orgs) o.port = this.port;
        resolve();
      });
    });
    return this;
  }

  async stop() {
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }
}
