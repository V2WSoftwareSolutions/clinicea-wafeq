import { Injectable, Logger } from '@nestjs/common';
import { asSyncError } from '../common/errors';
import { PrismaService } from '../common/prisma.service';
import type { CliniceaBill, CliniceaPayment, CliniceaStockTransaction, CliniceaVoucher } from '../integrations/clinicea.types';
import { CLINICEA_PAGE_SIZE } from '../integrations/clinicea.client';
import { ConnectionsService } from '../integrations/connections.service';
import { billFinancialHash, classifyPayment, paymentHash } from './classify';
import { InventoryService } from './inventory.service';
import { JobsService } from './jobs.service';
import { voucherHash } from './purchases';

/** Each new window starts this much before the last one ended (clock skew, late commits in Clinicea). */
/**
 * Each poll re-reads this far back. Longer than the time Clinicea's API can lag its own webhooks
 * (the catch-up waits), so a change stamped earlier but published late is still read. Re-read rows
 * cost nothing: unchanged ones are recognised by their hash and not queued again.
 */
export const OVERLAP_MS = 10 * 60_000;
/**
 * The sync start date is a clinic-local day; Clinicea's change times are UTC. Start reading this much
 * before UTC midnight, so the start date's early-morning records in zones ahead of UTC (00:00-03:59 in
 * Dubai) are read too. Records dated before the start date are still skipped by the sync itself.
 */
export const START_MARGIN_MS = 14 * 3600_000;
/** Pages read per feed per run; a longer catch-up continues on the next run from the saved page. */
const PAGES_PER_RUN = 20;
const PAGE_SIZE = CLINICEA_PAGE_SIZE;
export const REFUND_DELAY_MS = 60_000;

/** Clinicea marks a deleted bill IsDeleted = true and DataStatus = 3 in the v3 bills feed. */
export { isDeletedBill } from './classify';
import { isDeletedBill } from './classify';

function parseClinicea(d: string | undefined): Date | null {
  if (!d) return null;
  const t = new Date(d + (/[zZ]|[+-]\d\d:?\d\d$/.test(d) ? '' : 'Z'));
  return Number.isNaN(t.getTime()) ? null : t;
}

/**
 * Where to read next after a full page of a change feed.
 *
 * Paging by number over a fixed "changed since" can skip a record: when a row on an earlier page
 * is edited during the poll it moves to the end, every later row shifts up one place, and one row
 * slides from the next page onto a page already read. So when a page comes back oldest-first, the
 * next read starts from that page's newest change time instead (page 1 again). Clinicea times have
 * one-second precision, so it starts one second earlier: rows sharing that time are read twice,
 * never missed (handling a row twice is harmless).
 *
 * Page numbers are still used when that would not move forward (a full page of rows with the same
 * time) or when the page is not in time order (then no time is safe to restart from).
 */
export function nextRead(since: Date, page: number, times: (Date | null)[]): { since: Date; page: number } {
  const ordered = times.length > 0 && times.every((t, i) => t !== null && (i === 0 || t.getTime() >= times[i - 1]!.getTime()));
  if (ordered) {
    const from = new Date(times[times.length - 1]!.getTime() - 1000);
    if (from.getTime() > since.getTime()) return { since: from, page: 1 };
  }
  return { since, page: page + 1 };
}

/**
 * Fallback polling of Clinicea (same one-way direction as webhooks): finds bills, deleted bills
 * and payments changed since the tenant's bookmark and queues jobs only for records whose
 * financial content differs from what was last synced.
 *
 * Each feed is resumable: progress (window, next page, newest change seen) is saved after every
 * page, and the committed bookmark only moves once the whole window has been read. A run that
 * runs out of Clinicea budget therefore continues where it stopped, instead of spending the
 * budget on the same pages again.
 */
@Injectable()
export class PollingService {
  private readonly log = new Logger('Polling');
  constructor(
    private readonly prisma: PrismaService,
    private readonly connections: ConnectionsService,
    private readonly jobs: JobsService,
    private readonly inventory: InventoryService,
  ) {}

