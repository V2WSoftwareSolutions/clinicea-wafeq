/* eslint-disable @typescript-eslint/no-explicit-any */
import { billPayload, Harness } from './harness';

/**
 * Money flows reproduced from the live Clinicea sandbox (2026-12-02/03), end to end: webhook or
 * poll -> queue -> workers -> (mock) Wafeq, then the accounting outcome is checked in Wafeq.
 * The Clinicea records are shaped exactly as the live API returned them, including the parts no
 * documentation shows (allocation history in BillPay, refunds without a bill, "Adjustment" bills
 * for write-offs, negative expense vouchers, stock prices only on stock movements).
 */
describe('Money flows from live Clinicea data', () => {
  const h = new Harness();
  let T: { id: string; webhookUrl: string };
  const today = new Date().toISOString().slice(0, 10);
  const at = (hhmm: string) => `${today}T${hhmm}:00`;

  beforeAll(async () => {
    await h.start();
    T = await h.createTenant('Live Flows Clinic');
    const a = h.admin();
    await a
      .put(`/api/tenants/${T.id}/mappings`, {
        expenseAccounts: [
          { accountHead: '*', wafeqAccountId: 'acc_other_exp' },
          { accountHead: 'Stock', wafeqAccountId: 'acc_cogs' },
        ],
        purchaseTaxes: [
          { cliniceaTaxKey: '*', ratePercent: 5, wafeqTaxRateId: 'tax_in5' },
          { cliniceaTaxKey: 'name:VAT - 5%', ratePercent: 5, wafeqTaxRateId: 'tax_in5' },
        ],
      })
      .expect(200);
    await a.put(`/api/tenants/${T.id}/settings`, { syncPurchases: true, writeOffAccountId: 'acc_baddebt' }).expect(200);
  }, 60000);

  afterAll(async () => {
    await h.stop();
  });

  const invoiceFor = (billId: string) => h.wafeq.view('invoice', h.wafeq.invoices.find((x) => x.external_id === `cl-bill-${billId}`)!);
  const creditFor = (externalId: string) => h.wafeq.view('credit', h.wafeq.creditNotes.find((x) => x.external_id === externalId)!);
  const paymentsOf = (paymentId: string) => h.wafeq.payments.filter((x) => x.external_id?.startsWith(`cl-pay-${paymentId}`));
  async function syncBill(b: any, event = 'bill.add') {
    expect((await h.fire(T.webhookUrl, event, billPayload(b))).status).toBe(200);
    await h.settle(T.id);
  }
  async function syncPayment(p: any, event = 'payment.add') {
    expect((await h.fire(T.webhookUrl, event, p)).status).toBe(200);
    await h.settle(T.id);
  }
  async function poll() {
    const r = await h.admin().post(`/api/tenants/${T.id}/sync/poll-now`);
    expect(r.status).toBeLessThan(300);
    await h.settle(T.id);
  }
  /** Clinicea's cancellation: the bill turns "Cancelled" and its payment line is reversed (the money becomes an advance). */
  function cancelInClinicea(bill: any, payment: any, amount: number, when: string) {
    h.clinicea.updateBill(bill.ID, { BillType: 'Cancelled', BillStatus: 'Cancelled', BillPaid: 0 });
    payment.BillPay.push({ BillingID: bill.ID, BillInvoiceNo: bill.InvoiceNo, PaidAmt: -amount, BillPayDate: when });
    payment.ModifiedDatetime = new Date().toISOString().slice(0, 19);
  }

  it('A. paid, cancelled before it ever synced, advance refunded in cash: invoice paid, credit note refunded', async () => {
    const bill = h.clinicea.createBill({ patientId: 'pat-a', patientName: 'Sara Ali', items: [{ name: 'Excessive sweating', total: 3675 }] });
    const pay = h.clinicea.createPayment({ amount: 3675, patientId: 'pat-a', allocations: [{ billId: bill.ID, amount: 3675 }] });
    pay.BillPay[0].BillPayDate = at('11:00');
    cancelInClinicea(bill, pay, 3675, at('11:05'));
    // "Issue Refund" of the advance: negative amount, no bill (BillPay null on the live API).
    const refund = h.clinicea.createPayment({ amount: -3675, patientId: 'pat-a', type: 'IssueRefund' });
    refund.BillPay = null;

    await syncBill(bill, 'bill.cancel'); // first time the integration sees this bill
    await syncPayment(pay);
    await syncPayment(refund);

    const inv = invoiceFor(bill.ID);
    const cn = creditFor(`cl-cn-${bill.ID}-cancel`);
    expect(inv.amount).toBe(3675);
    expect(inv.balance).toBe(0); // paid by the cash received
    expect(cn.amount).toBe(3675);
    expect(cn.tax_amount).toBe(175);
    expect(cn.balance).toBe(0); // the advance, paid back
    const [cash] = paymentsOf(pay.ID);
    expect(cash.invoice_payments).toEqual([expect.objectContaining({ invoice: inv.id, amount: 3675 })]);
    const [out] = paymentsOf(refund.ID);
    expect(out.credit_note_payments).toEqual([expect.objectContaining({ credit_note: cn.id, amount: 3675 })]);
  });

  it('B. advance moved to a new bill (no payment re-created), then the rest written off to bad debt', async () => {
    const b1 = h.clinicea.createBill({ patientId: 'pat-b', patientName: 'Omar Saleh', items: [{ name: 'Excessive sweating', total: 3675 }] });
    await syncBill(b1);
    const pay = h.clinicea.createPayment({ amount: 1000, patientId: 'pat-b', allocations: [{ billId: b1.ID, amount: 1000 }] });
    pay.BillPay[0].BillPayDate = at('12:00');
    await syncPayment(pay);
    expect(invoiceFor(b1.ID).balance).toBe(2675);

    cancelInClinicea(b1, pay, 1000, at('12:10'));
    await syncBill(b1, 'bill.cancel');
    await syncPayment(pay, 'payment.edit');
    const cn1 = creditFor(`cl-cn-${b1.ID}-cancel`);
    expect(invoiceFor(b1.ID).balance).toBe(0);
    expect(cn1.balance).toBe(1000); // the patient's advance

    // "Use advance" on a new bill with a bill-level discount (Clinicea spreads it into the line).
    const b3 = h.clinicea.createBill({ patientId: 'pat-b', patientName: 'Omar Saleh', items: [{ name: 'Excessive sweating', total: 3650 }] });
    pay.BillPay.push({ BillingID: b3.ID, BillInvoiceNo: b3.InvoiceNo, PaidAmt: 1000, BillPayDate: at('12:20') });
    pay.ModifiedDatetime = new Date().toISOString().slice(0, 19);
    await syncBill(b3);
    await syncPayment(pay, 'payment.edit');
    expect(invoiceFor(b3.ID).balance).toBe(2650);
    expect(creditFor(`cl-cn-${b1.ID}-cancel`).balance).toBe(0);
    expect(paymentsOf(pay.ID)).toHaveLength(1); // the cash stays where it was received

    // Write-off of the 2,650 balance: Clinicea adds a negative "Adjustment" bill naming the original by number only.
    h.clinicea.updateBill(b3.ID, { BillType: 'WrittenOff', BillStatus: 'Written-Off' });
    const adj = h.clinicea.createBill({ patientId: 'pat-b', patientName: 'Omar Saleh', type: 'Adjustment', status: 'Written-Off', items: [{ name: 'Written-Off: Excessive sweating', total: 2650 }] });
    h.clinicea.updateBill(adj.ID, {
      BillTotal: -2650,
      BillParentInvoiceNo: b3.InvoiceNo,
      AdjustmentReason: `Adjustment for Writing-Off ${b3.InvoiceNo}`,
      BillItems: adj.BillItems.map((i: any) => ({ ...i, TaxAmount: -i.TaxAmount, TotalAmount: -i.TotalAmount })),
    });
    await syncBill(adj);
    const wo = creditFor(`cl-cn-${adj.ID}-writeoff`);
    expect(wo.amount).toBe(2650);
    expect(wo.tax_amount).toBe(126.19);
    expect(wo.line_items.map((l: any) => l.account)).toEqual(['acc_baddebt']);
    expect(invoiceFor(b3.ID).balance).toBe(0);
    expect((await h.lastJob(T.id, adj.ID)).status).toBe('SUCCEEDED');
  });

  it('C. purchases: expense, stock received (itemised bill with input VAT), return (debit note), supplier paid and refunded', async () => {
    const expense = h.clinicea.createVoucher({ VoucherType: 'Expense', Amount: -210, AccountHead: 'Rent', PaymentMode: 'Cash', TaxName: 'VAT - 5%', PaymentDate: at('09:00') + 'Z', ReferenceNo: 'RENT-DEC' });
    const received = h.clinicea.createVoucher({
      Amount: -210,
      AccountHead: 'Stock',
      SuppliedBy: 'Vendor',
      SuppliedByID: 'ven-1',
      SuppliedByName: 'Gulf Medical Supplies',
      SuppliedTo: 'Clinic',
      SuppliedToID: 'clinic-dxb',
      LinkType: 'ReceivedStock',
      LinkTypeID: 'rcv-1',
      LinkTypeNo: '7',
    });
    h.clinicea.addStockTx({ InvoiceNo: '7', ReferenceNo: 'GMS-INV-881', StockDirection: 'ReceivedVendor', SuppliedByID: 'ven-1', SuppliedToID: 'clinic-dxb', InventoryName: 'Nitrile gloves', BatchNo: 'B1', Quantity: 10, BuyingPrice: 20 });
    const returned = h.clinicea.createVoucher({
      VoucherType: 'Income',
      Amount: -42,
      AccountHead: 'Stock',
      ClinicID: undefined,
      SuppliedBy: 'Clinic',
      SuppliedByID: 'clinic-dxb',
      SuppliedTo: 'Vendor',
      SuppliedToID: 'ven-1',
      SuppliedToName: 'Gulf Medical Supplies',
      LinkType: 'DebitNote',
      LinkTypeID: 'ret-1',
      LinkTypeNo: '3',
    });
    h.clinicea.addStockTx({ InvoiceNo: '3', StockDirection: 'Returned', SuppliedByID: 'clinic-dxb', SuppliedToID: 'ven-1', InventoryName: 'Nitrile gloves', BatchNo: 'B1', Quantity: -2, BuyingPrice: 20 });

    await poll();

    const exp = h.wafeq.expenses.find((x) => x.external_id === `cl-exp-${expense.ID}`)!;
    expect(exp).toMatchObject({ amount: 210, tax_amount: 10, account: 'acc_other_exp', paid_through_account: 'acc_cash', tax_rate: 'tax_in5', cost_center: 'cc_dubai', date: today });
    const bill = h.wafeq.view('bill', h.wafeq.bills.find((x) => x.external_id === `cl-pbill-${received.ID}`)!);
    expect(bill).toMatchObject({ bill_number: 'GMS-INV-881', status: 'AUTHORIZED', amount: 210, tax_amount: 10, balance: 210, tax_amount_type: 'TAX_EXCLUSIVE' });
    expect(bill.line_items.map((l: any) => [l.description, l.quantity, l.unit_amount, l.account, l.tax_rate])).toEqual([['Nitrile gloves (batch B1)', 10, 20, 'acc_cogs', 'tax_in5']]);
    const supplier = h.wafeq.contacts.find((c) => c.external_id === 'cl-vendor-ven-1');
    expect(supplier).toMatchObject({ name: 'Gulf Medical Supplies', is_supplier: true, party_type: 'business' });
    const dn = h.wafeq.view('debit', h.wafeq.debitNotes.find((x) => x.external_id === `cl-dn-${returned.ID}`)!);
    expect(dn).toMatchObject({ amount: 42, tax_amount: 2, balance: 42, contact: supplier!.id, status: 'POSTED' });

    // The supplier is paid by bank transfer, and refunds the return in cash.
    h.clinicea.updateVoucher(received.ID, { PaymentDate: at('15:00') + 'Z', PaymentMode: 'Bank Transfer' });
    h.clinicea.updateVoucher(returned.ID, { PaymentDate: at('15:30') + 'Z', PaymentMode: 'Cash' });
    await poll();
    expect(h.wafeq.view('bill', h.wafeq.bills.find((x) => x.id === bill.id)!).balance).toBe(0);
    expect(h.wafeq.view('debit', h.wafeq.debitNotes.find((x) => x.id === dn.id)!).balance).toBe(0);
    expect(h.wafeq.payments.find((p) => p.external_id === `cl-pbpay-${received.ID}`)).toMatchObject({ amount: 210, paid_through_account: 'acc_bank' });

    // Polling again changes nothing.
    const writes = h.wafeq.writes().length;
    await poll();
    expect(h.wafeq.writes().length).toBe(writes);
  });

  it('C2. a vendor expense saved unpaid becomes a bill; once paid it gets a bill payment, not a second (expense) booking', async () => {
    const owed = h.clinicea.createVoucher({ Amount: -105, AccountHead: 'Lab fees', TaxName: 'VAT - 5%', SuppliedBy: 'Vendor', SuppliedByID: 'ven-2', SuppliedByName: 'City Lab', VoucherDate: at('10:00') + 'Z' });
    await poll();
    const bill = h.wafeq.bills.find((x) => x.external_id === `cl-pbill-${owed.ID}`)!;
    expect(h.wafeq.view('bill', bill)).toMatchObject({ amount: 105, tax_amount: 5, balance: 105 });

    h.clinicea.updateVoucher(owed.ID, { PaymentDate: at('16:00') + 'Z', PaymentMode: 'Cash' });
    await poll();
    expect(h.wafeq.expenses.filter((x) => x.external_id?.startsWith(`cl-exp-${owed.ID}`))).toEqual([]);
    expect(h.wafeq.view('bill', bill).balance).toBe(0);
    expect(h.wafeq.payments.find((p) => p.external_id === `cl-pbpay-${owed.ID}`)).toMatchObject({ amount: 105, paid_through_account: 'acc_cash' });
  });

  async function reconcile(date: string) {
    const r = await h.admin().post(`/api/tenants/${T.id}/reconciliation/${date}/run`);
    expect(r.status).toBeLessThan(300);
    const rows = Array.isArray(r.body) ? r.body : (r.body.rows ?? r.body.days ?? [r.body]);
    expect(rows.length).toBeGreaterThan(0);
    return rows;
  }

  it('D. the day reconciles: Clinicea and Wafeq agree on sales, credits, payments, VAT and purchases', async () => {
    const rows = await reconcile(today);
    for (const row of rows) expect([row.status, row.difference]).toEqual(['MATCHED', '0']);
    const dubai = rows.find((r: any) => r.clinicId === 'clinic-dxb');
    // C + C2: expense 210 + stock bill 210 + lab bill 105; return 42; paid 210 + 105 - refund 42.
    expect([dubai.cliniceaPurchases, dubai.wafeqPurchases]).toEqual(['525', '525']);
    expect([dubai.cliniceaPurchaseReturns, dubai.wafeqDebitNotes]).toEqual(['42', '42']);
    expect([dubai.cliniceaSupplierPayments, dubai.wafeqSupplierPayments]).toEqual(['273', '273']);
    // Input VAT 10 + 10 + 5 - 2 (the expense's VAT is worked out from its rate: Wafeq doesn't return it).
    expect(dubai.wafeqInputVat).toBe('23');
  });

  it('E. the clinic timezone decides the day: changing it re-dates stored records and reconciliation follows', async () => {
    // 19:00 UTC is 23:00 in Dubai (today) but 00:30 tomorrow in India.
    const late = h.clinicea.createVoucher({ Amount: -63, AccountHead: 'Courier', VoucherDate: `${today}T19:00:00Z`, PaymentDate: `${today}T19:00:00Z`, PaymentMode: 'Cash' });
    await poll();
    expect(h.wafeq.expenses.find((x) => x.external_id === `cl-exp-${late.ID}`)?.date).toBe(today);
    expect((await reconcile(today)).every((r: any) => r.status === 'MATCHED')).toBe(true);

    const a = h.admin();
    expect((await a.patch(`/api/tenants/${T.id}`, { timezone: 'Mars/Olympus' })).status).toBe(400);
    const r = await a.patch(`/api/tenants/${T.id}`, { timezone: 'Asia/Kolkata' }).expect(200);
    const tomorrow = new Date(Date.parse(today) + 86_400_000).toISOString().slice(0, 10);
    // The expense is now tomorrow's in Clinicea's days, but Wafeq still has it today: reported, and flagged by reconciliation.
    expect(r.body.redated.wafeqDatedDifferently).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'EXPENSE', wafeqDate: today, cliniceaDate: tomorrow })]));
    const dubai = (await reconcile(today)).find((x: any) => x.clinicId === 'clinic-dxb');
    expect(dubai.status).toBe('MISMATCH');
    expect(dubai.details.differences.netPurchases).toBe('-63.00');

    // Back to the clinic's real timezone: everything lines up again.
    await a.patch(`/api/tenants/${T.id}`, { timezone: 'Asia/Dubai' }).expect(200);
    for (const row of await reconcile(today)) expect([row.status, row.difference]).toEqual(['MATCHED', '0']);
  });
  it('F. an edited expense whose replacement fails once is re-booked on retry, never lost', async () => {
    const v = h.clinicea.createVoucher({ VoucherType: 'Expense', Amount: -105, AccountHead: 'Rent', PaymentMode: 'Cash', TaxName: 'VAT - 5%', PaymentDate: at('10:00') + 'Z', ReferenceNo: 'RENT-F' });
    await poll();
    expect(h.wafeq.expenses.find((x) => x.external_id === `cl-exp-${v.ID}`)?.amount).toBe(105);
    h.clinicea.updateVoucher(v.ID, { Amount: -157.5 });
    // The old expense is deleted, then booking the corrected one fails once.
    h.wafeq.failures.push({ prefix: '/v1/expenses/', method: 'POST', status: 400, remaining: 1 });
    await poll();
    const failed = await h.lastJob(T.id, v.ID);
    expect(failed.status).toBe('FAILED');
    await h.admin().post(`/api/jobs/${failed.id}/retry`).expect(201);
    await h.settle(T.id);
    const booked = h.wafeq.expenses.filter((x) => x.external_id?.startsWith(`cl-exp-${v.ID}`));
    expect(booked.map((x) => x.amount)).toEqual([157.5]);
    expect((await h.lastJob(T.id, v.ID)).status).toBe('SUCCEEDED');
  });
});
