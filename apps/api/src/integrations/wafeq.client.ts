import { Logger } from '@nestjs/common';
import { SyncError } from '../common/errors';
import { env } from '../common/env';
import { RateLimiterService } from '../common/rate-limiter.service';
import { httpCall } from './http';

/** Payload shapes follow the published OpenAPI definitions at developer.wafeq.com/reference. */
export interface WafeqLineItem {
  description: string;
  quantity: number;
  unit_amount: number;
  account?: string;
  tax_rate?: string | null;
  cost_center?: string | null;
  discount?: number | null;
}

export interface WafeqInvoiceInput {
  contact: string;
  currency: string;
  invoice_date: string;
  invoice_due_date: string;
  invoice_number: string;
  reference?: string;
  external_id: string;
  tax_amount_type: 'TAX_INCLUSIVE' | 'TAX_EXCLUSIVE';
  status?: 'DRAFT' | 'SENT' | 'FINALIZED';
  branch?: string | null;
  place_of_supply?: string;
  notes?: string;
  line_items: WafeqLineItem[];
  credit_notes?: { credit_note: string; amount: number; date?: string }[];
}

export interface WafeqInvoice extends WafeqInvoiceInput {
  id: string;
  amount: number;
  tax_amount: number;
  balance: number;
  status: 'DRAFT' | 'SENT' | 'FINALIZED';
  credit_notes: { id?: string; credit_note: string; amount: number; date?: string }[];
  modified_ts?: string;
}

export interface WafeqCreditNoteInput {
  contact: string;
  currency: string;
  credit_note_date: string;
  credit_note_number: string;
  reference?: string;
  external_id: string;
  tax_amount_type: 'TAX_INCLUSIVE' | 'TAX_EXCLUSIVE';
  status?: 'DRAFT' | 'SENT' | 'FINALIZED';
  branch?: string | null;
  place_of_supply?: string;
  notes?: string;
  line_items: WafeqLineItem[];
}

export interface WafeqCreditNote extends WafeqCreditNoteInput {
  id: string;
  amount: number;
  tax_amount: number;
  balance: number;
  status: 'DRAFT' | 'SENT' | 'FINALIZED';
}

export interface WafeqPaymentInput {
  amount: number;
  currency: string;
  date: string;
  paid_through_account: string;
  contact?: string;
  reference?: string;
  external_id: string;
  invoice_payments?: { invoice: string; amount: number; amount_to_pcy: number }[];
  bill_payments?: { bill: string; amount: number; amount_to_pcy: number }[];
  credit_note_payments?: { credit_note: string; amount: number; amount_to_pcy: number }[];
  /** Money received from a supplier against a debit note (refund of a return). */
  debit_note_payments?: { debit_note: string; amount: number; amount_to_pcy: number }[];
  /**
   * Customer advance (payments_create): one object; Wafeq auto-generates a matching credit note whose
   * id is returned "for later applications or refunds". A payment reconciles against one list only:
   * amount must equal the lines of the list that is set.
   */
  credit_notes?: { amount: number; currency?: string }[];
  cost_center?: string | null;
}

export interface WafeqPayment extends Omit<WafeqPaymentInput, 'credit_notes'> {
  id: string;
  credit_notes?: { id: string; credit_note_number?: string; amount: number }[];
}

export interface WafeqContactInput {
  name: string;
  email?: string;
  phone?: string;
  code?: string;
  external_id: string;
  tax_registration_number?: string;
  is_customer?: boolean;
  is_supplier?: boolean;
  /** PartyTypeEnum: business | individual | government */
  party_type?: 'business' | 'individual' | 'government';
  country?: string;
}

export interface WafeqContact extends WafeqContactInput {
  id: string;
}

interface Page<T> {
  count: number;
  next: string | null;
  previous: string | null;
  results: T[];
}

type Bucket = 'contacts' | 'invoices' | 'credit-notes' | 'payments' | 'settings' | 'expenses' | 'bills' | 'debit-notes' | 'manual-journals';

/** POST /expenses/ (wafeq.readme.io expenses_create): one account and amount, no line items. */
export interface WafeqExpenseInput {
  account: string;
  amount: number;
  currency: string;
  date: string;
  description: string;
  paid_through_account: string;
  tax_amount_type?: 'TAX_INCLUSIVE' | 'TAX_EXCLUSIVE';
  tax_rate?: string | null;
  contact?: string;
  cost_center?: string | null;
  branch?: string | null;
  reference?: string;
  external_id: string;
}
export interface WafeqExpense extends WafeqExpenseInput {
  id: string;
  status?: string;
  tax_amount?: number;
}

