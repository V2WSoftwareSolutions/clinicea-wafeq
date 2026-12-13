import { Logger } from '@nestjs/common';
import { SyncError } from '../common/errors';
import { env } from '../common/env';
import { RateLimiterService } from '../common/rate-limiter.service';
import { httpCall } from './http';
import type { CliniceaAddressBook, CliniceaBill, CliniceaBillItem, CliniceaClinic, CliniceaPatient, CliniceaPayment, CliniceaStockTransaction, CliniceaTax, CliniceaVoucher } from './clinicea.types';

/** Clinicea dates: ISO 8601 in UTC without offset, e.g. 2015-03-21T14:30:10 */
export function cliniceaDate(d: Date): string {
  return d.toISOString().slice(0, 19);
}

const FULL_HISTORY = '2000-01-01T00:00:00';

/**
 * Key that identifies a Clinicea tax on a bill line. Real bills can carry the tax with TaxID null
 * (only TaxName "VAT - 5%" and TaxRate), so the name stands in for the ID when it is missing.
 */
export function cliniceaTaxKey(item: Pick<CliniceaBillItem, 'TaxID' | 'TaxName'>): string | undefined {
  if (item.TaxID) return item.TaxID;
  const name = item.TaxName?.trim();
  return name ? `name:${name}` : undefined;
}

/** Clinicea's getChanges endpoints accept exactly 10 rows a page (400 below or above). */
export const CLINICEA_PAGE_SIZE = 10;

/** Clinicea answers a repeated full-history getChanges with 409 "Full-history backfill has already been completed". */
export function isBackfillDone(e: unknown): boolean {
  const err = e as SyncError & { status?: number };
  if (!(err instanceof SyncError) || !/_409$/.test(err.code)) return false;
  const text = typeof err.details === 'string' ? err.details : JSON.stringify(err.details ?? '');
  return /backfill/i.test(text);
}

/**
 * Read-only Clinicea client. It deliberately has no methods for Clinicea's write endpoints
 * (createPayment, refundPayment, cancellBill, ...): the integration is one-way.
 *
 * Limits (help.clinicea.com "What are the API Limits"): 20 calls/min, 300/hour, 10 connections,
 * 10 rows a page (exactly: getChanges answers 400 otherwise), each row counts as a credit. Every call first takes a slot from the tenant's budget.
 */
export class CliniceaClient {
  constructor(
    private readonly tenantId: string,
    private readonly apiKey: string,
    private readonly limiter: RateLimiterService,
    private readonly baseUrl = env().CLINICEA_BASE_URL,
  ) {}

  /** Number of Clinicea calls made by this client instance (for usage stats). */
  calls = 0;

  /**
   * record: a read of one record by ID. A 401/403 there says nothing about the API key (Clinicea also
   * answers 403 to some malformed IDs), so it fails only this job instead of pausing the whole clinic.
   * The feeds and Test connection still detect a revoked key.
   */
  private async get<T>(path: string, query: Record<string, string | number | undefined>, allow404 = false, record = false): Promise<T> {
    const slot = await this.limiter.acquire(`${this.tenantId}:clinicea`, [
      { name: 'min', limit: env().CLINICEA_PER_MINUTE, windowMs: 60_000 },
      { name: 'hour', limit: env().CLINICEA_PER_HOUR, windowMs: 3_600_000 },
    ]);
    if (!slot.ok) {
      throw new SyncError('RATE_LIMITED', 'CLINICEA_BUDGET', 'Clinicea API limit for this clinic is used up for now; it resumes automatically', undefined, slot.waitMs);
    }
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') qs.set(k, String(v));
    this.calls++;
    try {
      const res = await httpCall<T>({
        vendor: 'Clinicea',
        method: 'GET',
        url: `${this.baseUrl}${path}${qs.size ? '?' + qs.toString() : ''}`,
        headers: { api_key: this.apiKey },
        allow404,
      });
      return res.data;
    } catch (e) {
      if (record && e instanceof SyncError && e.errorClass === 'AUTH') {
        throw new SyncError('VALIDATION', 'CLINICEA_RECORD_REJECTED', `Clinicea refused to return this record (${e.code.replace('CLINICEA_', '')}). The connection itself is fine.`, e.details);
      }
      throw e;
    }
  }

  /**
   * Clinic (organisation) rows changed since `since`, deleted rows included so a cache can drop them.
   * Without `since` this is a full-history backfill, which Clinicea allows only ONCE per feed: a repeat
   * is refused with 409 (thrown as CLINICEA_BACKFILL_DONE). Callers keep the result; see
   * ConnectionsService.refreshReference.
   */
  async getClinicChanges(since?: Date): Promise<CliniceaClinic[]> {
    return this.pagedChanges<CliniceaClinic>('/api/v3/organization/getChanges', since);
  }

  /** Tax rows changed since `since` (same one-time backfill rule as getClinicChanges). */
  async getTaxChanges(since?: Date): Promise<CliniceaTax[]> {
    return this.pagedChanges<CliniceaTax>('/api/v3/tax/getChanges', since);
  }

