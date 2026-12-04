process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
process.env.JWT_SECRET = 'x'.repeat(40);
process.env.DATABASE_URL = 'mysql://u:p@localhost:3306/db';

import { CryptoService } from '../../src/common/crypto.service';
import { SyncError } from '../../src/common/errors';
import { fmt, inclusiveTaxFils, toFils } from '../../src/common/money';
import { redact } from '../../src/common/redact';
import type { CliniceaBill } from '../../src/integrations/clinicea.types';
import { billFinancialHash, billParty, classifyBill, classifyPayment, localDate } from '../../src/sync/classify';
import { buildLines, checkTotals, cleanEmail, cleanPhone, MappingSet, paymentAccount } from '../../src/sync/transform';
import { parse } from '../../src/webhooks/webhooks.service';

const mappings: MappingSet = {
  clinics: [
    { cliniceaClinicId: 'c1', clinicName: 'Dubai', wafeqCostCenterId: 'cc1', wafeqBranchId: 'br1', enabled: true },
    { cliniceaClinicId: 'c2', clinicName: 'Sharjah', wafeqCostCenterId: null, wafeqBranchId: null, enabled: true },
  ],
  taxes: [{ cliniceaTaxId: 't5', cliniceaName: 'VAT 5%', ratePercent: 5, wafeqTaxRateId: 'w5' }],
  income: [
    { itemType: '*', itemCategory: '*', wafeqAccountId: 'acc-default' },
    { itemType: 'Inventory', itemCategory: '*', wafeqAccountId: 'acc-pharmacy' },
    { itemType: 'Service', itemCategory: 'Laser', wafeqAccountId: 'acc-laser' },
  ],
  paymentModes: [{ paymentMode: 'Cash', wafeqAccountId: 'acc-cash' }],
};

function bill(over: Partial<CliniceaBill> = {}): CliniceaBill {
  return {
    ID: 'b1',
    InvoiceNo: 'INV-1',
    BillDate: '2026-12-01T10:00:00',
    OrganisationID: 'c1',
    BillToType: 'Patient',
    BillToID: 'p1',
    BillForID: 'p1',
    BillForName: 'Aisha',
    BillTotal: 315,
    BillItems: [
      { ItemName: 'Consultation', Quantity: 1, TotalAmount: 210, TaxID: 't5', TaxRate: 5, TaxAmount: 10, ItemType: 'Service', ItemCategory: 'Consultation' },
      { ItemName: 'Laser session', Quantity: 1, TotalAmount: 105, TaxID: 't5', TaxRate: 5, TaxAmount: 5, ItemType: 'Service', ItemCategory: 'Laser' },
    ],
    ...over,
  };
}

describe('money', () => {
  it('converts to fils without float drift', () => {
    expect(toFils(1.005)).toBe(101);
    expect(toFils('33.33')).toBe(3333);
    expect(toFils(-10.555)).toBe(-1056);
    expect(fmt(3333 * 3)).toBe('99.99');
  });
  it('computes inclusive VAT like Wafeq (per line, half up)', () => {
    expect(inclusiveTaxFils(21000, 5)).toBe(1000);
    expect(inclusiveTaxFils(10000, 5)).toBe(476);
    expect(inclusiveTaxFils(10000, 0)).toBe(0);
  });
});

