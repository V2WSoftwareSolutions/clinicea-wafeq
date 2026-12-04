process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
process.env.JWT_SECRET = 'x'.repeat(40);
process.env.DATABASE_URL = 'mysql://u:p@localhost:3306/db';

/**
 * Inventory valuation: stock movements valued at buying price and journalled per closed day
 * (Dr cost of goods sold / adjustments, Cr inventory), with corrections for late changes.
 */
import { SyncError } from '../../src/common/errors';
import type { CliniceaStockTransaction } from '../../src/integrations/clinicea.types';
import type { WafeqManualJournalInput } from '../../src/integrations/wafeq.client';
import { classifyStockMovement, dayTotals, JOURNAL_DEBIT_SIGN, journalLines, movementValue, totalsDelta } from '../../src/sync/inventory';
import { InventoryService } from '../../src/sync/inventory.service';

describe('stock movement classification', () => {
  const k = (StockDirection: string, extra: Partial<CliniceaStockTransaction> = {}) => classifyStockMovement({ StockDirection, ...extra });
  it('leaves supplier receipts, supplier returns and transfers to the purchase side', () => {
    expect(k('ReceivedVendor')).toBe('PURCHASE');
    expect(k('Return To Vendor')).toBe('SUPPLIER_RETURN');
    expect(k('SendStock')).toBe('TRANSFER');
    expect(k('ReceivedClinic')).toBe('TRANSFER');
  });
  it('recognises stock used, sold, returned by patients, lost and counted', () => {
    expect(k('Billed')).toBe('CONSUMED');
    expect(k('Consumed')).toBe('CONSUMED');
    expect(k('Bill Return')).toBe('SALES_RETURN');
    expect(k('Reduced', { Reason: 'Expired' } as never)).toBe('LOSS');
    expect(k('Disposed')).toBe('LOSS');
    expect(k('StockTake')).toBe('STOCK_COUNT');
    expect(k('AddStock')).toBe('GAIN');
  });
  it('uses the party types seen on live Clinicea rows (2026-12-04)', () => {
    // A receive and a return to the supplier, exactly as the live stock feed sent them.
    expect(classifyStockMovement({ StockDirection: 'ReceivedVendor', TransactionType: 'Voucher', SuppliedBy: 'Vendor', SuppliedTo: 'Clinic' })).toBe('PURCHASE');
    expect(classifyStockMovement({ StockDirection: 'Returned', TransactionType: 'Voucher', VoucherType: 'Rejection', SuppliedBy: 'Clinic', SuppliedTo: 'Vendor' } as never)).toBe('SUPPLIER_RETURN');
    expect(classifyStockMovement({ StockDirection: 'Sent', SuppliedBy: 'Clinic', SuppliedTo: 'Clinic' })).toBe('TRANSFER');
  });
  it('reads the sign on bill and adjustment movements (live rows, 2026-12-04)', () => {
    // Every bill movement says "NewBill-Stock Reduced", even the +1 of an exchange: the sign decides.
    const bill = (Quantity: number) => classifyStockMovement({ StockDirection: 'AppNone', TransactionType: 'Bill', Reason: 'NewBill-Stock Reduced', Quantity } as never);
    expect(bill(-1)).toBe('CONSUMED');
    expect(bill(1)).toBe('SALES_RETURN');
    // A manual reduction (reason Expired) arrives as Adjustment / "Stock Out".
    expect(classifyStockMovement({ StockDirection: 'AppNone', TransactionType: 'Adjustment', Reason: 'Stock Out', Quantity: -1 } as never)).toBe('LOSS');
    expect(classifyStockMovement({ StockDirection: 'AppNone', TransactionType: 'Adjustment', Reason: 'Stock In', Quantity: 2 } as never)).toBe('GAIN');
    // The day of the live test: sold 1, returned it by exchange, new bill -1/+1, then 1 expired.
    const day = [-1, 1, -1, 1].map((q) => ({ kind: bill(q), clinicId: 'c1', valueFils: movementValue(bill(q), q, 20).fils, isDeleted: false }));
    day.push({ kind: 'LOSS', clinicId: 'c1', valueFils: movementValue('LOSS', -1, 20).fils, isDeleted: false });
    expect(dayTotals(day)).toEqual({ 'COGS|c1': 0, 'ADJUST|c1': 2000 }); // sold and returned nets to 0; 1 expired = 20 written off
  });
  it('never guesses: unrecognised or empty directions are UNKNOWN', () => {
    expect(k('Zorblat')).toBe('UNKNOWN');
    expect(classifyStockMovement({})).toBe('UNKNOWN');
  });
});

