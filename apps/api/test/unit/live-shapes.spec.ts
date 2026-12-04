process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
process.env.JWT_SECRET = 'x'.repeat(40);
process.env.DATABASE_URL = 'mysql://u:p@localhost:3306/db';

/**
 * Shapes seen on the live Clinicea and Wafeq APIs during the first end-to-end test (2026-12-02),
 * which the published schemas did not show.
 */
import { CLINICEA_PAGE_SIZE, cliniceaTaxKey } from '../../src/integrations/clinicea.client';
import { classifyBill as classifyLive } from '../../src/sync/classify';
import { netBillItems } from '../../src/sync/transform';
import type { CliniceaBill } from '../../src/integrations/clinicea.types';
import { asPercent } from '../../src/mapping/mapping.rules';
import { classifyBill, isTimezone, snapshotDates } from '../../src/sync/classify';
import { buildLines, MappingSet } from '../../src/sync/transform';

const mappings: MappingSet = {
  clinics: [{ cliniceaClinicId: 'org1', clinicName: 'Sandbox', wafeqCostCenterId: 'cc1', wafeqBranchId: null, enabled: true }],
  taxes: [{ cliniceaTaxId: 'name:VAT - 5%', cliniceaName: 'VAT - 5%', ratePercent: 5, wafeqTaxRateId: 'w5' }],
  income: [{ itemType: '*', itemCategory: '*', wafeqAccountId: 'acc-sales' }],
  paymentModes: [{ paymentMode: 'Cash', wafeqAccountId: 'acc-cash' }],
};

/** Live bill INV/ADS/2026/1: line prices exclude VAT, TotalAmount includes it, TaxID is null. */
const liveBill = (over: Partial<CliniceaBill> = {}): CliniceaBill => ({
  ID: 'd9e4',
  InvoiceNo: 'INV/ADS/2026/1',
  BillType: 'NewBill',
  BillStatus: 'Part Paid',
  BillTotal: 3675,
  OrganisationID: 'org1',
  BillItems: [{ ItemName: 'Excessive sweating', ItemType: 'Service', ItemCategory: '', SellingPrice: 3500, Quantity: 1, TaxID: null as unknown as undefined, TaxName: 'VAT - 5%', TaxRate: 5, TaxAmount: 175, TotalAmount: 3675 }],
  ...over,
});

