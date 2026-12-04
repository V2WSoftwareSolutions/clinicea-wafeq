process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
process.env.JWT_SECRET = 'x'.repeat(40);
process.env.DATABASE_URL = 'mysql://u:p@localhost:3306/db';

import type { CliniceaBill } from '../../src/integrations/clinicea.types';
import {
  asPercent,
  clinicsFromBills,
  cliniceaTaxRate,
  DEFAULT_PAYMENT_MODES,
  normaliseClinic,
  normaliseExpenseAccounts,
  normaliseIncome,
  normalisePurchaseTaxes,
  paymentModesFrom,
  purchaseAccountOptions,
  purchaseLookupsFrom,
  taxRateOption,
  taxesFromBills,
} from '../../src/mapping/mapping.rules';
import { buildLines, MappingSet, placeOfSupplyFor } from '../../src/sync/transform';

describe('country and place of supply', () => {
  it('defaults to Dubai only for UAE clinics', () => {
    expect(placeOfSupplyFor('AE', null)).toBe('DUBAI');
    expect(placeOfSupplyFor('AE', 'SHARJAH')).toBe('SHARJAH');
    expect(placeOfSupplyFor('SA', null)).toBeUndefined();
    expect(placeOfSupplyFor('SA', undefined)).toBeUndefined();
  });

  it('builds invoice lines without an emirate outside the UAE', () => {
    const m: MappingSet = {
      clinics: [{ cliniceaClinicId: 'c1', clinicName: 'Riyadh', wafeqCostCenterId: 'cc1', wafeqBranchId: null, placeOfSupply: null, enabled: true }],
      taxes: [{ cliniceaTaxId: 't15', cliniceaName: 'VAT 15%', ratePercent: 15, wafeqTaxRateId: 'w15' }],
      income: [{ itemType: '*', itemCategory: '*', wafeqAccountId: 'acc' }],
      paymentModes: [],
    };
    const bill: CliniceaBill = { ID: 'b1', InvoiceNo: 'INV-1', OrganisationID: 'c1', BillTotal: 115, BillItems: [{ ItemName: 'Consult', Quantity: 1, TotalAmount: 115, TaxID: 't15', TaxRate: 15, TaxAmount: 15 }] };
    expect(buildLines(bill, m, 'SA').placeOfSupply).toBeUndefined();
    expect(buildLines(bill, m).placeOfSupply).toBe('DUBAI'); // default country stays AE
  });
});

describe('mapping rules', () => {
  it('normalises clinic rows for the tenant country', () => {
    const row = { cliniceaClinicId: 'c1', clinicName: 'A', wafeqCostCenterId: '', wafeqBranchId: '', enabled: true };
    expect(normaliseClinic(row, 'AE')).toMatchObject({ wafeqCostCenterId: null, wafeqBranchId: null, placeOfSupply: 'DUBAI' });
    expect(normaliseClinic(row, 'SA')).toMatchObject({ placeOfSupply: null });
    expect(normaliseClinic({ ...row, placeOfSupply: 'AJMAN' }, 'AE').placeOfSupply).toBe('AJMAN');
  });

  it('treats blank keys as "any" and drops rows without a Wafeq target', () => {
    expect(normaliseIncome({ itemType: '', itemCategory: 'Laser', wafeqAccountId: 'a' })).toEqual({ itemType: '*', itemCategory: 'Laser', wafeqAccountId: 'a' });
    expect(normaliseExpenseAccounts([{ accountHead: '  Rent ', wafeqAccountId: 'a' }, { accountHead: ' ', wafeqAccountId: 'b' }, { accountHead: 'X', wafeqAccountId: '' }])).toEqual([
      { accountHead: 'Rent', wafeqAccountId: 'a' },
      { accountHead: '*', wafeqAccountId: 'b' },
    ]);
    expect(normalisePurchaseTaxes([{ cliniceaTaxKey: '', ratePercent: 5, wafeqTaxRateId: 'w' }, { cliniceaTaxKey: 'k', ratePercent: 5, wafeqTaxRateId: '' }])).toEqual([{ cliniceaTaxKey: '*', ratePercent: 5, wafeqTaxRateId: 'w' }]);
  });

  it('offers only posting expense accounts and stock-like asset accounts for purchases', () => {
    const opts = purchaseAccountOptions(
      [
        { id: 'e1', account_code: '5100', name_en: 'Rent', classification: 'EXPENSE' },
        { id: 'e0', account_code: '5', name_en: 'Expenses', classification: 'EXPENSE', is_posting: false },
      ],
      [
        { id: 'a1', account_code: '1300', name_en: 'Stock', classification: 'ASSET', account_type: 'INVENTORY' },
        { id: 'a2', account_code: '1100', name_en: 'Bank', classification: 'ASSET', account_type: 'BANK' },
      ],
    );
    expect(opts).toEqual([
      { id: 'e1', label: '5100 · Rent', group: 'EXPENSE' },
      { id: 'a1', label: '1300 · Stock', group: 'ASSET' },
    ]);
  });

  it('shows Wafeq tax rates as percent', () => {
    expect(asPercent('0.15')).toBe(15);
    expect(taxRateOption({ id: 'w', name: 'VAT', rate: '0.05' })).toEqual({ id: 'w', label: 'VAT (5%)', rate: 5 });
    expect(cliniceaTaxRate('5%')).toBe(5);
    expect(cliniceaTaxRate(undefined)).toBe(0);
  });

  it('offers taxes found on bills that the Clinicea tax list lacks (product "VAT", live 2026-12-04)', () => {
    const bill = { BillItems: [{ TaxID: undefined, TaxName: 'VAT - 5%', TaxRate: 5 }, { TaxID: 'tx-prod', TaxName: 'VAT', TaxRate: 5 }, { TaxName: '', TaxRate: 0 }] };
    expect(taxesFromBills(new Set(['name:VAT - 5%']), [bill, null])).toEqual([{ id: 'tx-prod', name: 'VAT', rate: 5 }]);
  });

  it('builds Clinicea lookups from what was already synced', () => {
    expect(clinicsFromBills(new Set(['c1']), [{ OrganisationID: 'c1' }, { OrganisationID: 'c2', OrganisationName: 'Branch 2' }, { OrganisationID: 'c3' }, null])).toEqual([
      ['c2', 'Branch 2'],
      ['c3', 'c3'],
    ]);
    expect(paymentModesFrom([{ PaymentMode: 'Card' }, { PaymentMode: 'Card' }, null])).toEqual(['Card']);
    expect(paymentModesFrom([])).toEqual(DEFAULT_PAYMENT_MODES);
    expect(purchaseLookupsFrom([{ ID: 'v1', AccountHead: ' Rent ', TaxName: 'VAT 5%' } as never, { ID: 'v2', AccountHead: 'Lab', TaxName: '' } as never, null])).toEqual({
      expenseHeads: ['Lab', 'Rent'],
      purchaseTaxes: [{ key: 'name:VAT 5%', name: 'VAT 5%', rate: 5 }],
    });
  });
});