/** POST /bills/ (bills_create): supplier bill. Status DRAFT | AUTHORIZED | PAID. */
export interface WafeqBillInput {
  contact: string;
  currency: string;
  bill_date: string;
  bill_due_date: string;
  bill_number: string;
  reference?: string;
  order_number?: string;
  external_id: string;
  tax_amount_type: 'TAX_INCLUSIVE' | 'TAX_EXCLUSIVE';
  status?: 'DRAFT' | 'AUTHORIZED';
  branch?: string | null;
  notes?: string;
  line_items: WafeqLineItem[];
}
export interface WafeqBill extends WafeqBillInput {
  id: string;
  amount: number;
  tax_amount: number;
  balance: number;
  status: 'DRAFT' | 'AUTHORIZED';
}

/** POST /debit-notes/ (debit_notes_create): supplier-side credit. Status DRAFT | POSTED. */
export interface WafeqDebitNoteInput {
  contact: string;
  currency: string;
  debit_note_date: string;
  debit_note_number: string;
  reference?: string;
  external_id: string;
  tax_amount_type: 'TAX_INCLUSIVE' | 'TAX_EXCLUSIVE';
  status?: 'DRAFT' | 'POSTED';
  branch?: string;
  notes?: string;
  line_items: WafeqLineItem[];
}
export interface WafeqDebitNote extends WafeqDebitNoteInput {
  id: string;
  amount: number;
  tax_amount: number;
}

/**
 * POST /manual-journals/ (manual_journals_create). Line amounts are signed (see JOURNAL_DEBIT_SIGN
 * in sync/inventory.ts); amount_to_bcy equals amount for base-currency lines.
 */
export interface WafeqManualJournalLine {
  account: string;
  amount: number;
  amount_to_bcy: number;
  currency: string;
  description: string;
  cost_center?: string;
  branch?: string;
}
export interface WafeqManualJournalInput {
  date: string;
  reference?: string;
  notes?: string;
  external_id: string;
  line_items: WafeqManualJournalLine[];
}
export interface WafeqManualJournal extends WafeqManualJournalInput {
  id: string;
}

/**
 * Wafeq client. Auth: "Authorization: Api-Key <key>". Rate limit: 60/min per organisation
 * and document type (settings share one bucket). Every write carries X-Wafeq-Idempotency-Key.
 */
export class WafeqClient {
  constructor(
    private readonly tenantId: string,
    private readonly apiKey: string,
    private readonly limiter: RateLimiterService,
    private readonly organizationId?: string | null,
    private readonly baseUrl = env().WAFEQ_BASE_URL,
  ) {}

  calls = 0;