describe('live Clinicea shapes', () => {
  it('getChanges pages are exactly 10 rows (400 below or above)', () => {
    expect(CLINICEA_PAGE_SIZE).toBe(10);
  });

  it('identifies a tax by name when TaxID is null', () => {
    expect(cliniceaTaxKey({ TaxID: null as unknown as undefined, TaxName: ' VAT - 5% ' })).toBe('name:VAT - 5%');
    expect(cliniceaTaxKey({ TaxID: 't5', TaxName: 'VAT - 5%' })).toBe('t5');
    expect(cliniceaTaxKey({})).toBeUndefined();
  });

  it('books a taxed line whose TaxID is null, VAT-inclusive, matching the bill total', () => {
    const built = buildLines(liveBill(), mappings);
    expect(built.lines).toHaveLength(1);
    expect(built.lines[0]).toMatchObject({ unit_amount: 3675, quantity: 1, tax_rate: 'w5', account: 'acc-sales', cost_center: 'cc1' });
    expect(built.totalFils).toBe(367500);
    expect(built.taxFils).toBe(17500);
  });

  it('treats a cancelled bill as CANCELLED and its negative Adjustment bill as CANCELLED, never as a return', () => {
    expect(classifyBill(liveBill({ BillType: 'Cancelled', BillStatus: 'Cancelled' }))).toBe('CANCELLED');
    const adjustment = liveBill({ InvoiceNo: 'INV/ADS/2026/2', BillType: 'Adjustment', BillStatus: 'Cancelled', BillTotal: -3675, BillParentInvoiceNo: 'INV/ADS/2026/1' });
    expect(classifyBill(adjustment)).toBe('CANCELLED');
    // Even if Clinicea reported another status, the adjustment must not become a credit note of its own.
    expect(classifyBill({ ...adjustment, BillStatus: 'Closed' })).toBe('CANCELLED');
  });

  it('a write-off adjustment (live INV/ADS/2026/4) is a WRITE_OFF, its original stays an INVOICE', () => {
    const adj = liveBill({ InvoiceNo: 'INV/ADS/2026/4', BillType: 'Adjustment', BillStatus: 'Written-Off', BillTotal: -2650, BillParentInvoiceNo: 'INV/ADS/2026/3', AdjustmentReason: 'Adjustment for Writing-Off INV/ADS/2026/3' });
    expect(classifyBill(adj)).toBe('WRITE_OFF');
    expect(classifyBill(liveBill({ InvoiceNo: 'INV/ADS/2026/3', BillType: 'WrittenOff', BillStatus: 'Written-Off', BillTotal: 3650 }))).toBe('INVOICE');
    // A cancellation adjustment is still never booked on its own.
    expect(classifyBill(liveBill({ BillType: 'Adjustment', BillStatus: 'Cancelled', BillTotal: -3675, AdjustmentReason: 'Adjustment for Cancelling INV/ADS/2026/1' }))).toBe('CANCELLED');
  });

  it('a written-off amount is credited with the VAT Clinicea reversed (2,650 incl. 126.19)', () => {
    const adj = liveBill({ BillType: 'Adjustment', BillStatus: 'Written-Off', BillTotal: -2650, BillItems: [{ ItemName: 'Written-Off: Excessive sweating', ItemType: 'Service', SellingPrice: 2523.81, Quantity: 1, TaxID: null as unknown as undefined, TaxName: 'VAT - 5%', TaxRate: 5, TaxAmount: -126.191, TotalAmount: -2650 }] });
    const built = buildLines(adj, mappings);
    expect(built.totalFils).toBe(265000);
    expect(built.taxFils).toBe(12619);
    expect(built.lines[0]).toMatchObject({ unit_amount: 2650, tax_rate: 'w5' });
  });

  it('a normal part-paid bill is an INVOICE', () => {
    expect(classifyBill(liveBill())).toBe('INVOICE');
  });
});

describe('live Wafeq shapes', () => {
  it('shows tax rates as percent whether Wafeq sends a fraction or a percent', () => {
    expect(asPercent('0.05')).toBe(5);
    expect(asPercent(0.05)).toBe(5);
    expect(asPercent(5)).toBe(5);
    expect(asPercent(0)).toBe(0);
    expect(asPercent(null)).toBe(0);
  });
});

describe('clinic days from UTC timestamps', () => {
  // The live API sends "...Z" times; the sandbox clinic runs in India time.
  const day = (d: Date | null) => d?.toISOString().slice(0, 10);

  it('a bill at 19:03 UTC is the next day in India but the same day in Dubai', () => {
    const bill = { BillDate: '2026-12-02T19:03:00Z', ModifiedDatetime: '2026-12-02T19:04:07.98Z' };
    expect(day(snapshotDates('BILL', 'INVOICE', bill, 'Asia/Kolkata').docDate)).toBe('2026-12-03');
    expect(day(snapshotDates('BILL', 'INVOICE', bill, 'Asia/Dubai').docDate)).toBe('2026-12-02');
    expect(snapshotDates('BILL', 'INVOICE', bill, 'Asia/Kolkata').reversalDate).toBeNull();
    expect(day(snapshotDates('BILL', 'CANCELLED', bill, 'Asia/Kolkata').reversalDate)).toBe('2026-12-03');
  });

  it('a voucher carries its payment day only when paid and owed to a supplier', () => {
    const paid = { VoucherDate: '2026-12-01T18:37:00Z', PaymentDate: '2026-12-02T18:40:00Z' };
    expect(day(snapshotDates('VOUCHER', 'STOCK_BILL', paid, 'Asia/Kolkata').docDate)).toBe('2026-12-02');
    expect(day(snapshotDates('VOUCHER', 'STOCK_BILL', paid, 'Asia/Kolkata').reversalDate)).toBe('2026-12-03');
    expect(snapshotDates('VOUCHER', 'EXPENSE', paid, 'Asia/Kolkata').reversalDate).toBeNull();
    expect(snapshotDates('VOUCHER', 'STOCK_BILL', { ...paid, PaymentDate: '0001-01-01T00:00:00Z' }, 'Asia/Kolkata').reversalDate).toBeNull();
  });

  it('times without an offset are already clinic time', () => {
    expect(day(snapshotDates('PAYMENT', 'PAYMENT', { PaymentDate: '2026-12-02T23:30:00' }, 'Asia/Kolkata').docDate)).toBe('2026-12-02');
  });

  it('only real IANA zones are accepted', () => {
    expect(isTimezone('Asia/Kolkata')).toBe(true);
    expect(isTimezone('UTC')).toBe(true);
    expect(isTimezone('Mars/Olympus')).toBe(false);
    expect(isTimezone('IST')).toBe(false);
  });
});