  /** When each tenant was last polled and is next due (shown on the clinic's Tools tab). */
  async pollTiming(tenantId: string) {
    const [settings, cursor] = await Promise.all([
      this.prisma.tenantSettings.findUnique({ where: { tenantId } }),
      this.prisma.syncCursor.findUnique({ where: { tenantId_feed: { tenantId, feed: 'bills' } } }),
    ]);
    const intervalMinutes = settings?.pollIntervalMinutes ?? 60;
    const lastAt = cursor?.updatedAt ?? null;
    return { intervalMinutes, lastAt, nextDueAt: lastAt ? new Date(lastAt.getTime() + intervalMinutes * 60_000) : null, catchingUp: !!cursor?.pendingSince };
  }

  async dueTenants(): Promise<string[]> {
    const tenants = await this.prisma.tenant.findMany({
      where: { status: 'ACTIVE', settings: { syncEnabled: true }, clinicea: { status: 'CONNECTED' }, wafeq: { status: 'CONNECTED' } },
      include: { settings: true, cursors: true },
    });
    const now = Date.now();
    return tenants
      .filter((t) => {
        const c = t.cursors.find((x) => x.feed === 'bills');
        if (c?.pendingSince) return true; // an unfinished catch-up continues at every tick
        const interval = (t.settings?.pollIntervalMinutes ?? 60) * 60_000;
        return !c || now - c.updatedAt.getTime() >= interval;
      })
      .map((t) => t.id);
  }

