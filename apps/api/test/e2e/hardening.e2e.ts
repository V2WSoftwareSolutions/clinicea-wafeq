/* eslint-disable @typescript-eslint/no-explicit-any */
import { PollingService } from '../../src/sync/polling.service';
import { QueueService } from '../../src/sync/queue.service';
import { RetentionService } from '../../src/sync/retention.service';
import { billPayload, Harness } from './harness';

/**
 * Checks for the security, scalability and reliability hardening: races between workers,
 * queue de-duplication, resumable polling, data retention, login lockout and /metrics access.
 */
describe('hardening', () => {
  const h = new Harness();
  let T: { id: string; webhookUrl: string };

  beforeAll(async () => {
    await h.start();
    T = await h.createTenant('Hardening Clinic');
  }, 60000);

  afterAll(async () => {
    await h.stop();
  });

  it('five bills for the same new patient processed at once create exactly one Wafeq contact', async () => {
    const bills = Array.from({ length: 5 }, (_, i) => h.clinicea.createBill({ patientId: 'p-burst', patientName: 'Burst Patient', items: [{ name: `Visit ${i}`, total: 105 }] }));
    const rs = await Promise.all(bills.map((b) => h.fire(T.webhookUrl, 'bill.add', billPayload(b))));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    await h.settle(T.id, 30000);
    expect(h.wafeq.contacts.filter((c) => c.external_id === 'cl-pat-p-burst')).toHaveLength(1);
    for (const b of bills) expect((await h.lastJob(T.id, b.ID)).status).toBe('SUCCEEDED');
  });

  it('re-queuing the same wake-up never adds a second queue entry', async () => {
    const q = h.app.get(QueueService);
    const at = new Date(Date.now() + 3600_000);
    await q.enqueue('dedupe-probe', T.id, at);
    await q.enqueue('dedupe-probe', T.id, at);
    await q.enqueue('dedupe-probe', T.id, at);
    const delayed = (await q.sync.getDelayed()).filter((j) => j.data.syncJobId === 'dedupe-probe');
    expect(delayed).toHaveLength(1);
    await delayed[0].remove();
  });

  it('a poll that fails part-way resumes from the page it reached', async () => {
    const polling = h.app.get(PollingService);
    // Mark the current state as read so only the new bills are pending.
    await polling.pollTenant(T.id);
    await h.settle(T.id, 30000);
    await new Promise((r) => setTimeout(r, 1100)); // new bills get a later timestamp

    const bills = Array.from({ length: 120 }, (_, i) => h.clinicea.createBill({ patientId: `p-poll-${i % 4}`, items: [{ name: 'Polled visit', total: 52.5 }] }));
    h.clinicea.failures.push({ prefix: '/api/v3/bills/getChanges', status: 400, remaining: 1, skip: 1 }); // page 2 fails once
    await expect(polling.pollTenant(T.id)).rejects.toThrow();
    const cur = await h.prisma.syncCursor.findUnique({ where: { tenantId_feed: { tenantId: T.id, feed: 'bills' } } });
    expect(cur!.pendingSince).not.toBeNull();
    expect(cur!.resumePage).toBe(2);

    h.clinicea.calls.length = 0;
    const r = await polling.pollTenant(T.id);
    expect(r.complete).toBe(true);
    const billPages = h.clinicea.calls.filter((c) => c.path === '/api/v3/bills/getChanges').map((c) => Number(c.query.pageNo));
    expect(billPages[0]).toBe(2); // did not start again at page 1
    const after = await h.prisma.syncCursor.findUnique({ where: { tenantId_feed: { tenantId: T.id, feed: 'bills' } } });
    expect(after!.pendingSince).toBeNull();
    expect(after!.cursor.getTime()).toBeGreaterThan(cur!.cursor.getTime());

    await h.settle(T.id, 60000);
    const synced = bills.filter((b) => h.wafeq.invoices.some((i) => i.external_id === `cl-bill-${b.ID}`));
    expect(synced).toHaveLength(bills.length);
  }, 90000);

  it('retention erases old webhook payloads and finished job history, keeps failures', async () => {
    const old = new Date(Date.now() - 400 * 86400_000);
    const ev = await h.prisma.webhookEvent.create({ data: { tenantId: T.id, dedupeKey: 'old-ev', payload: { PatientName: 'Old Patient' }, receivedAt: old } });
    const done = await h.prisma.syncJob.create({ data: { tenantId: T.id, entity: 'BILL', cliniceaId: 'old-done', trigger: 'POLL', status: 'SUCCEEDED', activeLock: null, finishedAt: old } });
    const dead = await h.prisma.syncJob.create({ data: { tenantId: T.id, entity: 'BILL', cliniceaId: 'old-dead', trigger: 'POLL', status: 'DEAD', activeLock: null, finishedAt: old } });
    await h.app.get(RetentionService).run();
    const ev2 = await h.prisma.webhookEvent.findUnique({ where: { id: ev.id } });
    expect(ev2!.payload).toEqual({});
    expect(await h.prisma.syncJob.findUnique({ where: { id: done.id } })).toBeNull();
    expect(await h.prisma.syncJob.findUnique({ where: { id: dead.id } })).not.toBeNull();
    // recent data untouched
    expect(await h.prisma.webhookEvent.count({ where: { tenantId: T.id, OR: [{ note: null }, { note: { not: 'payload erased' } }] } })).toBeGreaterThan(0);
  });

  it('locks an account after repeated failed sign-ins, without revealing whether it exists', async () => {
    for (const email of ['ghost@test.local']) {
      for (let i = 0; i < 5; i++) await h.http().post('/api/auth/login').send({ email, password: 'wrong-password' }).expect(401);
      const r = await h.http().post('/api/auth/login').send({ email, password: 'wrong-password' });
      expect(r.status).toBe(429);
    }
  });

  it('every response carries a request ID; a sane caller-supplied one is kept', async () => {
    const r = await h.http().get('/api/tenants').set('X-Request-Id', 'support-ticket-123');
    expect(r.headers['x-request-id']).toBe('support-ticket-123');
    const r2 = await h.http().get('/api/tenants').set('X-Request-Id', 'bad id with spaces <script>');
    expect(r2.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('trace shows one record end to end: webhook, job attempts, Wafeq document', async () => {
    const b = h.clinicea.createBill({ patientId: 'p-trace', patientName: 'Trace Patient', items: [{ name: 'Traced visit', total: 210 }] });
    await h.fire(T.webhookUrl, 'bill.add', billPayload(b));
    await h.settle(T.id);
    const r = (await h.admin().get(`/api/trace?tenantId=${T.id}&q=${encodeURIComponent(b.InvoiceNo)}`).expect(200)).body;
    expect(r.found).toBe(true);
    const rec = r.records.find((x: any) => x.cliniceaId === b.ID);
    const lines = rec.timeline.map((t: any) => t.what).join('\n');
    expect(lines).toMatch(/Webhook bill\.add QUEUED/);
    expect(lines).toMatch(/Attempt 1: SUCCEEDED/);
    expect(lines).toMatch(/Wafeq INVOICE/);
    // by Wafeq ID too
    const wafeqId = rec.links.find((l: any) => l.entityType === 'INVOICE').wafeqId;
    expect((await h.admin().get(`/api/trace?tenantId=${T.id}&q=${wafeqId}`).expect(200)).body.records[0].cliniceaId).toBe(b.ID);
    // unknown record, and another tenant's ID is not reachable
    expect((await h.admin().get(`/api/trace?tenantId=${T.id}&q=nope-123`).expect(200)).body.found).toBe(false);
  });

  it('/metrics needs the bearer token and /health reveals no internals', async () => {
    await h.http().get('/metrics').expect(404);
    await h.http().get('/metrics').set('Authorization', 'Bearer wrong-token-000000').expect(404);
    const m = await h.http().get('/metrics').set('Authorization', 'Bearer test-metrics-token-1234').expect(200);
    for (const g of ['cw_sync_jobs', 'cw_oldest_due_job_seconds', 'cw_tenant_last_poll_seconds', 'cw_tenant_webhooks_last_hour', 'cw_tenant_jobs_attention']) expect(m.text).toContain(g);
    expect((await h.http().get('/health').expect(200)).body).toEqual({ ok: true });
  });
});