  /** Cheap call that proves the key works without touching a one-time backfill. */
  async ping(): Promise<void> {
    await this.get('/api/v3/organization/getChanges', { lastSyncDTime: cliniceaDate(new Date(Date.now() - 3_600_000)), pageNo: 1, pageSize: CLINICEA_PAGE_SIZE });
  }

  private async pagedChanges<T>(path: string, since?: Date): Promise<T[]> {
    const out: T[] = [];
    for (let page = 1; page <= 50; page++) {
      let rows: T[];
      try {
        rows = await this.get<T[]>(path, { lastSyncDTime: since ? cliniceaDate(since) : FULL_HISTORY, pageNo: page, pageSize: CLINICEA_PAGE_SIZE });
      } catch (e) {
        if (isBackfillDone(e)) {
          throw new SyncError('CONFIGURATION', 'CLINICEA_BACKFILL_DONE', 'Clinicea already gave this feed its one-time full history', (e as SyncError).details);
        }
        throw e;
      }
      out.push(...(rows ?? []));
      if (!rows || rows.length < CLINICEA_PAGE_SIZE) return out;
    }
    // Never silent: the caller gets the first 50 pages, and the log says the rest was not read.
    new Logger('Clinicea').warn({ msg: `${path}: stopped after 50 pages (${out.length} rows); the rest was not read in this call` });
    return out;
  }

  /** The latest state of one bill, with its items. null when Clinicea doesn't know the ID. */
  async getBill(billId: string): Promise<CliniceaBill | null> {
    const bill = await this.get<CliniceaBill | null>('/api/v3/bills/getBillsDetailsByID', { billingID: billId }, true, true);
    return bill && bill.ID ? bill : null;
  }

  async getBillChanges(since: Date, page: number, clinicId?: string): Promise<CliniceaBill[]> {
    return (
      (await this.get<CliniceaBill[]>('/api/v3/bills/getChanges', {
        lastSyncDTime: cliniceaDate(since),
        clinicID: clinicId,
        pageNo: page,
        pageSize: CLINICEA_PAGE_SIZE,
      })) ?? []
    );
  }

  /** Only the v1 API exposes deleted bills. */
  async getDeletedBills(since: Date, page: number): Promise<CliniceaBill[]> {
    return (await this.get<CliniceaBill[]>('/api/v1/bills/getDeletedBills', { lastSyncDate: cliniceaDate(since), intPageNo: page })) ?? [];
  }

  async getPaymentsByBill(billId: string): Promise<CliniceaPayment[]> {
    const rows = (await this.get<CliniceaPayment[]>('/api/v3/payments/getPaymentsByBill', { billID: billId }, false, true)) ?? [];
    // This endpoint returns payments without BillPay / PaymentBillID: record which bill they were asked for.
    return rows.map((p) => (p.BillPay?.length || p.PaymentBillID ? p : { ...p, PaymentBillID: billId }));
  }

  async getPaymentChanges(since: Date, page: number, clinicId?: string): Promise<CliniceaPayment[]> {
    return (
      (await this.get<CliniceaPayment[]>('/api/v3/payments/getChanges', {
        lastSyncDTime: cliniceaDate(since),
        pageNo: page,
        pageSize: CLINICEA_PAGE_SIZE,
        clinicID: clinicId,
      })) ?? []
    );
  }

  async getPatient(patientId: string): Promise<CliniceaPatient | null> {
    return this.get<CliniceaPatient | null>('/api/v3/patients/getPatientByID', { patientID: patientId }, true, true);
  }

  async getAddressBook(id: string): Promise<CliniceaAddressBook | null> {
    return this.get<CliniceaAddressBook | null>('/api/v3/addressbook/getAddressBookByID', { addressBookID: id }, true, true);
  }

  /** Income and expense vouchers changed since `since` (expenses, stock received, returns to vendors). */
  async getVoucherChanges(since: Date, page: number): Promise<CliniceaVoucher[]> {
    return (await this.get<CliniceaVoucher[]>('/api/v3/incomeExpenseVoucher/getChanges', { lastSyncDTime: cliniceaDate(since), pageNo: page, pageSize: CLINICEA_PAGE_SIZE })) ?? [];
  }

  /** One page of stock movements changed since `since` (the inventory valuation feed). */
  async getStockTransactionPage(since: Date, page: number): Promise<CliniceaStockTransaction[]> {
    return (await this.get<CliniceaStockTransaction[]>('/api/v3/stockMovement/getTransactions', { lastSyncDTime: cliniceaDate(since), pageNo: page, pageSize: CLINICEA_PAGE_SIZE })) ?? [];
  }

  /** Stock movements changed since `since`; up to `maxPages` pages. Used for the item lines of stock vouchers. */
  async getStockTransactions(since: Date, maxPages = 5): Promise<CliniceaStockTransaction[]> {
    const out: CliniceaStockTransaction[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const rows = (await this.get<CliniceaStockTransaction[]>('/api/v3/stockMovement/getTransactions', { lastSyncDTime: cliniceaDate(since), pageNo: page, pageSize: CLINICEA_PAGE_SIZE })) ?? [];
      out.push(...rows);
      if (rows.length < CLINICEA_PAGE_SIZE) return out;
    }
    // More movements than were read: say so (the caller adds a warning to the job).
    return Object.assign(out, { truncated: true as const });
  }
}
