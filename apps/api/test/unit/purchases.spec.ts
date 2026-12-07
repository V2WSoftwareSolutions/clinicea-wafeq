process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
process.env.JWT_SECRET = 'x'.repeat(40);
process.env.DATABASE_URL = 'mysql://u:p@localhost:3306/db';

/** Purchase-side rules, using the vouchers the live Clinicea sandbox produced on 2026-12-02. */
import type { CliniceaVoucher } from '../../src/integrations/clinicea.types';
import { buildPurchaseLines, classifyVoucher, expenseAccount, isPaid, PurchaseMappings, purchaseTax, voucherClinic, voucherHash, voucherVendor } from '../../src/sync/purchases';

const CLINIC = 'f4d5821c';
const VENDOR = '35c32c91';
const NOT_PAID = '0001-01-01T00:00:00Z';

const manualExpense: CliniceaVoucher = { ID: 'v1', InvoiceNo: '1', VoucherType: 'Expense', VoucherDate: '2026-12-02T18:22:00Z', PaymentDate: '2026-12-02T18:22:00Z', Amount: -210, AccountHead: 'Stock', PaymentMode: 'Cash', TaxName: 'VAT - 5%', ClinicID: CLINIC };
const stockVoucher: CliniceaVoucher = { ID: 'v2', InvoiceNo: '2', ReferenceNo: '1', VoucherType: 'Expense', VoucherDate: '2026-12-02T18:23:00Z', PaymentDate: NOT_PAID, Amount: -210, AccountHead: 'Stock', ClinicID: CLINIC, SuppliedBy: 'Vendor', SuppliedByID: VENDOR, SuppliedByName: 'Test Supplier ClinicSync', SuppliedTo: 'Clinic', SuppliedToID: CLINIC, LinkType: 'ReceivedStock', LinkTypeID: 'r1', LinkTypeNo: '1' };
const returnVoucher: CliniceaVoucher = { ID: 'v3', InvoiceNo: 'ADS/2026/1', VoucherType: 'Income', VoucherDate: '2026-12-02T18:30:00Z', PaymentDate: NOT_PAID, Amount: -42, AccountHead: 'Stock', SuppliedBy: 'Clinic', SuppliedByID: CLINIC, SuppliedTo: 'Vendor', SuppliedToID: VENDOR, SuppliedToName: 'Test Supplier ClinicSync', LinkType: 'DebitNote', LinkTypeID: 'ret1', LinkTypeNo: '1' };

const m: PurchaseMappings = {
  expenseAccounts: [
    { accountHead: '*', wafeqAccountId: 'acc-general' },
    { accountHead: 'Stock', wafeqAccountId: 'acc-stock' },
  ],
  purchaseTaxes: [{ cliniceaTaxKey: '*', ratePercent: 5, wafeqTaxRateId: 'tax-in-5' }],
};

describe('classifyVoucher (live shapes)', () => {
  it('a paid manual expense is an EXPENSE', () => expect(classifyVoucher(manualExpense)).toBe('EXPENSE'));
  it('stock received from a vendor is a STOCK_BILL', () => expect(classifyVoucher(stockVoucher)).toBe('STOCK_BILL'));
  it('a return to a vendor (Income + DebitNote) is a SUPPLIER_RETURN', () => expect(classifyVoucher(returnVoucher)).toBe('SUPPLIER_RETURN'));
  it('an unpaid expense owed to a vendor is a SUPPLIER_BILL', () =>
    expect(classifyVoucher({ ...manualExpense, PaymentDate: NOT_PAID, SuppliedBy: 'Vendor', SuppliedByID: VENDOR })).toBe('SUPPLIER_BILL'));
  it('other income is not synced', () => expect(classifyVoucher({ ...manualExpense, VoucherType: 'Income', Amount: 500 })).toBe('OTHER_INCOME'));
  it('a deleted voucher is DELETED whatever its type', () => expect(classifyVoucher({ ...stockVoucher, IsDeleted: true })).toBe('DELETED'));
  it('"0001-01-01" means not paid', () => {
    expect(isPaid(stockVoucher)).toBe(false);
    expect(isPaid(manualExpense)).toBe(true);
  });
});

describe('vendor, clinic and change detection', () => {
  it('the vendor is the supplier for purchases and the receiver for returns', () => {
    expect(voucherVendor(stockVoucher, 'STOCK_BILL')).toEqual({ id: VENDOR, name: 'Test Supplier ClinicSync' });
    expect(voucherVendor(returnVoucher, 'SUPPLIER_RETURN')).toEqual({ id: VENDOR, name: 'Test Supplier ClinicSync' });
  });
  it('a return without ClinicID belongs to the clinic that sent the stock', () => expect(voucherClinic(returnVoucher, 'SUPPLIER_RETURN')).toBe(CLINIC));
  it('paying a voucher changes its hash (so the bill payment is picked up)', () =>
    expect(voucherHash({ ...stockVoucher, PaymentDate: '2026-12-05T10:00:00Z', PaymentMode: 'Cash' })).not.toBe(voucherHash(stockVoucher)));
});