describe('valuation at buying price', () => {
  it('costs stock out as positive and stock back as negative, in fils', () => {
    expect(movementValue('CONSUMED', -3, 12.5)).toEqual({ fils: 3750, unpriced: false });
    expect(movementValue('CONSUMED', 3, 12.5)).toEqual({ fils: 3750, unpriced: false }); // direction from the kind, not the sign
    expect(movementValue('SALES_RETURN', 1, 12.5)).toEqual({ fils: -1250, unpriced: false });
    expect(movementValue('GAIN', 2, 1)).toEqual({ fils: -200, unpriced: false });
  });
  it('uses the sign for stock counts (negative = fewer found)', () => {
    expect(movementValue('STOCK_COUNT', -2, 10)).toEqual({ fils: 2000, unpriced: false });
    expect(movementValue('STOCK_COUNT', 2, 10)).toEqual({ fils: -2000, unpriced: false });
  });
  it('flags a cost movement without a buying price instead of posting zero silently', () => {
    expect(movementValue('CONSUMED', 1, null)).toEqual({ fils: 0, unpriced: true });
    expect(movementValue('CONSUMED', 1, 0)).toEqual({ fils: 0, unpriced: true });
  });
  it('gives no value to movements the supplier side already books', () => {
    expect(movementValue('PURCHASE', 10, 5)).toEqual({ fils: 0, unpriced: false });
    expect(movementValue('TRANSFER', 10, 5)).toEqual({ fils: 0, unpriced: false });
    expect(movementValue('UNKNOWN', 10, 5)).toEqual({ fils: 0, unpriced: false });
  });
});

describe('daily totals and corrections', () => {
  const mv = (kind: string, clinicId: string, valueFils: number, isDeleted = false) => ({ kind, clinicId, valueFils, isDeleted });
  it('groups the day by cost account and clinic, leaving out deleted rows and excluded clinics', () => {
    const t = dayTotals([mv('CONSUMED', 'c1', 1000), mv('SALES_RETURN', 'c1', -200), mv('LOSS', 'c1', 300), mv('CONSUMED', 'c2', 500), mv('CONSUMED', 'c1', 999, true), mv('CONSUMED', 'c3', 50), mv('PURCHASE', 'c1', 0)], new Set(['c3']));
    expect(t).toEqual({ 'COGS|c1': 800, 'ADJUST|c1': 300, 'COGS|c2': 500 });
  });
  it('posts only the difference from what was already journalled', () => {
    expect(totalsDelta({ 'COGS|c1': 800 }, [{ 'COGS|c1': 800 }])).toEqual({});
    expect(totalsDelta({ 'COGS|c1': 900 }, [{ 'COGS|c1': 800 }])).toEqual({ 'COGS|c1': 100 });
    // A movement deleted after posting: reverse it.
    expect(totalsDelta({}, [{ 'COGS|c1': 800 }, { 'COGS|c1': 100 }])).toEqual({ 'COGS|c1': -900 });
  });
});

