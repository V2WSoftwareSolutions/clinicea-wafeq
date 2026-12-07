import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { CryptoService } from '../common/crypto.service';
import { PrismaService } from '../common/prisma.service';
import { JobsService } from '../sync/jobs.service';

/** How long after a webhook its job first runs. Clinicea's API was seen lagging its webhooks by a few seconds. */
const WEBHOOK_DELAY_MS = 10_000;
/** A Clinicea record ID. */
export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Parsed ={ module: 'bill' | 'payment' | 'other'; operation: string; id: string | null; billIds: string[]; reference?: string; modified?: string };

/**
 * Clinicea webhook intake. Clinicea documents no signature, no retry policy and no payload schema,
 * so the event is treated only as a trigger: it is authenticated by the secret token in the URL,
 * stored as received, de-duplicated, and turned into a job that re-reads the record from the API.
 */
@Injectable()
export class WebhooksService {
  private readonly log = new Logger('Webhooks');
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly jobs: JobsService,
  ) {}

  async receive(tenantId: string, token: string, event: string | undefined, body: unknown) {
    const conn = await this.prisma.cliniceaConnection.findUnique({ where: { tenantId }, include: { tenant: true } });
    const valid = !!conn?.webhookTokenHash && /^[A-Za-z0-9_-]{20,100}$/.test(token) && this.crypto.safeEqualHex(conn.webhookTokenHash, this.crypto.sha256(token));
    if (!valid) {
      this.log.warn(`Rejected webhook for tenant ${tenantId.slice(0, 8)}…: bad token`);
      // Same answer for unknown tenant and wrong token.
      throw new NotFoundException();
    }

    const payload = (Array.isArray(body) ? body[0] : body) ?? {};
    const parsed = parse(event, payload as Record<string, unknown>);
    // Events with no record ID are never synced: each is stored once as "ignored", not as a repeat of another.
    const dedupeKey = parsed.id
      ? this.crypto.sha256([parsed.module, parsed.operation, parsed.id, parsed.modified ?? this.crypto.sha256(JSON.stringify(payload))].join('|'))
      : this.crypto.sha256(`no-id|${randomUUID()}`);

    let ev;
    try {
      ev = await this.prisma.webhookEvent.create({
        data: { tenantId, dedupeKey, module: parsed.module, operation: parsed.operation, cliniceaId: parsed.id, payload: payload as object },
      });
    } catch (e) {
      if (/Unique constraint|P2002|Duplicate entry/i.test((e as Error).message)) {
        this.log.log({ msg: `Duplicate ${parsed.module}.${parsed.operation} ${parsed.id ?? ''} ignored`, module: parsed.module, operation: parsed.operation, cliniceaId: parsed.id });
        return { received: true, duplicate: true };
      }
      throw e;
    }

    const tenant = conn!.tenant;
    if (tenant.status === 'DISABLED') {
      this.log.warn({ msg: 'Webhook for a disabled tenant ignored', webhookEventId: ev.id });
      await this.prisma.webhookEvent.update({ where: { id: ev.id }, data: { status: 'IGNORED', note: 'Tenant disabled' } });
      return { received: true, ignored: true };
    }
    // Clinicea record IDs are GUIDs. Anything else is never passed on to Clinicea's API: an odd ID
    // there can come back as 403, which would read as bad credentials and pause the whole clinic.
    if (parsed.id && !GUID.test(parsed.id)) {
      this.log.warn({ msg: 'Webhook ignored: record ID is not a Clinicea ID', webhookEventId: ev.id });
      await this.prisma.webhookEvent.update({ where: { id: ev.id }, data: { status: 'IGNORED', note: 'Record ID is not a Clinicea ID (GUID)' } });
      return { received: true, ignored: true };
    }
    parsed.billIds = parsed.billIds.filter((b) => GUID.test(b));
    if (parsed.module === 'other' || !parsed.id) {
      this.log.warn({ msg: `Webhook ignored: not a billing/payment event or no record ID (event=${event ?? '-'})`, webhookEventId: ev.id, payloadKeys: Object.keys(payload as object).slice(0, 20) });
      await this.prisma.webhookEvent.update({ where: { id: ev.id }, data: { status: 'IGNORED', note: 'Not a billing or payment event, or no record ID' } });
      return { received: true, ignored: true };
    }

    // Paused tenants still queue work: jobs wait until the tenant is active again. Nothing is dropped.
    // Clinicea calls the webhook before its own API shows the change, so give it a head start. The job
    // still checks (and waits again) if the record it reads is older than this event.
    let job;
    if (parsed.module === 'bill') {
      const entity = parsed.operation === 'delete' ? 'DELETED_BILL' : 'BILL';
      const context = { webhook: { operation: parsed.operation, modified: parsed.modified } };
      job = (await this.jobs.enqueue(tenantId, entity, parsed.id, 'WEBHOOK', { reference: parsed.reference, context, delayMs: WEBHOOK_DELAY_MS })).job;
    } else {
      job = (await this.jobs.enqueue(tenantId, 'PAYMENT', parsed.id, 'WEBHOOK', { reference: parsed.reference, context: { billIds: parsed.billIds, payload, untrusted: true }, delayMs: WEBHOOK_DELAY_MS })).job;
    }
    await this.prisma.webhookEvent.update({ where: { id: ev.id }, data: { status: 'QUEUED', jobId: job.id } });
    this.log.log({ msg: `Webhook ${parsed.module}.${parsed.operation} ${parsed.reference ?? parsed.id} queued`, webhookEventId: ev.id, jobId: job.id, cliniceaId: parsed.id });
    return { received: true, jobId: job.id };
  }
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : undefined;
}

/** Works out what the event is about from the ?event= hint (set per webhook in Clinicea) or the payload shape. */
export function parse(event: string | undefined, p: Record<string, unknown>): Parsed {
  const [hintModule, hintOp] = (event ?? '').toLowerCase().split('.');
  const looksPayment = 'PaymentReceiptNo' in p || 'PaymentPaidAmt' in p || 'BillPay' in p || 'PaymentMode' in p;
  const looksBill = 'InvoiceNo' in p || 'BillItems' in p || 'BillTotal' in p || 'BillDate' in p;
  const module: Parsed['module'] =
    hintModule === 'bill' || hintModule === 'billing' ? 'bill' : hintModule === 'payment' ? 'payment' : looksPayment ? 'payment' : looksBill ? 'bill' : 'other';
  const dataStatus = Number(p.DataStatus);
  const operation =
    hintOp ||
    (p.IsDeleted === true || dataStatus === 3 ? 'delete' : dataStatus === 1 ? 'add' : dataStatus === 2 ? 'edit' : /cancel/i.test(String(p.BillStatus ?? p.PaymentType ?? '')) ? 'cancel' : 'change');
  const id = str(p.ID) ?? str(module === 'bill' ? p.BillID ?? p.BillingID ?? p.billingID : p.PaymentID ?? p.paymentID) ?? null;
  const billIds =
    module === 'payment'
      ? ([...new Set([...((p.BillPay as { BillingID?: string }[] | undefined) ?? []).map((b) => b.BillingID), str(p.PaymentBillID), str(p.BillID)].filter(Boolean))] as string[])
      : [];
  return {
    module,
    operation,
    id,
    billIds,
    reference: str(module === 'bill' ? p.InvoiceNo : p.PaymentReceiptNo),
    modified: str(p.ModifiedDatetime),
  };
}