describe('exchange, as Clinicea recorded it on 2026-12-04', () => {
  const gloves = { ItemID: 'g', ItemName: 'Test Gloves ClinicSync', BatchNo: '', SellingPrice: 30, TaxName: 'VAT', TaxRate: 5 };
  it('the exchanged original is an exchange, not a cancellation; its negative twin stays an adjustment', () => {
    expect(classifyLive({ ID: '7', BillType: 'Exchanged', BillStatus: 'Cancelled', BillTotal: 3706.5 })).toBe('EXCHANGED');
    expect(classifyLive({ ID: '8', BillType: 'Exchanged', BillStatus: 'Cancelled', BillTotal: -3706.5, BillParentInvoiceNo: 'INV/ADS/2026/7' })).toBe('CANCELLED');
  });
  it('the new bill repeats the returned item as -1 and +1: they cancel out', () => {
    const items = netBillItems([
      { ...gloves, Quantity: -1, TotalAmount: -31.5, TaxAmount: -1.5 },
      { ...gloves, Quantity: 1, TotalAmount: 31.5, TaxAmount: 1.5 },
      { ItemID: 's', ItemName: 'Excessive sweating', Quantity: 1, SellingPrice: 3500, TotalAmount: 3675, TaxAmount: 175, TaxName: 'VAT - 5%', TaxRate: 5 },
    ]);
    expect(items.map((i) => [i.ItemName, i.Quantity, i.TotalAmount])).toEqual([['Excessive sweating', 1, 3675]]);
  });
  it('a sale and a refund line left in one bill is refused rather than guessed', () => {
    expect(() => netBillItems([{ ...gloves, Quantity: -1, TotalAmount: -31.5 }, { ItemID: 's', ItemName: 'X', Quantity: 1, SellingPrice: 10, TotalAmount: 10 }])).toThrow(/positive and negative/);
  });
});

describe('reconciliation VAT of an exchange bill (live, 2026-12-04)', () => {
  it('sums VAT with signs: the -1/+1 returned item adds nothing', () => {
    const { billTaxTotal } = require('../../src/sync/engine/links');
    expect(billTaxTotal({ BillItems: [{ TaxAmount: -1.5 }, { TaxAmount: 1.5 }, { TaxAmount: 175 }] })).toBe(175);
    expect(billTaxTotal({ BillItems: [{ TaxAmount: -1.5 }, { TaxAmount: -175 }] })).toBe(176.5); // a return bill
  });
});

describe('overpayment, as found in the regression run of 2026-12-04', () => {
  const { splitReceipt } = require('../../src/sync/classify');
  it('500 received for a 475 balance: 475 to the invoice, 25 kept as a customer advance', () => {
    expect(splitReceipt(50000, 47500)).toEqual({ invoiceFils: 47500, advanceFils: 2500 });
  });
  it('an exact payment has no advance; a deposit before any bill is all advance', () => {
    expect(splitReceipt(100000, 100000)).toEqual({ invoiceFils: 100000, advanceFils: 0 });
    expect(splitReceipt(30000, 0)).toEqual({ invoiceFils: 0, advanceFils: 30000 });
  });
});