describe('classifyBill', () => {
  it.each([
    [{}, 'INVOICE'],
    [{ IsBillProforma: true }, 'NOT_FINANCIAL'],
    [{ BillType: 'Quotation' }, 'NOT_FINANCIAL'],
    [{ BillStatus: 'Cancelled' }, 'CANCELLED'],
    [{ BillStatus: 'Exchanged' }, 'EXCHANGED'],
    [{ BillType: 'Sale Return', BillParentID: 'b0' }, 'RETURN'],
    [{ BillTotal: -50, BillParentID: 'b0' }, 'RETURN'],
    [{ IsDeleted: true }, 'DELETED'],
    [{ DataStatus: 3 }, 'DELETED'],
  ])('%j -> %s', (over, kind) => {
    expect(classifyBill(bill(over as Partial<CliniceaBill>))).toBe(kind);
  });

  it('classifies payments', () => {
    expect(classifyPayment({ ID: '1', PaymentType: 'Payment', PaymentPaidAmt: 10 })).toBe('PAYMENT');
    expect(classifyPayment({ ID: '1', PaymentType: 'IssueRefund', PaymentPaidAmt: 10 })).toBe('REFUND');
    expect(classifyPayment({ ID: '1', PaymentType: 'Cancelled' })).toBe('VOID');
    expect(classifyPayment({ ID: '1', IsDeleted: true })).toBe('VOID');
  });

  it('works out who is billed', () => {
    expect(billParty(bill())).toEqual({ kind: 'PATIENT', id: 'p1', name: 'Aisha' });
    expect(billParty(bill({ BillToType: 'Corporate', BillToID: 'axa', BillToName: 'AXA' }))).toEqual({ kind: 'CORPORATE', id: 'axa', name: 'AXA' });
  });

  it('ignores payment status in the financial hash', () => {
    expect(billFinancialHash(bill({ BillPaid: 100, BillDue: 215, BillStatus: 'Partially Paid' }))).toBe(billFinancialHash(bill()));
    expect(billFinancialHash(bill({ BillTotal: 316 }))).not.toBe(billFinancialHash(bill()));
  });

  it('reads clinic-local dates', () => {
    expect(localDate('2026-12-01T23:30:00', 'Asia/Dubai')).toBe('2026-12-01');
    expect(localDate('2026-12-01T21:30:00Z', 'Asia/Dubai')).toBe('2026-12-02');
  });
});