describe('journal lines', () => {
  const accounts = { inventory: 'acc-inv', cogs: 'acc-cogs', adjustment: 'acc-adj' };
  const clinic = (id: string | null) => ({ name: id === 'c1' ? 'Dubai' : '', costCenter: id === 'c1' ? 'cc1' : null, branch: null });
  const sum = (ls: { amount: number }[]) => Math.round(ls.reduce((s, l) => s + l.amount, 0) * 100);

  it('debits cost of goods sold and credits inventory, balanced, on the clinic cost centre', () => {
    const lines = journalLines({ 'COGS|c1': 3750 }, accounts, { currency: 'AED', day: '2026-12-03', clinic });
    expect(JOURNAL_DEBIT_SIGN).toBe(1);
    expect(lines).toEqual([
      expect.objectContaining({ account: 'acc-cogs', amount: 37.5, amount_to_bcy: 37.5, currency: 'AED', cost_center: 'cc1' }),
      expect.objectContaining({ account: 'acc-inv', amount: -37.5, amount_to_bcy: -37.5, currency: 'AED', cost_center: 'cc1' }),
    ]);
    expect(sum(lines)).toBe(0);
  });

  it('reverses for negative deltas and uses the adjustment account for losses', () => {
    const lines = journalLines({ 'COGS|c1': -1000, 'ADJUST|c1': 200 }, accounts, { currency: 'AED', day: '2026-12-03', clinic });
    expect(lines.find((l) => l.account === 'acc-cogs')!.amount).toBe(-10);
    expect(lines.find((l) => l.account === 'acc-adj')!.amount).toBe(2);
    expect(sum(lines)).toBe(0);
  });

  it('falls back to cost of goods sold when no adjustment account is set, and refuses without accounts', () => {
    const lines = journalLines({ 'ADJUST|c1': 200 }, { ...accounts, adjustment: null }, { currency: 'AED', day: '2026-12-03', clinic });
    expect(lines[0].account).toBe('acc-cogs');
    expect(() => journalLines({ 'COGS|c1': 1 }, { inventory: '', cogs: '', adjustment: null }, { currency: 'AED', day: 'd', clinic })).toThrow(SyncError);
  });
});

