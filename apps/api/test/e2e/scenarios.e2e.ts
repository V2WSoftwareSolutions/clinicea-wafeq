/* eslint-disable @typescript-eslint/no-explicit-any */
import { MockWafeq } from '../mocks/mock-wafeq';
import { billPayload, Harness } from './harness';

/**
 * The 21 test scenarios from the brief, plus a few found during design.
 * Each runs through the public webhook endpoint, the queue and the workers, and checks what
 * actually landed in (mock) Wafeq.
 */
describe('Clinicea -> Wafeq sync scenarios', () => {
  const h = new Harness();
  let T: { id: string; webhookUrl: string };

  beforeAll(async () => {
    await h.start();
    T = await h.createTenant('Al Noor Clinics');
  }, 60000);

  afterAll(async () => {
    await h.stop();
  });

  const invoices = () => h.wafeq.invoices.map((i) => h.wafeq.view('invoice', i));
  const invoiceFor = (billId: string) => {
    const i = h.wafeq.invoices.find((x) => x.external_id === `cl-bill-${billId}`);
    return i ? h.wafeq.view('invoice', i) : undefined;
  };
  async function syncBill(b: any, event = 'bill.add') {
    const r = await h.fire(T.webhookUrl, event, billPayload(b));
    expect(r.status).toBe(200);
    await h.settle(T.id);
  }
  async function syncPayment(p: any, event = 'payment.add') {
    const r = await h.fire(T.webhookUrl, event, p);
    expect(r.status).toBe(200);
    await h.settle(T.id);
  }

  it('1. new patient and invoice: contact created, invoice finalized with matching totals', async () => {
    const b = h.clinicea.createBill({ patientId: 'p-new', patientName: 'Omar Haddad', items: [{ name: 'Consultation', total: 210 }, { name: 'Vitamin C', total: 52.5, type: 'Inventory', category: 'Pharmacy' }] });
    await syncBill(b);
    const inv = invoiceFor(b.ID)!;
    expect(inv).toBeDefined();
    expect(inv.status).toBe('FINALIZED');
    expect(inv.invoice_number).toBe(b.InvoiceNo);
    expect(inv.amount).toBe(262.5);
    expect(inv.tax_amount).toBe(12.5);
    expect(inv.tax_amount_type).toBe('TAX_INCLUSIVE');
    expect(inv.line_items.map((l: any) => [l.account, l.tax_rate, l.cost_center])).toEqual([
      ['acc_services', 'tax_vat5', 'cc_dubai'],
      ['acc_pharmacy', 'tax_vat5', 'cc_dubai'],
    ]);
    const contact = h.wafeq.contacts.find((c) => c.external_id === 'cl-pat-p-new');
    expect(contact).toMatchObject({ name: 'Omar Haddad', code: 'F-p-new', phone: '+971501112233', party_type: 'individual', country: 'AE' });
    expect(inv.place_of_supply).toBe('DUBAI');
    expect((await h.lastJob(T.id, b.ID)).status).toBe('SUCCEEDED');
  });

  it('2. existing patient, new invoice: contact reused', async () => {
    const before = h.wafeq.contacts.length;
    const b = h.clinicea.createBill({ patientId: 'p-new', patientName: 'Omar Haddad', items: [{ name: 'Follow-up', total: 105 }] });
    await syncBill(b);
    expect(h.wafeq.contacts.length).toBe(before);
    expect(invoiceFor(b.ID)!.contact).toBe(h.wafeq.contacts.find((c) => c.external_id === 'cl-pat-p-new')!.id);
  });

  it('3. duplicate webhook: stored once, one invoice', async () => {
    const b = h.clinicea.createBill({ items: [{ name: 'Dermatology review', total: 315 }] });
    const r1 = await h.fire(T.webhookUrl, 'bill.add', billPayload(b));
    const r2 = await h.fire(T.webhookUrl, 'bill.add', billPayload(b));
    expect(r1.body.received).toBe(true);
    expect(r2.body.duplicate).toBe(true);
    await h.settle(T.id);
    // A replay after the job finished (new delivery, different body) still creates nothing new.
    await h.fire(T.webhookUrl, 'bill.edit', { ...billPayload(b), Extra: 1 });
    await h.settle(T.id);
    expect(h.wafeq.invoices.filter((i) => i.external_id === `cl-bill-${b.ID}`)).toHaveLength(1);
    expect(await h.prisma.webhookEvent.count({ where: { tenantId: T.id, cliniceaId: b.ID } })).toBe(2);
  });

  it('4-6. partial, full and multiple payments against one invoice', async () => {
    const b = h.clinicea.createBill({ items: [{ name: 'Laser package', total: 1050 }] });
    await syncBill(b);
    const p1 = h.clinicea.createPayment({ amount: 300, allocations: [{ billId: b.ID, amount: 300 }], mode: 'Card' });
    await syncPayment(p1);
    expect(invoiceFor(b.ID)!.balance).toBe(750);
    const p2 = h.clinicea.createPayment({ amount: 250, allocations: [{ billId: b.ID, amount: 250 }], mode: 'Cash' });
    await syncPayment(p2);
    expect(invoiceFor(b.ID)!.balance).toBe(500);
    const p3 = h.clinicea.createPayment({ amount: 500, allocations: [{ billId: b.ID, amount: 500 }], mode: 'Bank Transfer' });
    await syncPayment(p3);
    expect(invoiceFor(b.ID)!.balance).toBe(0);
    const ours = h.wafeq.payments.filter((p) => [p1, p2, p3].some((x) => p.external_id === `cl-pay-${x.ID}`));
    expect(ours.map((p) => p.paid_through_account)).toEqual(['acc_card', 'acc_cash', 'acc_bank']);
  });

  it('one payment allocated across two invoices', async () => {
    const b1 = h.clinicea.createBill({ items: [{ name: 'Scan', total: 100 }] });
    const b2 = h.clinicea.createBill({ items: [{ name: 'Blood test', total: 200 }] });
    await syncBill(b1);
    await syncBill(b2);
    const p = h.clinicea.createPayment({ amount: 300, allocations: [{ billId: b1.ID, amount: 100 }, { billId: b2.ID, amount: 200 }] });
    await syncPayment(p);
    const wp = h.wafeq.payments.find((x) => x.external_id === `cl-pay-${p.ID}`)!;
    expect(wp.invoice_payments).toHaveLength(2);
    expect(invoiceFor(b1.ID)!.balance).toBe(0);
    expect(invoiceFor(b2.ID)!.balance).toBe(0);
  });

  it('payment arriving before its bill waits, then posts', async () => {
    const b = h.clinicea.createBill({ items: [{ name: 'Physio', total: 420 }] });
    const p = h.clinicea.createPayment({ amount: 420, allocations: [{ billId: b.ID, amount: 420 }] });
    await syncPayment(p); // bill webhook never sent: the payment job pulls the bill in as a dependency
    expect(invoiceFor(b.ID)!.balance).toBe(0);
    expect((await h.lastJob(T.id, p.ID)).status).toBe('SUCCEEDED');
  });

  it('7. partial refund: return bill -> credit note applied, refund paid out of it', async () => {
    const b = h.clinicea.createBill({ items: [{ name: 'Facial', total: 525 }, { name: 'Serum', total: 210, type: 'Inventory' }] });
    await syncBill(b);
    const pay = h.clinicea.createPayment({ amount: 735, allocations: [{ billId: b.ID, amount: 735 }] });
    await syncPayment(pay);
    const ret = h.clinicea.createBill({ type: 'Sale Return', parentId: b.ID, items: [{ name: 'Serum', total: 210, type: 'Inventory' }] });
    await syncBill(ret);
    const cn = h.wafeq.creditNotes.find((c) => c.external_id === `cl-cn-${ret.ID}-return`)!;
    expect(cn.amount).toBe(210);
    expect(cn.tax_amount).toBe(10);
    expect(h.wafeq.view('credit', cn).balance).toBe(210); // invoice was fully paid: credit waits for the refund
    const refund = h.clinicea.createPayment({ amount: 210, type: 'IssueRefund', allocations: [{ billId: ret.ID, amount: 210 }] });
    await syncPayment(refund);
    expect(h.wafeq.view('credit', cn).balance).toBe(0);
  });

  it('8. full refund of an unpaid bill: credit note clears the invoice', async () => {
    const b = h.clinicea.createBill({ items: [{ name: 'Botox', total: 1260 }] });
    await syncBill(b);
    const ret = h.clinicea.createBill({ type: 'Sale Return', parentId: b.ID, items: [{ name: 'Botox', total: 1260 }] });
    await syncBill(ret);
    expect(invoiceFor(b.ID)!.balance).toBe(0);
  });

  it('9. cancelled bill: full credit note, invoice kept', async () => {
    const b = h.clinicea.createBill({ items: [{ name: 'Consultation', total: 210 }] });
    await syncBill(b);
    h.clinicea.updateBill(b.ID, { BillStatus: 'Cancelled' });
    await syncBill(h.clinicea.bills.get(b.ID), 'bill.cancel');
    const inv = invoiceFor(b.ID)!;
    expect(inv.status).toBe('FINALIZED');
    expect(inv.balance).toBe(0);
    expect(h.wafeq.creditNotes.find((c) => c.external_id === `cl-cn-${b.ID}-cancel`)!.amount).toBe(210);
  });

  it('10. exchanged bill: credit note offsets the new bill, money counted once', async () => {
    const orig = h.clinicea.createBill({ items: [{ name: 'Package A', total: 1000 }] });
    await syncBill(orig);
    const pay = h.clinicea.createPayment({ amount: 1000, allocations: [{ billId: orig.ID, amount: 1000 }] });
    await syncPayment(pay);
    h.clinicea.updateBill(orig.ID, { BillStatus: 'Exchanged' });
    const fresh = h.clinicea.createBill({ parentId: orig.ID, items: [{ name: 'Package B', total: 1200 }] });
    await syncBill(h.clinicea.bills.get(orig.ID), 'bill.edit');
    await syncBill(fresh);
    expect(invoiceFor(orig.ID)!.balance).toBe(0);
    expect(invoiceFor(fresh.ID)!.balance).toBe(200); // only the top-up is still due
    const cn = h.wafeq.creditNotes.find((c) => c.external_id === `cl-cn-${orig.ID}-exchange`)!;
    expect(h.wafeq.view('credit', cn).balance).toBe(0);
  });

  it('exchange processed in the other order gives the same result', async () => {
    const orig = h.clinicea.createBill({ items: [{ name: 'Package C', total: 500 }] });
    await syncBill(orig);
    await syncPayment(h.clinicea.createPayment({ amount: 500, allocations: [{ billId: orig.ID, amount: 500 }] }));
    h.clinicea.updateBill(orig.ID, { BillStatus: 'Exchanged' });
    const fresh = h.clinicea.createBill({ parentId: orig.ID, items: [{ name: 'Package D', total: 450 }] });
    await syncBill(fresh); // new bill first
    await syncBill(h.clinicea.bills.get(orig.ID), 'bill.edit');
    expect(invoiceFor(fresh.ID)!.balance).toBe(0);
    const cn = h.wafeq.creditNotes.find((c) => c.external_id === `cl-cn-${orig.ID}-exchange`)!;
    expect(h.wafeq.view('credit', cn).balance).toBe(50); // 50 left as patient credit
  });

  it('12. deleted bill with a finalized invoice: credit note, never a delete', async () => {
    const b = h.clinicea.createBill({ items: [{ name: 'X-ray', total: 315 }] });
    await syncBill(b);
    const d = h.clinicea.deleteBill(b.ID);
    await syncBill(d, 'bill.delete');
    expect(invoiceFor(b.ID)).toBeDefined();
    expect(invoiceFor(b.ID)!.balance).toBe(0);
    expect(h.wafeq.creditNotes.some((c) => c.external_id === `cl-cn-${b.ID}-delete`)).toBe(true);
    expect(h.wafeq.writes().some((c) => c.method === 'DELETE' && c.path.includes('/invoices/'))).toBe(false);
  });

  it('13. invalid tax mapping fails clearly, then succeeds after the fix and a retry', async () => {
    const b = h.clinicea.createBill({ items: [{ name: 'Lab test', total: 105 }] });
    b.BillItems[0].TaxID = 'ctax-unknown';
    await syncBill(b);
    const failed = await h.lastJob(T.id, b.ID);
    expect(failed.status).toBe('FAILED');
    expect(failed.errorClass).toBe('CONFIGURATION');
    expect(failed.errorCode).toBe('TAX_NOT_MAPPED');
    expect(invoiceFor(b.ID)).toBeUndefined();
    const m = (await h.admin().get(`/api/tenants/${T.id}/mappings`)).body;
    await h.admin().put(`/api/tenants/${T.id}/mappings`, { taxes: [...m.taxes.map((t: any) => ({ cliniceaTaxId: t.cliniceaTaxId, cliniceaName: t.cliniceaName, ratePercent: t.ratePercent, wafeqTaxRateId: t.wafeqTaxRateId })), { cliniceaTaxId: 'ctax-unknown', cliniceaName: 'VAT (lab)', ratePercent: 5, wafeqTaxRateId: 'tax_vat5' }] }).expect(200);
    await h.admin().post(`/api/jobs/${failed.id}/retry`).expect(201);
    await h.settle(T.id);
    expect((await h.lastJob(T.id, b.ID)).status).toBe('SUCCEEDED');
    expect(invoiceFor(b.ID)!.amount).toBe(105);
  });

  it('14. missing email and phone: contact still created, warning recorded', async () => {
    const b = h.clinicea.createBill({ patientId: 'p-noinfo', patientName: 'Walk-in Patient', email: '', mobile: '', items: [{ name: 'Consultation', total: 210 }] });
    await syncBill(b);
    const c = h.wafeq.contacts.find((x) => x.external_id === 'cl-pat-p-noinfo')!;
    expect(c.email).toBeUndefined();
    expect(c.phone).toBeUndefined();
    expect((await h.lastJob(T.id, b.ID)).warnings).toContain('CONTACT_WITHOUT_EMAIL_OR_PHONE');
  });

  it('insurance company billed: corporate contact with TRN; split bills are flagged', async () => {
    const b = h.clinicea.createBill({ billTo: { type: 'Corporate', id: 'corp-axa', name: 'AXA' }, insuranceShare: 800, items: [{ name: 'MRI', total: 1000 }] });
    await syncBill(b);
    const c = h.wafeq.contacts.find((x) => x.external_id === 'cl-corp-corp-axa')!;
    expect(c).toMatchObject({ name: 'AXA Insurance Gulf', tax_registration_number: '100987654300003', party_type: 'business' });
    expect((await h.lastJob(T.id, b.ID)).warnings).toContain('INSURANCE_SPLIT');
  });

  it('16. Wafeq rate limit (429 + Retry-After): waits, then posts once', async () => {
    const b = h.clinicea.createBill({ items: [{ name: 'Consultation', total: 210 }] });
    h.wafeq.failures.push({ prefix: '/v1/invoices/', status: 429, remaining: 1, retryAfter: 1 });
    await syncBill(b);
    expect((await h.lastJob(T.id, b.ID)).status).toBe('SUCCEEDED');
    expect(h.wafeq.invoices.filter((i) => i.external_id === `cl-bill-${b.ID}`)).toHaveLength(1);
  });

  it('17. Wafeq downtime: retried with backoff, recovers; gives up as DEAD after max attempts', async () => {
    const b = h.clinicea.createBill({ patientId: 'p-down', items: [{ name: 'Consultation', total: 210 }] });
    h.wafeq.failures.push({ prefix: '/v1/contacts/', status: 503, remaining: 2 });
    await syncBill(b);
    const ok = await h.lastJob(T.id, b.ID);
    expect(ok.status).toBe('SUCCEEDED');
    expect(ok.attempts).toBe(3);

    const b2 = h.clinicea.createBill({ patientId: 'p-dead', items: [{ name: 'Consultation', total: 210 }] });
    h.wafeq.failures.push({ prefix: '/v1/contacts/', status: 503, remaining: 100 });
    await h.fire(T.webhookUrl, 'bill.add', billPayload(b2));
    await h.settle(T.id, 40000);
    const dead = await h.lastJob(T.id, b2.ID);
    expect(dead.status).toBe('DEAD');
    expect(dead.attempts).toBe(6);
    h.wafeq.failures = [];
    await h.prisma.$executeRawUnsafe('SELECT 1');
    // dead-letter retry works once Wafeq is back
    await h.admin().post(`/api/jobs/${dead.id}/retry`).expect(201);
    await h.redisDel(`circuit:${T.id}`);
    await h.settle(T.id);
    expect((await h.lastJob(T.id, b2.ID)).status).toBe('SUCCEEDED');
  }, 60000);

  it('18. repeated synchronisation (manual re-sync and poll) creates no duplicates', async () => {
    const b = h.clinicea.createBill({ items: [{ name: 'Consultation', total: 210 }] });
    await syncBill(b);
    const writesBefore = h.wafeq.writes().length;
    await h.admin().post(`/api/tenants/${T.id}/sync/bill/${b.ID}`).expect(201);
    await h.settle(T.id);
    await h.admin().post(`/api/tenants/${T.id}/sync/poll-now`).expect(201);
    await h.settle(T.id);
    expect(h.wafeq.invoices.filter((i) => i.external_id === `cl-bill-${b.ID}`)).toHaveLength(1);
    expect(h.wafeq.writes().length).toBe(writesBefore);
  });

  it('polling picks up a bill whose webhook was never delivered', async () => {
    const b = h.clinicea.createBill({ items: [{ name: 'Missed webhook', total: 157.5 }] });
    await h.admin().post(`/api/tenants/${T.id}/sync/poll-now`).expect(201);
    await h.settle(T.id);
    expect(invoiceFor(b.ID)!.amount).toBe(157.5);
  });

  it('cancelled payment is removed from Wafeq', async () => {
    const b = h.clinicea.createBill({ items: [{ name: 'Consultation', total: 210 }] });
    await syncBill(b);
    const p = h.clinicea.createPayment({ amount: 210, allocations: [{ billId: b.ID, amount: 210 }] });
    await syncPayment(p);
    expect(invoiceFor(b.ID)!.balance).toBe(0);
    await syncPayment(h.clinicea.cancelPayment(p.ID), 'payment.cancel');
    expect(h.wafeq.payments.some((x) => x.external_id === `cl-pay-${p.ID}`)).toBe(false);
    expect(invoiceFor(b.ID)!.balance).toBe(210);
  });

  it('bill edited after finalizing is held for review (D3), and re-issued when that option is on', async () => {
    const b = h.clinicea.createBill({ items: [{ name: 'Consultation', total: 210 }] });
    await syncBill(b);
    h.clinicea.updateBill(b.ID, { BillItems: [{ ...b.BillItems[0], TotalAmount: 315, TaxAmount: 15, SellingPrice: 315 }], BillTotal: 315 });
    await syncBill(h.clinicea.bills.get(b.ID), 'bill.edit');
    const held = await h.lastJob(T.id, b.ID);
    expect(held.errorCode).toBe('EDITED_AFTER_FINALIZE');
    await h.admin().put(`/api/tenants/${T.id}/settings`, { reissueOnEdit: true }).expect(200);
    await h.admin().post(`/api/jobs/${held.id}/retry`).expect(201);
    await h.settle(T.id);
    const reissued = h.wafeq.invoices.find((i) => i.external_id === `cl-bill-${b.ID}-r1`)!;
    expect(reissued.invoice_number).toBe(`${b.InvoiceNo}-R1`);
    expect(reissued.amount).toBe(315);
    expect(invoiceFor(b.ID)!.balance).toBe(0);
    await h.admin().put(`/api/tenants/${T.id}/settings`, { reissueOnEdit: false }).expect(200);
  });

  it('quotations and proforma bills are never synced', async () => {
    const b = h.clinicea.createBill({ type: 'Quotation', items: [{ name: 'Estimate', total: 999 }] });
    await syncBill(b);
    expect(invoiceFor(b.ID)).toBeUndefined();
    expect((await h.lastJob(T.id, b.ID)).status).toBe('SKIPPED');
  });

  it('webhook with a wrong token is rejected and stores nothing', async () => {
    const bad = T.webhookUrl.replace(/\/[^/]+$/, '/' + 'x'.repeat(43));
    const r = await h.fire(bad, 'bill.add', { ID: 'zzz' });
    expect(r.status).toBe(404);
    expect(await h.prisma.webhookEvent.count({ where: { cliniceaId: 'zzz' } })).toBe(0);
  });

  it('21. daily reconciliation matches Clinicea control totals and flags Closing differences', async () => {
    const day = new Date().toISOString().slice(0, 10);
    const rows = (await h.admin().post(`/api/tenants/${T.id}/reconciliation/${day}/run`).expect(201)).body;
    const dubai = rows.find((r: any) => r.clinicId === 'clinic-dxb');
    if (dubai.status !== 'MATCHED') console.error(JSON.stringify(dubai, null, 2));
    expect(dubai.status).toBe('MATCHED');
    expect(Number(dubai.cliniceaBills) - Number(dubai.cliniceaReturns)).toBeCloseTo(Number(dubai.wafeqInvoices) - Number(dubai.wafeqCreditNotes), 2);
    expect(Number(dubai.cliniceaPayments)).toBeCloseTo(Number(dubai.wafeqPayments), 2);
    const after = (await h.admin().put(`/api/tenants/${T.id}/reconciliation/${day}/clinic-dxb/closing`, { bills: Number(dubai.cliniceaBills) + 100, payments: Number(dubai.cliniceaPayments) }).expect(200)).body;
    expect(after.find((r: any) => r.clinicId === 'clinic-dxb').status).toBe('CLOSING_MISMATCH');
  });

  it('dashboard numbers come from real data', async () => {
    const d = (await h.admin().get('/api/dashboard').expect(200)).body;
    // One link per Clinicea bill; a re-issued bill has two Wafeq invoices behind one link.
    expect(d.synced.invoices.total).toBe(h.wafeq.invoices.filter((i) => i.external_id.startsWith('cl-bill-') && !/-r\d+$/.test(i.external_id)).length);
    expect(d.jobs.failed + d.jobs.dead).toBeGreaterThanOrEqual(0);
    expect(d.connections).toEqual({ clinicea: 1, wafeq: 1 });
  });
  it('a re-issue that fails part-way is resumed on retry: one credit note, one -R1 invoice', async () => {
    await h.admin().put(`/api/tenants/${T.id}/settings`, { reissueOnEdit: true }).expect(200);
    const b = h.clinicea.createBill({ items: [{ name: 'Consultation', total: 210 }] });
    await syncBill(b);
    h.clinicea.updateBill(b.ID, { BillItems: [{ ...b.BillItems[0], TotalAmount: 315, TaxAmount: 15, SellingPrice: 315 }], BillTotal: 315 });
    // The credit note goes through, then creating the replacement invoice fails once.
    h.wafeq.failures.push({ prefix: '/v1/invoices/', method: 'POST', status: 400, remaining: 1 });
    await syncBill(h.clinicea.bills.get(b.ID), 'bill.edit');
    const failed = await h.lastJob(T.id, b.ID);
    expect(failed.status).toBe('FAILED');
    await h.admin().post(`/api/jobs/${failed.id}/retry`).expect(201);
    await h.settle(T.id);
    expect(h.wafeq.creditNotes.filter((c) => c.external_id?.startsWith(`cl-cn-${b.ID}-reissue`)).map((c) => c.external_id)).toEqual([`cl-cn-${b.ID}-reissue1`]);
    expect(h.wafeq.invoices.filter((i) => i.external_id?.startsWith(`cl-bill-${b.ID}-r`)).map((i) => i.external_id)).toEqual([`cl-bill-${b.ID}-r1`]);
    expect(invoiceFor(b.ID)!.balance).toBe(0);
    await h.admin().put(`/api/tenants/${T.id}/settings`, { reissueOnEdit: false }).expect(200);
  });

  it('a forged payment webhook (not confirmed by Clinicea) posts nothing and voids nothing', async () => {
    const b = h.clinicea.createBill({ items: [{ name: 'Consultation', total: 105 }] });
    await syncBill(b);
    const real = h.clinicea.createPayment({ amount: 105, allocations: [{ billId: b.ID, amount: 105 }] });
    await syncPayment(real);
    const paid = h.wafeq.payments.filter((p) => p.external_id?.startsWith(`cl-pay-${real.ID}`)).length;
    expect(paid).toBe(1);
    const unrelated = h.clinicea.createBill({ items: [{ name: 'Other', total: 52.5 }] });
    // An invented receipt with no bills, and the real receipt pointed at an unrelated bill.
    await syncPayment({ ID: 'forged-pay-1', PaymentReceiptNo: 'RCP/FAKE/1', PaymentPaidAmt: 9999, PaymentType: 'Receipt', PaymentDate: new Date().toISOString(), ModifiedDatetime: new Date().toISOString() });
    await syncPayment({ ...real, BillPay: [{ BillingID: unrelated.ID, PaidAmt: 105 }], PaymentBillID: unrelated.ID, ModifiedDatetime: '2020-01-01T00:00:00' }, 'payment.edit');
    expect(h.wafeq.payments.some((p) => p.external_id?.startsWith('cl-pay-forged-pay-1'))).toBe(false);
    expect(h.wafeq.payments.filter((p) => p.external_id?.startsWith(`cl-pay-${real.ID}`)).length).toBe(1);
    expect(invoiceFor(b.ID)!.balance).toBe(0);
    expect((await h.lastJob(T.id, 'forged-pay-1')).status).toBe('SKIPPED');
  });
});