describe('buildLines', () => {
  it('maps items to tax-inclusive lines with accounts, tax and cost centre', () => {
    const r = buildLines(bill(), mappings);
    expect(r.totalFils).toBe(31500);
    expect(r.taxFils).toBe(1500);
    expect(r.branch).toBe('br1');
    expect(r.lines[0]).toMatchObject({ description: 'Consultation', quantity: 1, unit_amount: 210, account: 'acc-default', tax_rate: 'w5', cost_center: 'cc1' });
    expect(r.lines[1].account).toBe('acc-laser');
  });

  it('keeps totals exact when the unit price does not divide (3 x 33.33 = 100.00)', () => {
    const r = buildLines(bill({ BillTotal: 100, BillItems: [{ ItemName: 'Cream', Quantity: 3, TotalAmount: 100, TaxID: 't5', TaxRate: 5, TaxAmount: 4.76, ItemType: 'Inventory' }] }), mappings);
    expect(r.lines[0]).toMatchObject({ description: 'Cream × 3', quantity: 1, unit_amount: 100, account: 'acc-pharmacy' });
    expect(r.totalFils).toBe(10000);
  });

  it('keeps quantity when it divides exactly', () => {
    const r = buildLines(bill({ BillTotal: 60, BillItems: [{ ItemName: 'Syringe', Quantity: 3, TotalAmount: 60, TaxID: 't5', TaxRate: 5, TaxAmount: 2.86 }] }), mappings);
    expect(r.lines[0]).toMatchObject({ quantity: 3, unit_amount: 20 });
  });

  it('rejects unmapped tax, mismatched rate, unmapped clinic, missing cost centre', () => {
    const codeOf = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return (e as SyncError).code;
      }
      return 'no error';
    };
    expect(codeOf(() => buildLines(bill({ BillItems: [{ ItemName: 'X', TotalAmount: 315, TaxID: 'other', TaxRate: 5, TaxAmount: 15 }] }), mappings))).toBe('TAX_NOT_MAPPED');
    expect(codeOf(() => buildLines(bill({ BillItems: [{ ItemName: 'X', TotalAmount: 315, TaxID: 't5', TaxRate: 15, TaxAmount: 41.09 }] }), mappings))).toBe('TAX_RATE_MISMATCH');
    expect(codeOf(() => buildLines(bill({ OrganisationID: 'nope' }), mappings))).toBe('CLINIC_NOT_MAPPED');
    expect(codeOf(() => buildLines(bill({ OrganisationID: 'c2' }), mappings))).toBe('COST_CENTER_NOT_MAPPED');
    expect(codeOf(() => buildLines(bill({ BillTotal: 300 }), mappings))).toBe('ITEMS_DONT_ADD_UP');
    expect(codeOf(() => buildLines(bill({ BillItems: [] }), mappings))).toBe('NO_ITEMS');
  });

  it('treats untaxed items without a tax ID as no tax', () => {
    const r = buildLines(bill({ BillTotal: 50, BillItems: [{ ItemName: 'Exempt item', TotalAmount: 50, TaxRate: 0, TaxAmount: 0 }] }), mappings);
    expect(r.lines[0].tax_rate).toBeNull();
  });

  it('compares Wafeq totals with Clinicea within tolerance', () => {
    expect(checkTotals({ totalFils: 31500, taxFils: 1500 }, { amount: 315, tax_amount: 15 }, 1).ok).toBe(true);
    expect(checkTotals({ totalFils: 31500, taxFils: 1500 }, { amount: 315, tax_amount: 15.02 }, 1).ok).toBe(false);
  });

  it('maps payment modes case-insensitively and fails on unknown modes', () => {
    expect(paymentAccount(mappings, 'cash')).toBe('acc-cash');
    expect(() => paymentAccount(mappings, 'Crypto')).toThrow(SyncError);
  });

  it('cleans contact details', () => {
    expect(cleanEmail(' a@b.co ')).toBe('a@b.co');
    expect(cleanEmail('not-an-email')).toBeUndefined();
    expect(cleanPhone('050 123 4567')).toBe('+971501234567');
    expect(cleanPhone('00971501234567')).toBe('+971501234567');
    expect(cleanPhone('abc')).toBeUndefined();
  });
});

describe('security helpers', () => {
  const c = new CryptoService();
  it('encrypts and decrypts credentials', () => {
    const enc = c.encrypt('secret-key-123');
    expect(enc).not.toContain('secret');
    expect(c.decrypt(enc)).toBe('secret-key-123');
  });
  it('makes deterministic UUID v4-shaped idempotency keys', () => {
    const a = c.idempotencyKey('t1', 'create-invoice', 'b1');
    expect(a).toBe(c.idempotencyKey('t1', 'create-invoice', 'b1'));
    expect(a).not.toBe(c.idempotencyKey('t2', 'create-invoice', 'b1'));
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
  it('redacts secrets', () => {
    expect(redact({ apiKey: 'x', nested: { Authorization: 'Api-Key abc' }, note: 'Bearer abc.def' })).toEqual({ apiKey: '[REDACTED]', nested: { Authorization: '[REDACTED]' }, note: 'Bearer [REDACTED]' });
  });
});

describe('webhook parsing', () => {
  it('uses the ?event hint', () => {
    expect(parse('bill.delete', { ID: 'b1' })).toMatchObject({ module: 'bill', operation: 'delete', id: 'b1' });
  });
  it('recognises payloads without a hint', () => {
    expect(parse(undefined, { ID: 'p1', PaymentReceiptNo: 'R1', BillPay: [{ BillingID: 'b1' }] })).toMatchObject({ module: 'payment', id: 'p1', billIds: ['b1'] });
    expect(parse(undefined, { ID: 'b1', InvoiceNo: 'INV', DataStatus: 2 })).toMatchObject({ module: 'bill', operation: 'edit' });
    expect(parse(undefined, { Foo: 1 }).module).toBe('other');
  });
});