/** In-memory stand-in for the tables and the Wafeq client InventoryService uses. */
function harness() {
  type Mv = { tenantId: string; cliniceaId: string; day: Date; kind: string; clinicId: string | null; valueFils: bigint; isDeleted: boolean; unpriced: boolean; dirty: boolean; hash: string; updatedAt: Date };
  type Jr = { tenantId: string; day: Date; seq: number; wafeqId: string; externalId: string; totals: Record<string, number> };
  const movements: Mv[] = [];
  const journals: Jr[] = [];
  const posted: WafeqManualJournalInput[] = [];
  let failNextCreate = false;
  const sameDay = (a: Date, b: Date) => a.getTime() === b.getTime();
  const prisma = {
    tenant: { findUniqueOrThrow: async () => ({ id: 't1', timezone: 'Asia/Dubai', currency: 'AED', settings: { syncInventory: true, syncStartDate: new Date('2026-12-01T00:00:00Z') } }) },
    tenantSettings: { findUniqueOrThrow: async () => ({ inventoryAccountId: 'acc-inv', cogsAccountId: 'acc-cogs', stockAdjustmentAccountId: null }) },
    clinicMapping: { findMany: async () => [{ cliniceaClinicId: 'c1', clinicName: 'Dubai', wafeqCostCenterId: 'cc1', wafeqBranchId: null, enabled: true }] },
    stockMovement: {
      findUnique: async ({ where }: { where: { tenantId_cliniceaId: { cliniceaId: string } } }) => { const m = movements.find((x) => x.cliniceaId === where.tenantId_cliniceaId.cliniceaId); return m ? { ...m } : null; }, // a copy, like Prisma
      upsert: async ({ where, create, update }: { where: { tenantId_cliniceaId: { cliniceaId: string } }; create: Mv; update: Partial<Mv> }) => {
        const m = movements.find((x) => x.cliniceaId === where.tenantId_cliniceaId.cliniceaId);
        if (m) Object.assign(m, update, { updatedAt: new Date(Date.now() - 1) });
        else movements.push({ ...create, updatedAt: new Date(Date.now() - 1) });
      },
      create: async ({ data }: { data: Partial<Mv> }) => void movements.push({ ...({ unpriced: false, valueFils: 0n, clinicId: null } as Partial<Mv>), ...data, updatedAt: new Date(Date.now() - 1) } as Mv),
      findMany: async ({ where }: { where: { day: Date | { lt: Date; gte: Date }; dirty?: boolean } }) => {
        if (where.day instanceof Date) return movements.filter((m) => sameDay(m.day, where.day as Date));
        const r = where.day as { lt: Date; gte: Date };
        const days = [...new Set(movements.filter((m) => m.dirty && m.day < r.lt && m.day >= r.gte).map((m) => m.day.getTime()))].sort();
        return days.map((d) => ({ day: new Date(d) }));
      },
      updateMany: async ({ where }: { where: { day: Date; updatedAt: { lte: Date } } }) => {
        for (const m of movements) if (sameDay(m.day, where.day) && m.updatedAt <= where.updatedAt.lte) m.dirty = false;
      },
    },
    inventoryJournal: {
      findMany: async ({ where }: { where: { day: Date } }) => journals.filter((j) => sameDay(j.day, where.day)).sort((a, b) => a.seq - b.seq),
      create: async ({ data }: { data: Jr }) => void journals.push({ ...data }),
      update: async ({ where, data }: { where: { tenantId_day_seq: { day: Date; seq: number } }; data: Partial<Jr> }) =>
        Object.assign(journals.find((j) => sameDay(j.day, where.tenantId_day_seq.day) && j.seq === where.tenantId_day_seq.seq)!, data),
    },
  };
  const wafeq = {
    findManualJournal: async (ext: string) => {
      const p = posted.find((j) => j.external_id === ext);
      return p ? { ...p, id: `mj-${ext}` } : null;
    },
    createManualJournal: async (body: WafeqManualJournalInput) => {
      posted.push(body);
      if (failNextCreate) {
        failNextCreate = false;
        throw new Error('network dropped after Wafeq accepted the journal');
      }
      return { ...body, id: `mj-${body.external_id}` };
    },
  };
  const svc = new InventoryService(prisma as never, { wafeq: async () => wafeq } as never, { idempotencyKey: (...p: string[]) => p.join(':') } as never, { record: async () => undefined } as never);
  const tx = (ID: string, over: Partial<CliniceaStockTransaction> = {}): CliniceaStockTransaction => ({
    ID,
    StockDirection: 'Billed',
    VoucherDate: '2026-12-03T06:00:00Z',
    ModifiedDatetime: '2026-12-03T06:00:00Z',
    ClinicID: 'c1',
    InventoryName: 'Gloves',
    Quantity: -2,
    BuyingPrice: 5,
    ...over,
  });
  return { svc, posted, journals, movements, tx, failNext: () => (failNextCreate = true) };
}

