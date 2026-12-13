/* Clinicea sends webhooks before its API shows the change (seen live: new bills "not found",
 * an exchanged bill still returned as "Full Paid"). Webhook jobs must wait, not misread the lag. */
import { NotCaughtUpError } from '../../src/common/errors';
import { olderThanEvent } from '../../src/sync/classify';
import { SyncEngine } from '../../src/sync/sync-engine.service';
import type { SyncContext } from '../../src/sync/sync-context';

describe('olderThanEvent', () => {
  it('is true only when the record read is older than the webhook announced', () => {
    expect(olderThanEvent('2026-12-06T14:10:00', '2026-12-06T14:15:22')).toBe(true);
    expect(olderThanEvent('2026-12-06T14:15:22', '2026-12-06T14:15:22')).toBe(false);
    expect(olderThanEvent('2026-12-06T14:16:00', '2026-12-06T14:15:22')).toBe(false);
  });
  it('never blocks on missing or unreadable times', () => {
    expect(olderThanEvent(undefined, '2026-12-06T14:15:22')).toBe(false);
    expect(olderThanEvent('2026-12-06T14:10:00', undefined)).toBe(false);
    expect(olderThanEvent('2026-12-06T14:10:00', 'not a date')).toBe(false);
    expect(olderThanEvent('2026-12-06T14:10:00', 12345)).toBe(false);
  });
});

describe('runBill after a webhook', () => {
  const deleted = jest.fn();
  let recordedDeleted = false;
  const engine = new SyncEngine({ snapshotDeleted: async () => recordedDeleted } as never, {} as never, { runDeletedBill: deleted } as never, {} as never);
  const ctx = (bill: unknown, webhook?: unknown, hints: Record<string, unknown> = {}) =>
    ({ clinicea: { getBill: async () => bill }, hints: { ...hints, ...(webhook ? { webhook } : {}) }, steps: [], warnings: [] }) as unknown as SyncContext;

  beforeEach(() => {
    recordedDeleted = false;
    deleted.mockReset().mockResolvedValue({ status: 'SKIPPED', summary: 'deleted' });
  });

  it('waits when Clinicea does not return a bill the webhook just announced', async () => {
    await expect(engine.runBill(ctx(null, { operation: 'add', modified: '2026-12-06T14:15:22' }), 'b1')).rejects.toBeInstanceOf(NotCaughtUpError);
    expect(deleted).not.toHaveBeenCalled();
  });

  it('waits when Clinicea still returns the version before the change', async () => {
    const stale = { ID: 'b1', InvoiceNo: 'INV/33', ModifiedDatetime: '2026-12-06T14:10:33', BillStatus: 'Full Paid' };
    await expect(engine.runBill(ctx(stale, { operation: 'cancel', modified: '2026-12-06T14:15:22' }), 'b1')).rejects.toBeInstanceOf(NotCaughtUpError);
  });

  it('reverses a missing bill only when its deletion is confirmed', async () => {
    await engine.runBill(ctx(null, undefined, { deleted: true }), 'b1'); // the change feed flagged it deleted
    recordedDeleted = true;
    await engine.runBill(ctx(null), 'b1'); // a deletion was already recorded
    expect(deleted).toHaveBeenCalledTimes(2);
  });

  it('never credits a bill that is merely missing (a temporary gap in Clinicea)', async () => {
    await expect(engine.runBill(ctx(null), 'b1')).rejects.toBeInstanceOf(NotCaughtUpError);
    await expect(engine.runBill(ctx(null, { operation: 'delete' }), 'b1')).rejects.toBeInstanceOf(NotCaughtUpError);
    expect(deleted).not.toHaveBeenCalled();
  });

  it('a delete event is acted on only once Clinicea no longer shows the bill as live', async () => {
    await expect(engine.runDeleteEvent(ctx({ ID: 'b1', InvoiceNo: 'INV/1' }), 'b1')).rejects.toBeInstanceOf(NotCaughtUpError);
    await engine.runDeleteEvent(ctx({ ID: 'b1', InvoiceNo: 'INV/1', IsDeleted: true }), 'b1');
    await engine.runDeleteEvent(ctx(null), 'b1');
    expect(deleted).toHaveBeenCalledTimes(2);
  });
});

