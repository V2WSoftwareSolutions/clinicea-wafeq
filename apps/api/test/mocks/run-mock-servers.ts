/* eslint-disable no-console */
/**
 * Demo / local-dev sandbox: mock Clinicea on :4010 and mock Wafeq on :4020, plus a small control
 * API on :4011 that creates realistic clinic activity and sends the webhooks to the middleware.
 * Point the API at them with CLINICEA_BASE_URL=http://127.0.0.1:4010 and WAFEQ_BASE_URL=http://127.0.0.1:4020/v1.
 * Never use against real accounts.
 */
import express from 'express';
import { MockClinicea } from './mock-clinicea';
import { MockWafeq, MockWafeqHub } from './mock-wafeq';

import { DEMO_KEYS } from './demo-keys';

const SERVICES = [
  { name: 'GP Consultation', total: 315 },
  { name: 'Specialist Consultation', total: 525 },
  { name: 'Dermatology Review', total: 420 },
  { name: 'Laser Hair Removal - Full Face', total: 892.5 },
  { name: 'HydraFacial', total: 787.5 },
  { name: 'Blood Test - CBC', total: 157.5 },
  { name: 'Vitamin D Test', total: 210 },
  { name: 'Physiotherapy Session', total: 367.5 },
];
const PRODUCTS = [
  { name: 'Sunscreen SPF 50', total: 136.5, type: 'Inventory', category: 'Pharmacy' },
  { name: 'Vitamin C Serum', total: 241.5, type: 'Inventory', category: 'Pharmacy' },
];
const PATIENTS = [
  ['p-1001', 'Aisha Rahman'],
  ['p-1002', 'Omar Haddad'],
  ['p-1003', 'Fatima Al Mansoori'],
  ['p-1004', 'Rahul Menon'],
  ['p-1005', 'Sara Ibrahim'],
  ['p-1006', 'Daniel Costa'],
];

async function main() {
  const clinicea = await new MockClinicea(DEMO_KEYS.clinicea).start(4010);
  const hub = new MockWafeqHub();
  hub.add(new MockWafeq({ apiKey: DEMO_KEYS.wafeq }));
  await hub.start(4020);

  const pick = <T>(a: T[]) => a[Math.floor(Math.random() * a.length)];
  const ctl = express();
  ctl.use(express.json());
  ctl.post('/simulate', async (req, res) => {
    const webhookUrl: string = req.body.webhookUrl;
    const count = Math.min(Number(req.body.count ?? 12), 100);
    const log: string[] = [];
    const fire = async (event: string, payload: Record<string, unknown>) => {
      await clinicea.fire(webhookUrl, event, payload);
      await new Promise((r) => setTimeout(r, 120));
    };
    for (let i = 0; i < count; i++) {
      const [pid, pname] = pick(PATIENTS);
      const items = [pick(SERVICES), ...(Math.random() < 0.35 ? [pick(PRODUCTS)] : [])];
      const b = clinicea.createBill({ patientId: pid, patientName: pname, clinicId: Math.random() < 0.7 ? 'clinic-dxb' : 'clinic-shj', items });
      await fire('bill.add', { ID: b.ID, InvoiceNo: b.InvoiceNo, DataStatus: 1, ModifiedDatetime: b.ModifiedDatetime });
      const r = Math.random();
      if (r < 0.6) {
        const p = clinicea.createPayment({ amount: b.BillTotal, allocations: [{ billId: b.ID, amount: b.BillTotal }], mode: pick(['Cash', 'Card', 'Card', 'Bank Transfer']), patientId: pid });
        await fire('payment.add', p);
      } else if (r < 0.8) {
        const part = Math.round(b.BillTotal * 0.4 * 100) / 100;
        const p = clinicea.createPayment({ amount: part, allocations: [{ billId: b.ID, amount: part }], mode: 'Card', patientId: pid });
        await fire('payment.add', p);
      }
      log.push(`${b.InvoiceNo} ${b.BillTotal}`);
    }
    // One cancellation, one return with refund, and one bill whose tax isn't mapped (shows a failure to fix).
    const c = clinicea.createBill({ items: [pick(SERVICES)], patientId: 'p-1001', patientName: 'Aisha Rahman' });
    await fire('bill.add', { ID: c.ID, InvoiceNo: c.InvoiceNo });
    clinicea.updateBill(c.ID, { BillStatus: 'Cancelled' });
    await fire('bill.cancel', { ID: c.ID, InvoiceNo: c.InvoiceNo, BillStatus: 'Cancelled' });
    const o = clinicea.createBill({ items: [SERVICES[1], PRODUCTS[1]], patientId: 'p-1002', patientName: 'Omar Haddad' });
    await fire('bill.add', { ID: o.ID, InvoiceNo: o.InvoiceNo });
    const op = clinicea.createPayment({ amount: o.BillTotal, allocations: [{ billId: o.ID, amount: o.BillTotal }], mode: 'Card', patientId: 'p-1002' });
    await fire('payment.add', op);
    const ret = clinicea.createBill({ type: 'Sale Return', parentId: o.ID, items: [PRODUCTS[1]], patientId: 'p-1002', patientName: 'Omar Haddad' });
    await fire('bill.add', { ID: ret.ID, InvoiceNo: ret.InvoiceNo });
    const refund = clinicea.createPayment({ amount: 241.5, type: 'IssueRefund', allocations: [{ billId: ret.ID, amount: 241.5 }], mode: 'Card', patientId: 'p-1002' });
    await fire('payment.add', refund);
    const bad = clinicea.createBill({ items: [{ name: 'Lab test (new tax code)', total: 105 }], patientId: 'p-1003', patientName: 'Fatima Al Mansoori' });
    bad.BillItems[0].TaxID = 'ctax-lab-vat';
    bad.BillItems[0].TaxName = 'VAT 5% (Lab)';
    await fire('bill.add', { ID: bad.ID, InvoiceNo: bad.InvoiceNo });
    res.json({ created: log.length + 4, bills: log });
  });
  ctl.listen(4011, '127.0.0.1');
  console.log('Mock Clinicea  http://127.0.0.1:4010  api_key:', DEMO_KEYS.clinicea);
  console.log('Mock Wafeq     http://127.0.0.1:4020/v1  Api-Key:', DEMO_KEYS.wafeq);
  console.log('Demo control   POST http://127.0.0.1:4011/simulate {"webhookUrl": "...", "count": 12}');
}

main();