  async pollTenant(tenantId: string) {
    const tenant = await this.prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, include: { settings: true } });
    const start = new Date((tenant.settings?.syncStartDate ?? new Date(Date.now() - 86400_000)).getTime() - START_MARGIN_MS);
    const client = await this.connections.clinicea(tenantId);
    const result = { bills: 0, deleted: 0, payments: 0, vouchers: 0, stock: 0, queued: 0, complete: true, failed: [] as { feed: string; error: string }[] };
    const failed = result.failed;

    // Deleted bills come through this same feed, flagged IsDeleted / DataStatus 3 (live data,
    // 2026-12-04). Clinicea's only dedicated endpoint, v1 bills/getDeletedBills, answers HTTP 500
    // whenever it has a deleted bill to return (every past date and format tried), so it is not used.
    const billsDone = await this.guarded(failed, 'bills', () => this.feed<CliniceaBill>(tenantId, 'bills', start, (since, page) => client.getBillChanges(since, page), async (b) => {
      result.bills++;
      const deleted = isDeletedBill(b);
      if (deleted) {
        result.deleted++;
        // Deleted before it ever reached Wafeq: nothing to undo, no job (and no Clinicea call) needed.
        // Returns and write-offs are in Wafeq as credit notes (not invoices): those must not be dropped.
        const link = await this.prisma.externalLink.findFirst({ where: { tenantId, cliniceaId: { in: [b.ID, `${b.ID}:writeoff`] }, entityType: { in: ['INVOICE', 'CREDIT_NOTE'] }, NOT: { wafeqStatus: 'DELETED' } } });
        if (!link) return parseClinicea(b.ModifiedDatetime);
      }
      if (await this.changed(tenantId, 'BILL', b.ID, billFinancialHash(b), b.BillStatus, deleted)) {
        // The feed's deleted flag is the confirmation runBill needs before it reverses anything.
        await this.jobs.enqueue(tenantId, 'BILL', b.ID, 'POLL', { reference: b.InvoiceNo, ...(deleted ? { context: { deleted: true } } : {}) });
        result.queued++;
      }
      return parseClinicea(b.ModifiedDatetime);
    }));

    const paymentsDone = await this.guarded(failed, 'payments', () => this.feed<CliniceaPayment>(tenantId, 'payments', start, (since, page) => client.getPaymentChanges(since, page), async (p) => {
      result.payments++;
      const voided = classifyPayment(p) === 'VOID';
      if (await this.changed(tenantId, 'PAYMENT', p.ID, paymentHash(p), voided ? 'VOID' : '', voided)) {
        const billIds = [...new Set([...(p.BillPay ?? []).map((a) => a.BillingID), p.PaymentBillID].filter(Boolean))] as string[];
        // A refund is often read in the same poll as the overpayment or cancellation that created the
        // credit it pays out: start it a minute later so that credit is in Wafeq first.
        const delayMs = classifyPayment(p) === 'REFUND' ? REFUND_DELAY_MS : 0;
        await this.jobs.enqueue(tenantId, 'PAYMENT', p.ID, 'POLL', { reference: p.PaymentReceiptNo, context: { billIds, payload: p, untrusted: false }, delayMs });
        result.queued++;
      }
      return parseClinicea(p.ModifiedDatetime);
    }));

    // Purchase side: expense vouchers, stock received from vendors (bills), returns (debit notes).
    let vouchersDone = true;
    if (tenant.settings?.syncPurchases) {
      vouchersDone = await this.guarded(failed, 'vouchers', () => this.feed<CliniceaVoucher>(tenantId, 'vouchers', start, (since, page) => client.getVoucherChanges(since, page), async (v) => {
        result.vouchers++;
        if (await this.voucherChanged(tenantId, v)) {
          await this.jobs.enqueue(tenantId, 'VOUCHER', v.ID, 'POLL', { reference: `Voucher ${v.InvoiceNo ?? v.ID}`, context: { payload: v } });
          result.queued++;
        }
        return parseClinicea(v.ModifiedDatetime);
      }));
    }

    // Inventory valuation: every stock movement is stored; closed days are journalled by the scheduler.
    let stockDone = true;
    if (tenant.settings?.syncInventory) {
      stockDone = await this.guarded(failed, 'stock', () => this.feed<CliniceaStockTransaction>(tenantId, 'stock', start, (since, page) => client.getStockTransactionPage(since, page), async (t) => {
        result.stock++;
        return this.inventory.record(tenantId, tenant.timezone, t);
      }));
    }

    result.complete = billsDone && paymentsDone && vouchersDone && stockDone;
    this.log.log(`Tenant ${tenantId}: polled ${JSON.stringify(result)}`);
    return result;
  }

  /**
   * One feed failing (e.g. Clinicea's deleted-bills endpoint answering 500, live 2026-12-04) must not
   * stop the others: its saved progress stays and it is retried at the next poll. Running out of
   * Clinicea budget or a rejected key still stops the whole poll.
   */
  private async guarded(failed: { feed: string; error: string }[], feed: string, fn: () => Promise<boolean>): Promise<boolean> {
    try {
      return await fn();
    } catch (e) {
      const err = asSyncError(e);
      if (err.errorClass === 'RATE_LIMITED' || err.errorClass === 'AUTH') throw e;
      failed.push({ feed, error: err.message });
      this.log.warn({ msg: `Poll feed ${feed} failed; the other feeds continue and it is retried next poll`, feed, errorCode: err.code, error: err.message });
      return false;
    }
  }

  /**
   * Reads one feed page by page, saving progress after each page. Returns true when the window
   * was read to the end (bookmark committed), false when it stopped at the per-run page limit.
   * An exception (budget, network) leaves the saved progress for the next run.
   */
  private async feed<T>(
    tenantId: string,
    feed: string,
    start: Date,
    fetchPage: (since: Date, page: number) => Promise<T[]>,
    handle: (row: T) => Promise<Date | null>,
    /** Rows per page when we set it; null when the endpoint chooses (then only an empty page means "done"). */
    pageSize: number | null = PAGE_SIZE,
  ): Promise<boolean> {
    const key = { tenantId_feed: { tenantId, feed } };
    let cur = await this.prisma.syncCursor.findUnique({ where: key });
    if (!cur) cur = await this.prisma.syncCursor.create({ data: { tenantId, feed, cursor: start } });

    let since = cur.pendingSince ?? new Date(cur.cursor.getTime() - OVERLAP_MS);
    let page = cur.pendingSince ? cur.resumePage : 1;
    let maxSeen = cur.pendingMax ?? cur.cursor;

    for (let n = 0; n < PAGES_PER_RUN; n++) {
      const rows = await fetchPage(since, page);
      const times: (Date | null)[] = [];
      for (const row of rows) {
        const m = await handle(row);
        times.push(m);
        if (m && m > maxSeen) maxSeen = m;
      }
      if (pageSize === null ? rows.length === 0 : rows.length < pageSize) {
        await this.prisma.syncCursor.update({
          where: key,
          data: { cursor: maxSeen > cur.cursor ? maxSeen : cur.cursor, pendingSince: null, pendingMax: null, resumePage: 1 },
        });
        return true;
      }
      ({ since, page } = nextRead(since, page, times));
      await this.prisma.syncCursor.update({ where: key, data: { pendingSince: since, pendingMax: maxSeen, resumePage: page } });
    }
    return false;
  }

  /** A voucher needs a job if it is new, changed (amount, payment, deletion...) or its last job died. */
  private async voucherChanged(tenantId: string, v: CliniceaVoucher) {
    const snap = await this.prisma.sourceSnapshot.findUnique({ where: { tenantId_kind_cliniceaId: { tenantId, kind: 'VOUCHER', cliniceaId: v.ID } } });
    if (!snap || snap.hash !== voucherHash(v)) return true;
    const live = await this.prisma.syncJob.findFirst({ where: { tenantId, entity: 'VOUCHER', cliniceaId: v.ID }, orderBy: { createdAt: 'desc' } });
    return !live || live.status === 'DEAD';
  }

  /** A record needs a job if it was never synced or its financial content or status changed. */
  /**
   * The sync start date moved earlier: read the feeds again from the new date (the bookmarks are past
   * it) and re-run what was skipped for being before the old date.
   */
  async startDateMovedEarlier(tenantId: string, newStart: Date) {
    const from = new Date(newStart.getTime() - START_MARGIN_MS);
    await this.prisma.syncCursor.updateMany({ where: { tenantId, cursor: { gt: from } }, data: { cursor: from, pendingSince: null, pendingMax: null, resumePage: 1 } });
    return this.jobs.retrySkipped(tenantId, 'before the sync start date');
  }

  private async changed(tenantId: string, kind: 'BILL' | 'PAYMENT', id: string, hash: string, status: string | undefined, deleted: boolean | undefined) {
    const snap = await this.prisma.sourceSnapshot.findUnique({ where: { tenantId_kind_cliniceaId: { tenantId, kind, cliniceaId: id } } });
    if (!snap) return true;
    // Deleted in Clinicea and already handled as deleted here: nothing more to do (without this a
    // deleted bill was re-queued, and re-read from Clinicea, at every poll).
    if (deleted && snap.isDeleted) return false;
    if (snap.hash !== hash) return true;
    if (!!deleted !== snap.isDeleted) return true;
    const rawStatus = kind === 'BILL' ? ((snap.raw as { BillStatus?: string })?.BillStatus ?? '') : snap.isDeleted ? 'VOID' : '';
    if ((status ?? '') !== rawStatus) return true;
    // Snapshot exists and matches: was it actually synced (or deliberately skipped)?
    const live = await this.prisma.syncJob.findFirst({ where: { tenantId, entity: kind, cliniceaId: id }, orderBy: { createdAt: 'desc' } });
    if (live) return live.status === 'DEAD';
    // No job any more (old finished jobs are removed by retention): it is synced if it has a link.
    const link = await this.prisma.externalLink.findFirst({ where: { tenantId, entityType: kind === 'BILL' ? 'INVOICE' : 'PAYMENT', cliniceaId: id }, select: { id: true } });
    return !link;
  }
}
