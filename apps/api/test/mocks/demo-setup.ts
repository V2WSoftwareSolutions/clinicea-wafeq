/* eslint-disable no-console */
/**
 * Creates a fully configured demo tenant against the mock servers (npm run mock) through the
 * public API, then generates clinic activity. Usage:
 *   API_URL=http://localhost:3000 ADMIN_EMAIL=... ADMIN_PASSWORD=... npx ts-node --transpile-only test/mocks/demo-setup.ts
 */
import 'dotenv/config';
import { DEMO_KEYS } from './demo-keys';

const API = process.env.API_URL ?? 'http://localhost:3000';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(method: string, path: string, token: string | null, body?: unknown): Promise<any> {
  const r = await fetch(API + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(j)}`);
  return j;
}

async function main() {
  const email = process.env.ADMIN_EMAIL ?? process.env.SEED_ADMIN_EMAIL;
  const password = process.env.ADMIN_PASSWORD ?? process.env.SEED_ADMIN_PASSWORD;
  const { accessToken: t } = await call('POST', '/api/auth/login', null, { email, password });
  const tenant = await call('POST', '/api/tenants', t, { name: 'Demo Clinics (sandbox)', legalName: 'Demo Medical Centre LLC', trn: '100123456700003', contactEmail: 'finance@demo-clinic.example' });
  await call('PUT', `/api/tenants/${tenant.id}/connections/clinicea`, t, { apiKey: DEMO_KEYS.clinicea });
  await call('PUT', `/api/tenants/${tenant.id}/connections/wafeq`, t, { apiKey: DEMO_KEYS.wafeq });
  const hook = await call('POST', `/api/tenants/${tenant.id}/connections/clinicea/webhook-token`, t);
  await call('PUT', `/api/tenants/${tenant.id}/mappings`, t, {
    clinics: [
      { cliniceaClinicId: 'clinic-dxb', clinicName: 'Dubai Clinic', wafeqCostCenterId: 'cc_dubai', wafeqBranchId: 'br_main', enabled: true },
      { cliniceaClinicId: 'clinic-shj', clinicName: 'Sharjah Clinic', wafeqCostCenterId: 'cc_sharjah', placeOfSupply: 'SHARJAH', enabled: true },
    ],
    taxes: [
      { cliniceaTaxId: 'ctax-vat5', cliniceaName: 'VAT 5%', ratePercent: 5, wafeqTaxRateId: 'tax_vat5' },
      { cliniceaTaxId: 'ctax-exempt', cliniceaName: 'Exempt', ratePercent: 0, wafeqTaxRateId: 'tax_exempt' },
    ],
    income: [
      { itemType: '*', itemCategory: '*', wafeqAccountId: 'acc_services' },
      { itemType: 'Inventory', itemCategory: '*', wafeqAccountId: 'acc_pharmacy' },
    ],
    paymentModes: [
      { paymentMode: 'Cash', wafeqAccountId: 'acc_cash' },
      { paymentMode: 'Card', wafeqAccountId: 'acc_card' },
      { paymentMode: 'Bank Transfer', wafeqAccountId: 'acc_bank' },
    ],
  });
  await call('PUT', `/api/tenants/${tenant.id}/settings`, t, { syncEnabled: true, syncStartDate: new Date().toISOString().slice(0, 10) });
  console.log(`Demo tenant ${tenant.id} ready. Generating activity...`);
  const r = await fetch('http://127.0.0.1:4011/simulate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ webhookUrl: hook.webhookUrl, count: Number(process.env.DEMO_COUNT ?? 14) }) });
  console.log(await r.json());
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
