import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Actor, AuditService } from '../audit/audit.service';
import { CryptoService } from '../common/crypto.service';
import { env } from '../common/env';
import { SyncError } from '../common/errors';
import { PrismaService } from '../common/prisma.service';
import { RateLimiterService } from '../common/rate-limiter.service';
import { RedisService } from '../common/redis.service';

/** Redis key of the cached Wafeq dropdown lists (MappingService); cleared when the connection changes. */
export const wafeqLookupsKey = (tenantId: string) => `lookups:wafeq:${tenantId}`;
import { Prisma } from '../generated/prisma/client';
import { CliniceaClient, cliniceaTaxKey } from './clinicea.client';
import type { CliniceaBill, CliniceaClinic, CliniceaTax } from './clinicea.types';
import { WafeqClient } from './wafeq.client';

/** Builds API clients from a tenant's encrypted credentials, and manages those credentials. */
@Injectable()
export class ConnectionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly limiter: RateLimiterService,
    private readonly audit: AuditService,
    private readonly redis?: RedisService,
  ) {}

  async clinicea(tenantId: string): Promise<CliniceaClient> {
    const c = await this.prisma.cliniceaConnection.findUnique({ where: { tenantId } });
    if (!c?.apiKeyEnc) throw new SyncError('CONFIGURATION', 'CLINICEA_NOT_CONNECTED', 'Clinicea is not connected for this clinic yet');
    return new CliniceaClient(tenantId, this.crypto.decrypt(c.apiKeyEnc), this.limiter);
  }

  async wafeq(tenantId: string): Promise<WafeqClient> {
    const c = await this.prisma.wafeqConnection.findUnique({ where: { tenantId } });
    if (!c?.apiKeyEnc) throw new SyncError('CONFIGURATION', 'WAFEQ_NOT_CONNECTED', 'Wafeq is not connected for this clinic yet');
    return new WafeqClient(tenantId, this.crypto.decrypt(c.apiKeyEnc), this.limiter, c.organizationId);
  }

  /** Public view: never includes key material, only the last 4 characters. */
  async view(tenantId: string) {
    const [c, w] = await Promise.all([
      this.prisma.cliniceaConnection.findUnique({ where: { tenantId } }),
      this.prisma.wafeqConnection.findUnique({ where: { tenantId } }),
    ]);
    return {
      clinicea: {
        status: c?.status ?? 'NOT_CONFIGURED',
        apiKeyLast4: c?.apiKeyLast4 ?? null,
        headOrgId: c?.headOrgId ?? null,
        lastTestedAt: c?.lastTestedAt ?? null,
        lastError: c?.lastError ?? null,
        webhookConfigured: !!c?.webhookTokenHash,
        webhookTokenSetAt: c?.webhookTokenSetAt ?? null,
      },
      wafeq: {
        status: w?.status ?? 'NOT_CONFIGURED',
        apiKeyLast4: w?.apiKeyLast4 ?? null,
        organizationId: w?.organizationId ?? null,
        organizationName: w?.organizationName ?? null,
        hasVatTrn: w?.hasVatTrn ?? null,
        lastTestedAt: w?.lastTestedAt ?? null,
        lastError: w?.lastError ?? null,
      },
    };
  }

  async setClinicea(tenantId: string, apiKey: string, actor: Actor) {
    await this.ensureTenant(tenantId);
    const key = apiKey.trim();
    if (key.length < 8) throw new BadRequestException('That API key looks too short');
    await this.prisma.cliniceaConnection.upsert({
      where: { tenantId },
      create: { tenantId, apiKeyEnc: this.crypto.encrypt(key), apiKeyLast4: key.slice(-4), status: 'NOT_CONFIGURED' },
      update: { apiKeyEnc: this.crypto.encrypt(key), apiKeyLast4: key.slice(-4), status: 'NOT_CONFIGURED', lastError: null },
    });
    await this.audit.record('connection.clinicea.key_set', { tenantId, actor, details: { last4: key.slice(-4) } });
    return this.testClinicea(tenantId);
  }

  /**
   * Clinic and tax lists from Clinicea, kept on the connection. Clinicea allows a full-history
   * getChanges only once per feed (a repeat is a 409), so the first call stores everything and
   * later calls only fetch rows changed since the last refresh. `maxAgeMs` skips the call entirely
   * while the stored lists are fresh, which also saves the tenant's Clinicea call budget.
   */
  async refreshReference(tenantId: string, opts: { maxAgeMs?: number } = {}) {
    // One refresh per clinic at a time: two "Test connection" clicks at once must not both spend the
    // one-time full download (the second would get a 409 and its caller nothing).
    if (!this.redis) return this.refreshReferenceLocked(tenantId, opts);
    return this.redis.withLock(`${tenantId}:clinicea-reference`, () => this.refreshReferenceLocked(tenantId, opts), { ttlMs: 60_000, waitMs: 90_000 });
  }

  private async refreshReferenceLocked(tenantId: string, opts: { maxAgeMs?: number }) {
    const conn = await this.prisma.cliniceaConnection.findUnique({ where: { tenantId } });
    let clinics = (conn?.clinicsJson as unknown as CliniceaClinic[] | null) ?? null;
    let taxes = (conn?.taxesJson as unknown as CliniceaTax[] | null) ?? null;
    const syncedAt = conn?.referenceSyncedAt ?? null;
    if (syncedAt && opts.maxAgeMs !== undefined && Date.now() - syncedAt.getTime() < opts.maxAgeMs) {
      return { clinics: clinics ?? [], taxes: taxes ?? [], backfillMissed: false };
    }

    const client = await this.clinicea(tenantId);
    const started = new Date();
    // 10 minutes of overlap so a row changed during the previous refresh is not missed.
    const since = syncedAt ? new Date(syncedAt.getTime() - 10 * 60_000) : undefined;
    let backfillMissed = false;

    const load = async <T extends { ID: string; IsDeleted?: boolean }>(current: T[] | null, fetch: (s?: Date) => Promise<T[]>): Promise<T[]> => {
      let rows: T[];
      if (current) {
        rows = await fetch(since ?? new Date(started.getTime() - 86_400_000));
      } else {
        try {
          rows = await fetch(undefined);
        } catch (e) {
          // The one-time backfill was used up by an earlier call that did not keep its result.
          if ((e as SyncError).code !== 'CLINICEA_BACKFILL_DONE') throw e;
          backfillMissed = true;
          rows = await fetch(new Date(started.getTime() - 86_400_000));
        }
      }
      const byId = new Map((current ?? []).map((r) => [r.ID, r]));
      for (const r of rows) (r.IsDeleted ? byId.delete(r.ID) : byId.set(r.ID, r));
      return [...byId.values()];
    };

    // Each list is saved as soon as it arrives: Clinicea gives the full list only once, so a failure
    // reading the second must not throw away the first.
    clinics = await load(clinics, (s) => client.getClinicChanges(s));
    await this.prisma.cliniceaConnection.update({ where: { tenantId }, data: { clinicsJson: clinics as unknown as Prisma.InputJsonValue } });
    taxes = await load(taxes, (s) => client.getTaxChanges(s));
    const head = clinics.find((c) => c.IsHeadOrganization) ?? clinics[0];
    await this.prisma.cliniceaConnection.update({
      where: { tenantId },
      data: {
        clinicsJson: clinics as unknown as Prisma.InputJsonValue,
        taxesJson: taxes as unknown as Prisma.InputJsonValue,
        referenceSyncedAt: started,
        ...(head ? { headOrgId: head.HeadOrganisationID || head.ID } : {}),
      },
    });
    return { clinics, taxes, backfillMissed };
  }

  /**
   * Finds clinics and tax rates on recent bills and adds them to the stored lists. Needed when
   * Clinicea's one-time full organisation/tax feed was already used: without it nothing could be
   * mapped, and sync cannot be switched on until something is mapped. Reads a recent window only
   * (allowed by Clinicea) and at most a few bill details, to stay inside the call budget.
   */
  async discoverFromRecentBills(tenantId: string, days = 30) {
    const client = await this.clinicea(tenantId);
    const since = new Date(Date.now() - days * 86_400_000);
    const bills = (await client.getBillChanges(since, 1)).filter((b) => !b.IsDeleted);
    const clinics = new Map<string, CliniceaClinic>();
    const taxes = new Map<string, CliniceaTax>();
    const addItems = (items: CliniceaBill['BillItems']) => {
      for (const i of items ?? []) {
        const key = cliniceaTaxKey(i);
        if (key && !taxes.has(key)) taxes.set(key, { ID: key, Name: i.TaxName, TaxPercentage: i.TaxRate !== undefined && i.TaxRate !== null ? String(i.TaxRate) : undefined });
      }
    };
    for (const b of bills) {
      if (b.OrganisationID && !clinics.has(b.OrganisationID)) clinics.set(b.OrganisationID, { ID: b.OrganisationID, Name: b.OrganisationName });
      addItems(b.BillItems);
    }
    // The changes feed may omit line items: read the details of a few bills to find their taxes.
    for (const b of bills.filter((x) => !x.BillItems?.length).slice(0, 5)) addItems((await client.getBill(b.ID))?.BillItems);

    const conn = await this.prisma.cliniceaConnection.findUnique({ where: { tenantId } });
    const merge = <T extends { ID: string }>(stored: T[] | null, found: Map<string, T>) => {
      const byId = new Map((stored ?? []).map((r) => [r.ID, r]));
      for (const [id, r] of found) if (!byId.has(id)) byId.set(id, r);
      return [...byId.values()];
    };
    const allClinics = merge(conn?.clinicsJson as unknown as CliniceaClinic[] | null, clinics);
    const allTaxes = merge(conn?.taxesJson as unknown as CliniceaTax[] | null, taxes);
    await this.prisma.cliniceaConnection.update({
      where: { tenantId },
      data: { clinicsJson: allClinics as unknown as Prisma.InputJsonValue, taxesJson: allTaxes as unknown as Prisma.InputJsonValue },
    });
    return { clinics: allClinics, taxes: allTaxes, billsSeen: bills.length };
  }

  async testClinicea(tenantId: string) {
    try {
      const client = await this.clinicea(tenantId);
      await client.ping();
      const { clinics } = await this.refreshReference(tenantId);
      await this.prisma.cliniceaConnection.update({
        where: { tenantId },
        data: { status: 'CONNECTED', lastError: null, lastTestedAt: new Date() },
      });
      return {
        ok: true,
        clinics: clinics.length,
        warning: clinics.length === 0
          ? 'The key works, but Clinicea returned no clinics (its one-time full clinic list was already used). Clinics will appear as their bills arrive, or ask support@clinicea.com to re-authorise a full backfill.'
          : undefined,
      };
    } catch (e) {
      const msg = (e as Error).message;
      await this.prisma.cliniceaConnection.updateMany({ where: { tenantId }, data: { status: 'ERROR', lastError: msg, lastTestedAt: new Date() } });
      return { ok: false, error: msg };
    }
  }

  async setWafeq(tenantId: string, apiKey: string, organizationId: string | undefined, actor: Actor) {
    await this.ensureTenant(tenantId);
    const key = apiKey.trim();
    if (key.length < 8) throw new BadRequestException('That API key looks too short');
    await this.prisma.wafeqConnection.upsert({
      where: { tenantId },
      create: { tenantId, apiKeyEnc: this.crypto.encrypt(key), apiKeyLast4: key.slice(-4), organizationId: organizationId || null },
      update: { apiKeyEnc: this.crypto.encrypt(key), apiKeyLast4: key.slice(-4), organizationId: organizationId || null, lastError: null },
    });
    await this.audit.record('connection.wafeq.key_set', { tenantId, actor, details: { last4: key.slice(-4), organizationId } });
    return this.testWafeq(tenantId);
  }

  async selectWafeqOrganization(tenantId: string, organizationId: string, actor: Actor) {
    await this.prisma.wafeqConnection.update({ where: { tenantId }, data: { organizationId } });
    await this.audit.record('connection.wafeq.organization_selected', { tenantId, actor, details: { organizationId } });
    return this.testWafeq(tenantId);
  }

  async testWafeq(tenantId: string) {
    // New key, other organisation or a re-test: the cached account lists may belong to something else.
    await this.redis?.client.del(wafeqLookupsKey(tenantId)).catch(() => undefined);
    try {
      const client = await this.wafeq(tenantId);
      const orgs = await client.listOrganizations().catch(() => []);
      const org = await client.getOrganization();
      const name = typeof org.name === 'string' ? org.name : org.name?.en ?? org.friendly_name ?? 'Wafeq organisation';
      const trn = org.financial_settings?.tax_registration_number ?? org.tax_registration_number;
      await this.prisma.wafeqConnection.update({
        where: { tenantId },
        data: {
          status: 'CONNECTED',
          lastError: null,
          lastTestedAt: new Date(),
          organizationName: name,
          organizationId: (await this.prisma.wafeqConnection.findUnique({ where: { tenantId } }))?.organizationId ?? org.id ?? null,
          hasVatTrn: !!trn,
        },
      });
      return { ok: true, organizationName: name, hasVatTrn: !!trn, organizations: orgs.map((o) => ({ id: o.id, name: typeof o.name === 'string' ? o.name : o.name?.en })) };
    } catch (e) {
      const msg = (e as Error).message;
      await this.prisma.wafeqConnection.updateMany({ where: { tenantId }, data: { status: 'ERROR', lastError: msg, lastTestedAt: new Date() } });
      return { ok: false, error: msg };
    }
  }

  /**
   * Clinicea webhooks carry no signature, so each tenant's webhook URL holds a 32-byte random
   * token. Only its SHA-256 is stored; the URL is shown once.
   */
  async rotateWebhookToken(tenantId: string, actor: Actor) {
    await this.ensureTenant(tenantId);
    const token = this.crypto.randomToken(32);
    await this.prisma.cliniceaConnection.upsert({
      where: { tenantId },
      create: { tenantId, webhookTokenHash: this.crypto.sha256(token), webhookTokenSetAt: new Date() },
      update: { webhookTokenHash: this.crypto.sha256(token), webhookTokenSetAt: new Date() },
    });
    await this.audit.record('connection.clinicea.webhook_token_rotated', { tenantId, actor });
    const base = `${env().PUBLIC_BASE_URL.replace(/\/$/, '')}/webhooks/clinicea/${tenantId}/${token}`;
    return {
      webhookUrl: base,
      perEvent: [
        { module: 'Billing', operation: 'Add', url: `${base}?event=bill.add` },
        { module: 'Billing', operation: 'Edit', url: `${base}?event=bill.edit` },
        { module: 'Billing', operation: 'Cancel', url: `${base}?event=bill.cancel` },
        { module: 'Billing', operation: 'Delete', url: `${base}?event=bill.delete` },
        { module: 'Payment', operation: 'Add', url: `${base}?event=payment.add` },
        { module: 'Payment', operation: 'Edit', url: `${base}?event=payment.edit` },
        { module: 'Payment', operation: 'Cancel', url: `${base}?event=payment.cancel` },
        { module: 'Payment', operation: 'Delete', url: `${base}?event=payment.delete` },
      ],
    };
  }

  private async ensureTenant(tenantId: string) {
    const t = await this.prisma.tenant.findUnique({ where: { id: tenantId } });
    if (!t) throw new NotFoundException('This clinic was not found, or you don’t have access to it.');
    return t;
  }
}