describe('tenant scenarios', () => {
  const h = new Harness();
  beforeAll(async () => {
    await h.start();
  }, 60000);
  afterAll(async () => {
    await h.stop();
  });

  it('11. deleted bill whose invoice is still a draft: draft deleted', async () => {
    const T = await h.createTenant('Draft Clinic', { finalize: false });
    const b = h.clinicea.createBill({ items: [{ name: 'Consultation', total: 210 }] });
    await h.fire(T.webhookUrl, 'bill.add', billPayload(b));
    await h.settle(T.id);
    expect(h.wafeq.invoices.find((i) => i.external_id === `cl-bill-${b.ID}`)!.status).toBe('DRAFT');
    await h.fire(T.webhookUrl, 'bill.delete', billPayload(h.clinicea.deleteBill(b.ID)));
    await h.settle(T.id);
    expect(h.wafeq.invoices.find((i) => i.external_id === `cl-bill-${b.ID}`)).toBeUndefined();
    expect(h.wafeq.creditNotes).toHaveLength(0);
  });

  it('15. invalid Wafeq credentials: connection marked, job waits instead of failing, nothing lost', async () => {
    const T = await h.createTenant('Bad Key Clinic');
    await h.prisma.wafeqConnection.update({ where: { tenantId: T.id }, data: { apiKeyEnc: (await h.app.get((await import('../../src/common/crypto.service')).CryptoService)).encrypt('revoked-key-000000') } });
    const b = h.clinicea.createBill({ items: [{ name: 'Consultation', total: 210 }] });
    await h.fire(T.webhookUrl, 'bill.add', billPayload(b));
    await new Promise((r) => setTimeout(r, 2500));
    const job = await h.lastJob(T.id, b.ID);
    expect(job.status).toBe('PENDING');
    expect(job.errorClass).toBe('AUTH');
    expect((await h.prisma.wafeqConnection.findUnique({ where: { tenantId: T.id } })).status).toBe('ERROR');
    const t = (await h.admin().get(`/api/tenants/${T.id}`).expect(200)).body;
    expect(JSON.stringify(t)).not.toContain('revoked-key');
  });

  it('VAT TRN missing in Wafeq: clear configuration error', async () => {
    const noTrn = h.hub.add(new MockWafeq({ apiKey: 'wafeq-no-trn-key-1', hasTrn: false }));
    const T = await h.createTenant('No TRN Clinic', { wafeq: noTrn, enable: false });
    const ready = (await h.admin().get(`/api/tenants/${T.id}/readiness`).expect(200)).body;
    expect(ready.items.find((i: any) => i.key === 'vat').ok).toBe(false);
    const r = await h.admin().put(`/api/tenants/${T.id}/settings`, { syncEnabled: true });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toContain('VAT TRN');
  });

  it('19. two tenants syncing at the same time stay in their own Wafeq organisations', async () => {
    const wA = h.hub.add(new MockWafeq({ apiKey: 'wafeq-tenant-a-key' }));
    const wB = h.hub.add(new MockWafeq({ apiKey: 'wafeq-tenant-b-key' }));
    const A = await h.createTenant('Clinic A', { wafeq: wA });
    const B = await h.createTenant('Clinic B', { wafeq: wB });
    const bills = Array.from({ length: 6 }, (_, i) => h.clinicea.createBill({ patientId: `p-${i}`, items: [{ name: `Visit ${i}`, total: 105 * (i + 1) }] }));
    await Promise.all(bills.map((b, i) => h.fire((i % 2 ? B : A).webhookUrl, 'bill.add', billPayload(b))));
    await Promise.all([h.settle(A.id), h.settle(B.id)]);
    expect(wA.invoices.map((i) => i.external_id).sort()).toEqual(bills.filter((_, i) => i % 2 === 0).map((b) => `cl-bill-${b.ID}`).sort());
    expect(wB.invoices.map((i) => i.external_id).sort()).toEqual(bills.filter((_, i) => i % 2 === 1).map((b) => `cl-bill-${b.ID}`).sort());
    // A webhook for tenant A sent with tenant B's token is rejected.
    const crossed = `/webhooks/clinicea/${A.id}/${B.webhookUrl.split('/').pop()}`;
    expect((await h.fire(crossed, 'bill.add', billPayload(bills[0]))).status).toBe(404);
  });

  it('20. tenant isolation and role-based access', async () => {
    const A = await h.createTenant('Iso A', { enable: false });
    const B = await h.createTenant('Iso B', { enable: false });
    await h.admin().post(`/api/tenants/${A.id}/members`, { email: 'admin-a@test.local', name: 'Admin A', password: 'password-a-123', role: 'TENANT_ADMIN' }).expect(201);
    await h.admin().post(`/api/tenants/${A.id}/members`, { email: 'support-a@test.local', name: 'Support A', password: 'password-s-123', role: 'SUPPORT' }).expect(201);
    const adminA = h.as(await h.login('admin-a@test.local', 'password-a-123'));
    const supportA = h.as(await h.login('support-a@test.local', 'password-s-123'));

    // own tenant visible, other tenant invisible (404, not 403)
    await adminA.get(`/api/tenants/${A.id}`).expect(200);
    await adminA.get(`/api/tenants/${B.id}`).expect(404);
    await adminA.get(`/api/tenants/${B.id}/mappings`).expect(404);
    await adminA.put(`/api/tenants/${B.id}/connections/wafeq`, { apiKey: 'steal-attempt-123' }).expect(404);
    expect((await adminA.get('/api/tenants').expect(200)).body.map((t: any) => t.id)).toEqual([A.id]);
    const jobsB = await h.prisma.syncJob.findFirst({ where: { tenantId: { not: A.id } } });
    if (jobsB) {
      await adminA.get(`/api/jobs/${jobsB.id}`).expect(404);
      await adminA.post(`/api/jobs/${jobsB.id}/retry`).expect(404);
    }
    expect((await adminA.get('/api/jobs').expect(200)).body.rows.every((r: any) => r.tenantId === A.id)).toBe(true);

    // roles: support can view and retry, not configure; tenant admin can't create tenants
    await supportA.get(`/api/tenants/${A.id}/mappings`).expect(200);
    await supportA.put(`/api/tenants/${A.id}/mappings`, { paymentModes: [] }).expect(403);
    await supportA.put(`/api/tenants/${A.id}/connections/wafeq`, { apiKey: 'whatever-123456' }).expect(403);
    await adminA.post('/api/tenants', { name: 'Sneaky' }).expect(403);
    await adminA.get('/api/users').expect(403);

    // secrets never leave the server
    const view = (await adminA.get(`/api/tenants/${A.id}/connections`).expect(200)).body;
    expect(JSON.stringify(view)).not.toContain(h.wafeq.apiKey);
    expect(JSON.stringify(view)).not.toContain(h.clinicea.apiKey);
    expect(view.wafeq.apiKeyLast4).toBe(h.wafeq.apiKey.slice(-4));
    const audit = await h.prisma.auditLog.findMany();
    expect(JSON.stringify(audit)).not.toContain(h.wafeq.apiKey);

    // unauthenticated
    await h.http().get('/api/tenants').expect(401);
  });
});
