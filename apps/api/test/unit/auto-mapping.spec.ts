/* Auto-mapping after both accounts connect. Lists are the live "Testing" clinic's (2026-12-13). */
import { autoMappings, type SavedMappings } from '../../src/mapping/mapping.rules';

const w = {
  taxRates: [
    { id: 'rc0', label: 'Reverse Charge Sales (0%)', rate: 0 },
    { id: 'ex0', label: 'Exempt (0%)', rate: 0 },
    { id: 'zr0', label: 'Zero-Rated Sales (0%)', rate: 0 },
    { id: 'vat5', label: 'VAT on Sales (5%)', rate: 5 },
  ],
  purchaseTaxRates: [
    { id: 'pv5', label: 'VAT on Purchases (5%)', rate: 5 },
    { id: 'prc5', label: 'Reverse Charge (5%)', rate: 5 },
  ],
  incomeAccounts: [
    { id: 'a411', label: '411 · Sales' },
    { id: 'a412', label: '412 · Interest Income' },
    { id: 'a42', label: '42 · Other Income' },
  ],
  paymentAccounts: [
    { id: 'a1111', label: '1111 · Undeposited Funds' },
    { id: 'a1112', label: '1112 · Petty Cash' },
    { id: 'a321', label: "321 · Owner's Equity" },
  ],
  costCenters: [{ id: 'cc1', label: 'Clinicea Test Clinic' }],
};
const c = {
  clinics: [{ id: 'org1', name: 'AESTEC DERMATOLOGY CLINIC (SANDBOX)' }],
  taxes: [
    { id: 'name:VAT - 5%', name: 'VAT - 5%', rate: 5 },
    { id: 'name:Zero', name: 'Zero', rate: 0 },
  ],
  paymentModes: ['Credit Card', 'Cash'],
};
const empty: SavedMappings = { clinics: [], taxes: [], income: [], paymentModes: [], purchaseTaxes: [] };

describe('autoMappings', () => {
  it('fills the obvious mappings of a new clinic', () => {
    const { changes, filled } = autoMappings(empty, w, c, true);
    expect(changes.clinics).toEqual([{ cliniceaClinicId: 'org1', clinicName: 'AESTEC DERMATOLOGY CLINIC (SANDBOX)', wafeqCostCenterId: 'cc1', wafeqBranchId: null, placeOfSupply: 'DUBAI', enabled: true }]);
    expect(changes.taxes).toEqual([{ cliniceaTaxId: 'name:VAT - 5%', cliniceaName: 'VAT - 5%', ratePercent: 5, wafeqTaxRateId: 'vat5' }]);
    expect(changes.income).toEqual([{ itemType: '*', itemCategory: '*', wafeqAccountId: 'a411' }]);
    expect(changes.paymentModes).toEqual([{ paymentMode: 'Cash', wafeqAccountId: 'a1111' }]);
    expect(changes.purchaseTaxes).toEqual([{ cliniceaTaxKey: '*', ratePercent: 5, wafeqTaxRateId: 'pv5' }]);
    expect(filled).toHaveLength(5);
  });

  it('leaves real choices alone: a 0% tax (three Wafeq rates) and Credit Card', () => {
    const { changes } = autoMappings(empty, w, c, true);
    expect(changes.taxes?.some((t) => t.cliniceaTaxId === 'name:Zero')).toBe(false);
    expect(changes.paymentModes?.some((p) => p.paymentMode === 'Credit Card')).toBe(false);
  });

  it('never overwrites what was saved', () => {
    const saved: SavedMappings = {
      clinics: [{ cliniceaClinicId: 'org1', clinicName: 'X', wafeqCostCenterId: 'mine', wafeqBranchId: null, placeOfSupply: 'SHARJAH', enabled: true }],
      taxes: [{ cliniceaTaxId: 'name:VAT - 5%', cliniceaName: 'VAT - 5%', ratePercent: 5, wafeqTaxRateId: 'mine' }],
      income: [{ itemType: '*', itemCategory: '*', wafeqAccountId: 'mine' }],
      paymentModes: [{ paymentMode: 'cash', wafeqAccountId: 'mine' }],
      purchaseTaxes: [{ cliniceaTaxKey: '*', ratePercent: 5, wafeqTaxRateId: 'mine' }],
    };
    expect(autoMappings(saved, w, c, true)).toEqual({ changes: {}, filled: [] });
  });

  it('does not guess when there is more than one candidate', () => {
    const two = { ...w, costCenters: [...w.costCenters, { id: 'cc2', label: 'Other' }], incomeAccounts: [...w.incomeAccounts, { id: 'a499', label: '499 · Sales' }] };
    const { changes } = autoMappings(empty, two, c, true);
    expect(changes.clinics).toBeUndefined();
    expect(changes.income).toBeUndefined();
  });

  it('keeps existing rows when adding to a list', () => {
    const saved = { ...empty, paymentModes: [{ paymentMode: 'Credit Card', wafeqAccountId: 'bank' }] };
    expect(autoMappings(saved, w, c, true).changes.paymentModes).toEqual([
      { paymentMode: 'Credit Card', wafeqAccountId: 'bank' },
      { paymentMode: 'Cash', wafeqAccountId: 'a1111' },
    ]);
  });
});