describe('accounts and tax', () => {
  it('maps the expense head, falling back to the default', () => {
    expect(expenseAccount(m, 'Stock')).toBe('acc-stock');
    expect(expenseAccount(m, 'Rent')).toBe('acc-general');
    expect(() => expenseAccount({ ...m, expenseAccounts: [] }, 'Rent')).toThrow(/no Wafeq account/);
  });
  it('a manual expense uses its named tax (default rate when not mapped by name)', () => {
    expect(purchaseTax(m, manualExpense, 'EXPENSE')).toEqual({ id: 'tax-in-5', ratePercent: 5 });
  });
  it('an expense without VAT uses the "No VAT" mapping; Wafeq rejects tax_rate null (Voucher 9, live 2026-12-04)', () => {
    expect(() => purchaseTax(m, { ...manualExpense, TaxName: '' }, 'EXPENSE')).toThrow(expect.objectContaining({ code: 'NO_VAT_RATE_NOT_MAPPED', errorClass: 'CONFIGURATION' }));
    const withNone = { ...m, purchaseTaxes: [...m.purchaseTaxes, { cliniceaTaxKey: 'none', ratePercent: 0, wafeqTaxRateId: 'tax-in-0' }] };
    expect(purchaseTax(withNone, { ...manualExpense, TaxName: '' }, 'EXPENSE')).toEqual({ id: 'tax-in-0', ratePercent: 0 });
  });
  it('stock vouchers carry no tax name, so they use the default purchase rate', () => expect(purchaseTax(m, stockVoucher, 'STOCK_BILL')).toEqual({ id: 'tax-in-5', ratePercent: 5 }));
});

describe('buildPurchaseLines', () => {
  const base = { account: 'acc-stock', costCenter: 'cc1', tax: { id: 'tax-in-5', ratePercent: 5 }, fallbackDescription: 'Stock received' };

  it('itemises the receive when 10 x 20 + 5% VAT equals the voucher total of 210', () => {
    const r = buildPurchaseLines({ ...base, totalFils: 21000, txs: [{ InventoryName: 'Test Gloves ClinicSync', BatchNo: 'TEST-B1', Quantity: 10, BuyingPrice: 20 }] });
    expect(r.source).toBe('items');
    expect(r.taxAmountType).toBe('TAX_EXCLUSIVE');
    expect(r.lines).toEqual([{ description: 'Test Gloves ClinicSync (batch TEST-B1)', quantity: 10, unit_amount: 20, account: 'acc-stock', tax_rate: 'tax-in-5', cost_center: 'cc1' }]);
  });

  it('itemises a return (negative quantity) as positive lines: 2 x 20 + VAT = 42', () => {
    const r = buildPurchaseLines({ ...base, totalFils: 4200, txs: [{ InventoryName: 'Test Gloves ClinicSync', Quantity: -2, BuyingPrice: 20 }] });
    expect(r.source).toBe('items');
    expect(r.lines[0]).toMatchObject({ quantity: 2, unit_amount: 20, tax_rate: 'tax-in-5' });
  });

  it('uses no VAT when the items add up without it', () => {
    const r = buildPurchaseLines({ ...base, totalFils: 20000, txs: [{ InventoryName: 'Gloves', Quantity: 10, BuyingPrice: 20 }] });
    expect(r.source).toBe('items');
    expect(r.lines[0].tax_rate).toBeNull();
  });

  it('falls back to one VAT-inclusive line for the voucher total when items do not add up (freight, rounding, missing prices)', () => {
    const r = buildPurchaseLines({ ...base, totalFils: 23100, txs: [{ InventoryName: 'Gloves', Quantity: 10, BuyingPrice: 20 }] });
    expect(r.source).toBe('single');
    expect(r.taxAmountType).toBe('TAX_INCLUSIVE');
    expect(r.lines).toEqual([{ description: 'Stock received', quantity: 1, unit_amount: 231, account: 'acc-stock', tax_rate: 'tax-in-5', cost_center: 'cc1' }]);
  });

  it('falls back when there are no stock movements at all', () => {
    expect(buildPurchaseLines({ ...base, totalFils: 21000, txs: [] }).source).toBe('single');
    expect(buildPurchaseLines({ ...base, totalFils: 21000, txs: [{ InventoryName: 'x', Quantity: 10 }] }).source).toBe('single');
  });
});
