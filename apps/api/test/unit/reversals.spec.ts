/* Taking invoices back: never twice, never more than was invoiced or is unpaid, never silently dropped. */
import { SyncError } from '../../src/common/errors';
import { ReversalSync } from '../../src/sync/engine/reversals';
import type { SyncContext } from '../../src/sync/sync-context';

let builtFils = 0;
jest.mock('../../src/sync/transform', () => ({ buildLines: () => ({ totalFils: builtFils, taxFils: 0, lines: [] }) }));

type Link = { id: string; wafeqId: string; wafeqStatus?: string | null; reference?: string | null };

function setup(links: Record<string, Link>, invoice: { amount: number; balance: number; credit_notes?: { credit_note: string; amount: number }[] }) {
  const issued: string[] = [];
  const store = {
    get: async (_ctx: unknown, type: string, id: string) => links[`${type}:${id}`] ?? null,
    findCancellation: async (_ctx: unknown, billId: string) => links[`CREDIT_NOTE:${billId}:cancel`] ?? links[`CREDIT_NOTE:${billId}:exchange`] ?? null,
    markBillDeleted: async () => undefined,
    snapshotRaw: async () => ({ ID: 'b1', InvoiceNo: 'INV/1' }),
    billIdByNumber: async () => null,
  };
  const credits = {
    issue: async (_c: unknown, _i: unknown, _b: unknown, reason: string) => (issued.push(reason), { id: 'l', cnId: 'cn', number: 'CN-1' }),
    apply: async () => undefined,
  };
  const r = new ReversalSync(store as never, credits as never, {} as never);
  const ctx = {
    tenantId: 't',
    timezone: 'Asia/Dubai',
    settings: { writeOffAccountId: 'acc' },
    wafeq: { getInvoice: async () => ({ id: 'inv', invoice_number: 'INV-1', status: 'AUTHORIZED', line_items: [], tax_amount: 0, ...invoice }) },
    steps: [],
    warnings: [],
  } as unknown as SyncContext;
  return { r, ctx, issued };
}

const codeOf = (p: Promise<unknown>) => p.then(() => null, (e: SyncError) => e.code);

describe('deleted bills', () => {
  it('a bill already reversed by its cancellation is not credited again when deleted', async () => {
    const { r, ctx, issued } = setup({ 'INVOICE:b1': { id: 'i', wafeqId: 'inv' }, 'CREDIT_NOTE:b1:cancel': { id: 'c', wafeqId: 'cn0', reference: 'CN-INV-1' } }, { amount: 1050, balance: 0 });
    const out = await r.runDeletedBill(ctx, 'b1', null);
    expect(out.status).toBe('SKIPPED');
    expect(issued).toEqual([]);
  });
  it('a deleted return still credited in Wafeq is flagged for a person, not dropped', async () => {
    const { r, ctx } = setup({ 'CREDIT_NOTE:b1': { id: 'c', wafeqId: 'cn1', reference: 'CN-RET-1' } }, { amount: 0, balance: 0 });
    expect(await codeOf(r.runDeletedBill(ctx, 'b1', null))).toBe('CREDIT_NOTE_SOURCE_DELETED');
  });
});

describe('returns and write-offs', () => {
  const bill = { ID: 'r1', InvoiceNo: 'RET/1', BillParentID: 'b1', BillDate: '2026-12-10T10:00:00' } as never;
  it('a return may not credit more than is left of the invoice after earlier credits', async () => {
    builtFils = 40000; // 400
    const { r, ctx } = setup({ 'INVOICE:b1': { id: 'i', wafeqId: 'inv' } }, { amount: 1000, balance: 0, credit_notes: [{ credit_note: 'cnA', amount: 700 }] });
    expect(await codeOf(r.returnBill(ctx, bill))).toBe('RETURN_EXCEEDS_INVOICE');
    builtFils = 30000; // 300: exactly what is left
    const ok = setup({ 'INVOICE:b1': { id: 'i', wafeqId: 'inv' } }, { amount: 1000, balance: 0, credit_notes: [{ credit_note: 'cnA', amount: 700 }] });
    expect((await ok.r.returnBill(ok.ctx, bill)).status).toBe('SUCCEEDED');
  });
  it('a write-off may not exceed what is still unpaid', async () => {
    builtFils = 50000; // 500
    const w = { ...(bill as object), InvoiceNo: 'WO/1' } as never;
    const { r, ctx } = setup({ 'INVOICE:b1': { id: 'i', wafeqId: 'inv' } }, { amount: 1000, balance: 200 });
    expect(await codeOf(r.writeOffBill(ctx, w))).toBe('WRITE_OFF_EXCEEDS_BALANCE');
    builtFils = 20000;
    const ok = setup({ 'INVOICE:b1': { id: 'i', wafeqId: 'inv' } }, { amount: 1000, balance: 200 });
    expect((await ok.r.writeOffBill(ok.ctx, w)).status).toBe('SUCCEEDED');
  });
});