describe('daily inventory journals', () => {
  const now = new Date('2026-12-04T08:00:00Z'); // 12:00 in Dubai: 3 December has closed, 4 December has not

  it('posts a closed day once, and nothing more when nothing changed', async () => {
    const h = harness();
    await h.svc.record('t1', 'Asia/Dubai', h.tx('m1'));
    await h.svc.record('t1', 'Asia/Dubai', h.tx('m2', { StockDirection: 'Expired', Quantity: -1, BuyingPrice: 3 }));
    await h.svc.record('t1', 'Asia/Dubai', h.tx('m3', { VoucherDate: '2026-12-04T06:00:00Z' })); // today: not yet
    await h.svc.record('t1', 'Asia/Dubai', h.tx('m4', { StockDirection: 'ReceivedVendor', Quantity: 10 })); // on the supplier bill
    expect(await h.svc.postClosedDays('t1', now)).toEqual({ posted: 1, days: 1 });
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0]).toMatchObject({ date: '2026-12-03', external_id: 'cl-inv-2026-12-03-1' });
    const byAccount: Record<string, number> = {};
    for (const l of h.posted[0].line_items) byAccount[l.account] = (byAccount[l.account] ?? 0) + l.amount;
    expect(byAccount).toEqual({ 'acc-cogs': 13, 'acc-inv': -13 }); // 2 × 5 used + 1 × 3 expired (no adjustment account: COGS)
    expect(await h.svc.postClosedDays('t1', now)).toEqual({ posted: 0, days: 0 });
    // Re-reading the same movement changes nothing.
    await h.svc.record('t1', 'Asia/Dubai', h.tx('m1'));
    expect(await h.svc.postClosedDays('t1', now)).toEqual({ posted: 0, days: 0 });
  });

  it('posts a correction for a movement changed or deleted after its day was posted', async () => {
    const h = harness();
    await h.svc.record('t1', 'Asia/Dubai', h.tx('m1'));
    await h.svc.postClosedDays('t1', now);
    await h.svc.record('t1', 'Asia/Dubai', h.tx('m1', { Quantity: -3 })); // 15 instead of 10
    await h.svc.postClosedDays('t1', now);
    expect(h.posted[1]).toMatchObject({ external_id: 'cl-inv-2026-12-03-2', reference: 'Clinicea stock 2026-12-03 (correction 1)' });
    expect(h.posted[1].line_items.find((l) => l.account === 'acc-cogs')!.amount).toBe(5);
    await h.svc.record('t1', 'Asia/Dubai', h.tx('m1', { Quantity: -3, IsDeleted: true }));
    await h.svc.postClosedDays('t1', now);
    expect(h.posted[2].line_items.find((l) => l.account === 'acc-cogs')!.amount).toBe(-15);
    expect(h.journals.map((j) => j.totals['COGS|c1'])).toEqual([1000, 500, -1500]);
  });

  it('moves the cost when a movement is re-dated to another day', async () => {
    const h = harness();
    await h.svc.record('t1', 'Asia/Dubai', h.tx('m1'));
    await h.svc.postClosedDays('t1', now);
    await h.svc.record('t1', 'Asia/Dubai', h.tx('m1', { VoucherDate: '2026-12-02T06:00:00Z' }));
    await h.svc.postClosedDays('t1', now);
    const net = (day: string) => h.journals.filter((j) => j.day.toISOString().startsWith(day)).reduce((s, j) => s + (j.totals['COGS|c1'] ?? 0), 0);
    expect(net('2026-12-03')).toBe(0);
    expect(net('2026-12-02')).toBe(1000);
  });

  it('finishes an interrupted post with the same amounts, without posting twice', async () => {
    const h = harness();
    await h.svc.record('t1', 'Asia/Dubai', h.tx('m1'));
    h.failNext();
    await expect(h.svc.postClosedDays('t1', now)).rejects.toThrow(/network/);
    expect(h.journals).toEqual([expect.objectContaining({ seq: 1, wafeqId: '', totals: { 'COGS|c1': 1000 } })]);
    // Meanwhile the movement changes; the retry still records exactly what Wafeq accepted, then corrects.
    await h.svc.record('t1', 'Asia/Dubai', h.tx('m1', { Quantity: -4 }));
    await h.svc.postClosedDays('t1', now);
    await h.svc.postClosedDays('t1', now);
    expect(h.posted.map((p) => p.external_id)).toEqual(['cl-inv-2026-12-03-1', 'cl-inv-2026-12-03-2']);
    expect(h.journals.map((j) => [j.seq, j.wafeqId !== '', j.totals['COGS|c1']])).toEqual([
      [1, true, 1000],
      [2, true, 1000],
    ]);
  });

  it('does not post days before the sync start date', async () => {
    const h = harness();
    await h.svc.record('t1', 'Asia/Dubai', h.tx('m1', { VoucherDate: '2026-11-20T06:00:00Z' }));
    expect(await h.svc.postClosedDays('t1', now)).toEqual({ posted: 0, days: 0 });
  });
});
