/* eslint-disable @typescript-eslint/no-explicit-any */
import type { INestApplication } from '@nestjs/common';
import { execSync } from 'child_process';
import request from 'supertest';
import { MockClinicea } from '../mocks/mock-clinicea';
import { MockWafeq, MockWafeqHub } from '../mocks/mock-wafeq';

/**
 * Boots the real API (NestJS + MariaDB/MySQL + Redis + BullMQ workers) against mock Clinicea and
 * Wafeq servers. Uses the cw_test database and Redis DB 1, both wiped at start.
 */
export class Harness {
  app!: INestApplication;
  clinicea = new MockClinicea();
  hub = new MockWafeqHub();
  wafeq = new MockWafeq();
  prisma: any;
  adminToken = '';

  async start() {
    await this.clinicea.start();
    this.hub.add(this.wafeq);
    await this.hub.start();

    const dbUrl = process.env.TEST_DATABASE_URL ?? 'mysql://cw:cw@127.0.0.1:3306/cw_test';
    Object.assign(process.env, {
      NODE_ENV: 'test',
      DATABASE_URL: dbUrl,
      REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379/1',
      ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'),
      JWT_SECRET: 'test-secret-'.padEnd(48, 'x'),
      CLINICEA_BASE_URL: this.clinicea.url,
      WAFEQ_BASE_URL: this.hub.url,
      PUBLIC_BASE_URL: 'http://127.0.0.1',
      RUN_WORKERS: 'true',
      RUN_SCHEDULERS: 'false',
      WORKER_CONCURRENCY: '4',
      CLINICEA_PER_MINUTE: '1000',
      CLINICEA_PER_HOUR: '10000',
      WAFEQ_PER_MINUTE: '1000',
      RETRY_BACKOFF_SECONDS: '1,1,1,1,1,1',
      HTTP_TIMEOUT_MS: '5000',
      CIRCUIT_THRESHOLD: '20',
      METRICS_TOKEN: 'test-metrics-token-1234',
    });

    // Fresh schema from the committed migration.
    const db = new URL(dbUrl);
    const name = db.pathname.slice(1);
    const mysqlArgs = `-h${db.hostname} -P${db.port || 3306} -u${decodeURIComponent(db.username)} ${db.password ? `-p${decodeURIComponent(db.password)}` : ''}`;
    execSync(`mysql ${mysqlArgs} -e "DROP DATABASE IF EXISTS ${name}; CREATE DATABASE ${name};"`);
    const migDir = `${__dirname}/../../prisma/migrations`;
    for (const m of require('fs').readdirSync(migDir).filter((d: string) => /^\d+_/.test(d)).sort()) {
      execSync(`mysql ${mysqlArgs} ${name} < ${migDir}/${m}/migration.sql`);
    }

    const IORedis = (await import('ioredis')).default;
    const r = new IORedis(process.env.REDIS_URL as string);
    await r.flushdb();
    await r.quit();

    const { resetEnvCache } = await import('../../src/common/env');
    resetEnvCache();
    const { Test } = await import('@nestjs/testing');
    const { AppModule } = await import('../../src/app.module');
    const { configureApp } = await import('../../src/bootstrap');
    const { PrismaService } = await import('../../src/common/prisma.service');
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    this.app = mod.createNestApplication({ bodyParser: false });
    configureApp(this.app);
    await this.app.init();
    this.prisma = this.app.get(PrismaService);

    const bcrypt = await import('bcryptjs');
    await this.prisma.user.create({ data: { email: 'root@test.local', name: 'Root', isSuperAdmin: true, passwordHash: await bcrypt.hash('root-password-1', 4) } });
    this.adminToken = await this.login('root@test.local', 'root-password-1');
    return this;
  }

  async stop() {
    await this.app?.close();
    await this.clinicea.stop();
    await this.hub.stop();
  }

  async redisDel(key: string) {
    const { RedisService } = await import('../../src/common/redis.service');
    await this.app.get(RedisService).client.del(key);
  }

  http() {
    return request(this.app.getHttpServer());
  }