describe('payment first synced after its bills were exchanged / cancelled (RCP/ADS/2026/21, live 2026-12-06)', () => {
  // 3,000 taken on INV/33 (2,500 due); INV/33 exchanged (-2,500); INV/38 paid from the advance (+2,200)
  // and then cancelled (-2,200). Net, nothing is on any bill: the whole 3,000 is the patient's advance.
  const { receiptAllocations, advanceAllocations } = jest.requireActual('../../src/sync/classify');
  const p = {
    ID: 'p21',
    PaymentPaidAmt: 3000,
    BillPay: [
      { PaidAmt: -2500, BillingID: 'inv33', BillPayDate: '2026-12-06T08:45:20.607Z' },
      { PaidAmt: 2500, BillingID: 'inv33', BillPayDate: '2026-12-06T08:43:43.347Z' },
      { PaidAmt: -2200, BillingID: 'inv38', BillPayDate: '2026-12-06T08:47:10.79Z' },
      { PaidAmt: 2200, BillingID: 'inv38', BillPayDate: '2026-12-06T08:45:45.81Z' },
    ],
  };
  it('allocates nothing on first sync, so all 3,000 becomes an advance', () => {
    expect(receiptAllocations(p, 300000, true)).toEqual([]);
    expect(advanceAllocations(p, 300000, true)).toEqual([]);
  });
  it('keeps net amounts for bills still paid', () => {
    const q = { ...p, BillPay: [...p.BillPay, { PaidAmt: 400, BillingID: 'inv50', BillPayDate: '2026-12-06T09:00:00Z' }] };
    expect(receiptAllocations(q, 300000, true)).toEqual([{ billId: 'inv50', fils: 40000 }]);
  });
  it('leaves the edit path (gross positive lines) unchanged', () => {
    expect(receiptAllocations(p, 300000)).toEqual([{ billId: 'inv33', fils: 250000 }, { billId: 'inv38', fils: 50000 }]);
  });
});

describe('webhook record IDs', () => {
  const { GUID } = jest.requireActual('../../src/webhooks/webhooks.service');
  it('accepts only Clinicea GUIDs (anything else never reaches Clinicea)', () => {
    expect(GUID.test('e701b44d-58e2-4109-b335-24bb9577afa0')).toBe(true);
    for (const bad of ['abc', '12345', "' OR 1=1;-- <script>alert(1)</script>", 'load-0', 'e701b44d-58e2-4109-b335-24bb9577afa0x']) expect(GUID.test(bad)).toBe(false);
  });
});

describe('regression 2026-12-06 follow-ups', () => {
  const { InvoiceSync } = jest.requireActual('../../src/sync/engine/invoices');
  const { usesDefaultIncome } = jest.requireActual('../../src/sync/transform');

  it('holds a shared insurer + patient bill for review instead of invoicing the insurer for all of it (INV/43)', async () => {
    const sync = new InvoiceSync({ get: async () => null } as never, {} as never, {} as never);
    const bill = { ID: 'b43', InvoiceNo: 'INV/ADS/2026/43', BillTotal: 2500, BillInsuranceTotalAmount: 2000, BillPatientTotalAmount: 500, BillToName: 'Test Corporate' };
    await expect(sync.upsertInvoice({ steps: [], warnings: [] } as never, bill)).rejects.toMatchObject({ code: 'INSURANCE_SPLIT_NEEDS_REVIEW', errorClass: 'BUSINESS' });
  });

  it('flags items that only matched the catch-all income mapping (INV/42)', () => {
    const m = { income: [{ itemType: '*', itemCategory: '*', wafeqAccountId: 'acc-default' }, { itemType: 'Service', itemCategory: 'Laser', wafeqAccountId: 'acc-laser' }] };
    expect(usesDefaultIncome(m, { ItemType: 'Service', ItemCategory: 'Webhook Test' })).toBe(true);
    expect(usesDefaultIncome(m, { ItemType: 'Service', ItemCategory: 'Laser' })).toBe(false);
  });
});