  private async req<T>(
    bucket: Bucket,
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    opts: { body?: unknown; idempotencyKey?: string; query?: Record<string, string | number | boolean | undefined>; allow404?: boolean } = {},
  ): Promise<{ status: number; data: T }> {
    const slot = await this.limiter.acquire(`${this.tenantId}:wafeq:${bucket}`, [
      { name: 'min', limit: env().WAFEQ_PER_MINUTE, windowMs: 60_000 },
    ]);
    if (!slot.ok) throw new SyncError('RATE_LIMITED', 'WAFEQ_BUDGET', `Wafeq ${bucket} budget used up for now`, undefined, slot.waitMs);
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== '') qs.set(k, String(v));
    const url = path.startsWith('http') ? path : `${this.baseUrl}${path}${qs.size ? '?' + qs.toString() : ''}`;
    const headers: Record<string, string> = { Authorization: `Api-Key ${this.apiKey}` };
    if (this.organizationId) headers['X-Wafeq-Organization'] = this.organizationId;
    if (opts.idempotencyKey) headers['X-Wafeq-Idempotency-Key'] = opts.idempotencyKey;
    this.calls++;
    const r = await httpCall<T>({ vendor: 'Wafeq', method, url, headers, body: opts.body, allow404: opts.allow404 });
    return { status: r.status, data: r.data };
  }

  private async listAll<T>(bucket: Bucket, path: string, query: Record<string, string | number | boolean | undefined> = {}, maxPages = 50): Promise<T[]> {
    const out: T[] = [];
    let page = await this.req<Page<T>>(bucket, 'GET', path, { query: { page_size: 100, ...query } });
    out.push(...(page.data?.results ?? []));
    let n = 1;
    const origin = new URL(this.baseUrl).origin;
    while (page.data?.next && n < maxPages) {
      // The next link is followed with the tenant's API key attached: refuse any other host.
      if (new URL(page.data.next, this.baseUrl).origin !== origin) throw new SyncError('DEPENDENCY', 'BAD_PAGE_LINK', 'Wafeq returned a pagination link to another host; refused');
      page = await this.req<Page<T>>(bucket, 'GET', page.data.next);
      out.push(...(page.data?.results ?? []));
      n++;
    }
    if (page.data?.next) new Logger('Wafeq').warn({ msg: `${path}: stopped after ${maxPages} pages (${out.length} rows); totals built from this list are incomplete` });
    return out;
  }

  // ---- organisation & settings (lookups for the mapping screens) ----
  getOrganization() {
    return this.req<Record<string, any>>('settings', 'GET', '/organization/').then((r) => r.data);
  }
  listOrganizations() {
    return this.req<Page<{ id: string; name: { en?: string; ar?: string } | string }>>('settings', 'GET', '/organizations/').then((r) => r.data.results);
  }
  listAccounts(query: Record<string, string | boolean> = {}) {
    return this.listAll<{ id: string; account_code: string; name_en: string; classification: string; sub_classification: string; account_type?: string; is_posting?: boolean; is_payment_enabled: boolean }>('settings', '/accounts/', query);
  }
  listTaxRates(taxType: 'SALES' | 'PURCHASES' | 'REVERSE_CHARGE' = 'SALES') {
    return this.listAll<{ id: string; name: string; rate: number; tax_type: string }>('settings', '/tax-rates/', { tax_type: taxType });
  }
  listCostCenters() {
    return this.listAll<{ id: string; name_en: string; is_active: boolean }>('settings', '/cost-centers/');
  }
  listBranches() {
    return this.listAll<{ id: string; name: { en?: string } | string; is_active?: boolean }>('settings', '/branches/');
  }

  // ---- contacts ----
  async findContact(externalId: string) {
    const r = await this.req<Page<WafeqContact>>('contacts', 'GET', '/contacts/', { query: { external_id: externalId } });
    return r.data.results.find((c) => c.external_id === externalId) ?? null;
  }
  createContact(body: WafeqContactInput, idempotencyKey: string) {
    return this.req<WafeqContact>('contacts', 'POST', '/contacts/', { body, idempotencyKey }).then((r) => r.data);
  }

  // ---- invoices ----
  async findInvoice(externalId: string) {
    const r = await this.req<Page<WafeqInvoice>>('invoices', 'GET', '/invoices/', { query: { external_id: externalId } });
    return r.data.results.find((c) => c.external_id === externalId) ?? null;
  }
  getInvoice(id: string) {
    return this.req<WafeqInvoice | null>('invoices', 'GET', `/invoices/${id}/`, { allow404: true }).then((r) => r.data);
  }
  createInvoice(body: WafeqInvoiceInput, idempotencyKey: string) {
    return this.req<WafeqInvoice>('invoices', 'POST', '/invoices/', { body, idempotencyKey }).then((r) => r.data);
  }
  patchInvoice(id: string, body: Partial<WafeqInvoiceInput>, idempotencyKey: string) {
    return this.req<WafeqInvoice>('invoices', 'PATCH', `/invoices/${id}/`, { body, idempotencyKey }).then((r) => r.data);
  }
  async deleteInvoice(id: string, idempotencyKey: string) {
    await this.req<null>('invoices', 'DELETE', `/invoices/${id}/`, { idempotencyKey, allow404: true });
  }
  listInvoices(query: Record<string, string | number | undefined>) {
    return this.listAll<WafeqInvoice>('invoices', '/invoices/', query);
  }

  // ---- credit notes ----
  async findCreditNote(externalId: string) {
    const r = await this.req<Page<WafeqCreditNote>>('credit-notes', 'GET', '/credit-notes/', { query: { external_id: externalId } });
    return r.data.results.find((c) => c.external_id === externalId) ?? null;
  }
  getCreditNote(id: string) {
    return this.req<WafeqCreditNote | null>('credit-notes', 'GET', `/credit-notes/${id}/`, { allow404: true }).then((r) => r.data);
  }
  createCreditNote(body: WafeqCreditNoteInput, idempotencyKey: string) {
    return this.req<WafeqCreditNote>('credit-notes', 'POST', '/credit-notes/', { body, idempotencyKey }).then((r) => r.data);
  }
  listCreditNotes(query: Record<string, string | number | undefined>) {
    return this.listAll<WafeqCreditNote>('credit-notes', '/credit-notes/', query);
  }

  // ---- purchase side: expenses, supplier bills, debit notes ----
  async findExpense(externalId: string) {
    const r = await this.req<Page<WafeqExpense>>('expenses', 'GET', '/expenses/', { query: { external_id: externalId } });
    return r.data.results.find((c) => c.external_id === externalId) ?? null;
  }
  createExpense(body: WafeqExpenseInput, idempotencyKey: string) {
    return this.req<WafeqExpense>('expenses', 'POST', '/expenses/', { body, idempotencyKey }).then((r) => r.data);
  }
  async deleteExpense(id: string, idempotencyKey: string) {
    await this.req<null>('expenses', 'DELETE', `/expenses/${id}/`, { idempotencyKey, allow404: true });
  }
  listExpenses(query: Record<string, string | number | undefined>) {
    return this.listAll<WafeqExpense>('expenses', '/expenses/', query);
  }
  async findBill(externalId: string) {
    const r = await this.req<Page<WafeqBill>>('bills', 'GET', '/bills/', { query: { external_id: externalId } });
    return r.data.results.find((c) => c.external_id === externalId) ?? null;
  }
  getBill(id: string) {
    return this.req<WafeqBill | null>('bills', 'GET', `/bills/${id}/`, { allow404: true }).then((r) => r.data);
  }
  createBill(body: WafeqBillInput, idempotencyKey: string) {
    return this.req<WafeqBill>('bills', 'POST', '/bills/', { body, idempotencyKey }).then((r) => r.data);
  }
  async deleteBill(id: string, idempotencyKey: string) {
    await this.req<null>('bills', 'DELETE', `/bills/${id}/`, { idempotencyKey, allow404: true });
  }
  listBills(query: Record<string, string | number | undefined>) {
    return this.listAll<WafeqBill>('bills', '/bills/', query);
  }
  async findDebitNote(externalId: string) {
    const r = await this.req<Page<WafeqDebitNote>>('debit-notes', 'GET', '/debit-notes/', { query: { external_id: externalId } });
    return r.data.results.find((c) => c.external_id === externalId) ?? null;
  }
  createDebitNote(body: WafeqDebitNoteInput, idempotencyKey: string) {
    return this.req<WafeqDebitNote>('debit-notes', 'POST', '/debit-notes/', { body, idempotencyKey }).then((r) => r.data);
  }
  async deleteDebitNote(id: string, idempotencyKey: string) {
    await this.req<null>('debit-notes', 'DELETE', `/debit-notes/${id}/`, { idempotencyKey, allow404: true });
  }

  // ---- manual journals (inventory valuation) ----
  async findManualJournal(externalId: string) {
    const r = await this.req<Page<WafeqManualJournal>>('manual-journals', 'GET', '/manual-journals/', { query: { external_id: externalId } });
    return r.data.results.find((j) => j.external_id === externalId) ?? null;
  }
  createManualJournal(body: WafeqManualJournalInput, idempotencyKey: string) {
    return this.req<WafeqManualJournal>('manual-journals', 'POST', '/manual-journals/', { body, idempotencyKey }).then((r) => r.data);
  }

  listDebitNotes(query: Record<string, string | number | undefined>) {
    return this.listAll<WafeqDebitNote>('debit-notes', '/debit-notes/', query);
  }

  // ---- payments ----
  async findPayment(externalId: string) {
    const r = await this.req<Page<WafeqPayment>>('payments', 'GET', '/payments/', { query: { external_id: externalId } });
    return r.data.results.find((c) => c.external_id === externalId) ?? null;
  }
  createPayment(body: WafeqPaymentInput, idempotencyKey: string) {
    return this.req<WafeqPayment>('payments', 'POST', '/payments/', { body, idempotencyKey }).then((r) => r.data);
  }
  async deletePayment(id: string, idempotencyKey: string) {
    await this.req<null>('payments', 'DELETE', `/payments/${id}/`, { idempotencyKey, allow404: true });
  }
  listPayments(query: Record<string, string | number | undefined>) {
    return this.listAll<WafeqPayment & { date: string }>('payments', '/payments/', query);
  }
}