  async login(email: string, password: string) {
    const r = await this.http().post('/api/auth/login').send({ email, password });
    if (r.status !== 200) throw new Error(`login failed ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.accessToken as string;
  }

  as(token: string) {
    const h = this.http();
    const auth = (x: request.Test) => x.set('Authorization', `Bearer ${token}`);
    return {
      get: (u: string) => auth(h.get(u)),
      post: (u: string, b?: any) => auth(h.post(u)).send(b ?? {}),
      put: (u: string, b?: any) => auth(h.put(u)).send(b ?? {}),
      patch: (u: string, b?: any) => auth(h.patch(u)).send(b ?? {}),
      delete: (u: string) => auth(h.delete(u)),
    };
  }

  admin() {
    return this.as(this.adminToken);
  }

  /** Creates a fully configured tenant through the public API, exactly as an admin would. */
  async createTenant(name: string, opts: { wafeq?: MockWafeq; clinicKey?: string; finalize?: boolean; enable?: boolean } = {}) {
    const w = opts.wafeq ?? this.wafeq;
    const a = this.admin();
    const t = (await a.post('/api/tenants', { name, trn: '100123456700003' }).expect(201)).body;
    const c = await a.put(`/api/tenants/${t.id}/connections/clinicea`, { apiKey: opts.clinicKey ?? this.clinicea.apiKey }).expect(200);
    if (!c.body.ok) throw new Error('clinicea connect failed ' + JSON.stringify(c.body));
    const wc = await a.put(`/api/tenants/${t.id}/connections/wafeq`, { apiKey: w.apiKey }).expect(200);
    if (!wc.body.ok) throw new Error('wafeq connect failed ' + JSON.stringify(wc.body));
    const hook = (await a.post(`/api/tenants/${t.id}/connections/clinicea/webhook-token`).expect(201)).body;
    await a
      .put(`/api/tenants/${t.id}/mappings`, {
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
      })
      .expect(200);
    await a
      .put(`/api/tenants/${t.id}/settings`, {
        syncEnabled: opts.enable !== false,
        syncStartDate: '2026-01-01',
        finalizeInvoices: opts.finalize !== false,
      })
      .expect(200);
    return { id: t.id as string, webhookUrl: hook.webhookUrl.replace('http://127.0.0.1', '') as string };
  }

  /** Sends a Clinicea webhook to the API. */
  fire(webhookPath: string, event: string, payload: any) {
    return this.http().post(`${webhookPath}?event=${event}`).send(payload);
  }

  /** Waits until a tenant has no queued or running jobs (or until the timeout). */
  async settle(tenantId: string, timeoutMs = 20000) {
    const start = Date.now();
    for (;;) {
      const busy = await this.prisma.syncJob.count({ where: { tenantId, status: { in: ['PENDING', 'RUNNING', 'WAITING_DEPENDENCY'] }, nextRunAt: { lt: new Date(Date.now() + 5000) } } });
      if (busy === 0) {
        await new Promise((r) => setTimeout(r, 150));
        const again = await this.prisma.syncJob.count({ where: { tenantId, status: { in: ['PENDING', 'RUNNING', 'WAITING_DEPENDENCY'] }, nextRunAt: { lt: new Date(Date.now() + 5000) } } });
        if (again === 0) return;
      }
      if (Date.now() - start > timeoutMs) {
        const jobs = await this.prisma.syncJob.findMany({ where: { tenantId, status: { in: ['PENDING', 'RUNNING', 'WAITING_DEPENDENCY'] } } });
        throw new Error(`Jobs did not settle: ${JSON.stringify(jobs.map((j: any) => [j.entity, j.status, j.errorCode, j.lastError]))}`);
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  jobs(tenantId: string, cliniceaId?: string) {
    return this.prisma.syncJob.findMany({ where: { tenantId, ...(cliniceaId ? { cliniceaId } : {}) }, orderBy: { createdAt: 'asc' } });
  }

  async lastJob(tenantId: string, cliniceaId: string) {
    const js = await this.jobs(tenantId, cliniceaId);
    return js[js.length - 1];
  }
}

export const billPayload = (b: any) => ({ ID: b.ID, InvoiceNo: b.InvoiceNo, BillTotal: b.BillTotal, DataStatus: b.DataStatus, ModifiedDatetime: b.ModifiedDatetime });
export const paymentPayload = (p: any) => ({ ...p });
