import { Injectable } from '@nestjs/common';
import { CryptoService } from '../../common/crypto.service';
import { fromFils, toFils } from '../../common/money';
import { PrismaService } from '../../common/prisma.service';
import type { CliniceaBill, CliniceaPayment } from '../../integrations/clinicea.types';
import { billFinancialHash, BillKind, classifyPayment, paymentHash, snapshotDates } from '../classify';
import type { SyncContext } from '../sync-context';

/** external_id conventions: deterministic, so a lost response can always be found again in Wafeq. */
export const ext = {
  patient: (id: string) => `cl-pat-${id}`,
  corporate: (id: string) => `cl-corp-${id}`,
  bill: (id: string) => `cl-bill-${id}`,
  creditNote: (billId: string, reason: string) => `cl-cn-${billId}-${reason}`,
  payment: (id: string) => `cl-pay-${id}`,
};

export type LinkEntity = 'CONTACT' | 'INVOICE' | 'CREDIT_NOTE' | 'PAYMENT';

/**
 * A bill's VAT for reconciliation: lines summed with their signs, then made positive. An exchange's
 * new bill carries the returned item as -1 and +1 lines (live data, 2026-12-04); summing their
 * sizes counted its VAT twice and reconciliation reported a VAT difference that wasn't real.
 */
export function billTaxTotal(bill: Pick<CliniceaBill, 'BillItems'>): number {
  const fils = (bill.BillItems ?? []).reduce((s, i) => s + toFils(i.TaxAmount ?? 0), 0);
  return fromFils(Math.abs(fils));
}

/**
 * Persistence shared by the sales-side sync: the Clinicea -> Wafeq links (what was posted where),
 * the snapshots of the Clinicea records read, and idempotency keys for Wafeq writes.
 */
@Injectable()
export class LinkStore {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
  ) {}

  key(ctx: SyncContext, ...parts: string[]) {
    return this.crypto.idempotencyKey(ctx.tenantId, ...parts);
  }

  get(ctx: SyncContext, entityType: LinkEntity, cliniceaId: string) {
    return this.prisma.externalLink.findUnique({ where: { tenantId_entityType_cliniceaId: { tenantId: ctx.tenantId, entityType, cliniceaId } } });
  }

  mark(id: string, data: Record<string, unknown>) {
    return this.prisma.externalLink.update({ where: { id }, data: { ...data, lastSyncedAt: new Date() } });
  }

  async save(
    ctx: SyncContext,
    entityType: LinkEntity,
    cliniceaId: string,
    w: { id: string; external_id: string; status?: string },
    o: { sourceHash?: string; amount?: number; tax?: number; clinicId?: string; docDate?: string | null; reference?: string; related?: string | null; contact?: string | null },
  ) {
    const data = {
      wafeqId: w.id,
      externalId: w.external_id,
      wafeqStatus: w.status ?? null,
      sourceHash: o.sourceHash ?? null,
      amount: o.amount !== undefined ? fromFils(o.amount) : null,
      taxAmount: o.tax !== undefined ? fromFils(o.tax) : null,
      clinicId: o.clinicId ?? null,
      docDate: o.docDate ? new Date(o.docDate + 'T00:00:00Z') : null,
      reference: o.reference ?? null,
      relatedCliniceaId: o.related ?? null,
      contactWafeqId: o.contact ?? null,
      lastSyncedAt: new Date(),
    };
    return this.prisma.externalLink.upsert({
      where: { tenantId_entityType_cliniceaId: { tenantId: ctx.tenantId, entityType, cliniceaId } },
      create: { tenantId: ctx.tenantId, entityType, cliniceaId, ...data },
      update: data,
    });
  }

  /** The credit note that reversed a bill (cancelled, exchanged or deleted), if any. */
  findReversal(ctx: SyncContext, billId: string) {
    return this.prisma.externalLink.findFirst({
      where: { tenantId: ctx.tenantId, entityType: 'CREDIT_NOTE', cliniceaId: { in: [`${billId}:cancel`, `${billId}:exchange`, `${billId}:delete`] } },
    });
  }

  /** The credit note issued when a bill was cancelled or exchanged (not deleted). */
  findCancellation(ctx: SyncContext, billId: string) {
    return this.prisma.externalLink.findFirst({ where: { tenantId: ctx.tenantId, entityType: 'CREDIT_NOTE', cliniceaId: { in: [`${billId}:cancel`, `${billId}:exchange`] } } });
  }

  /** The invoice of the new bill of an exchange, found from the original bill. */
  exchangeChild(ctx: SyncContext, originalBillId: string) {
    return this.prisma.externalLink.findFirst({ where: { tenantId: ctx.tenantId, entityType: 'INVOICE', relatedCliniceaId: originalBillId } });
  }

  /** Credit notes issued to a Wafeq contact, oldest first. */
  creditNotesOf(ctx: SyncContext, contactWafeqId: string) {
    return this.prisma.externalLink.findMany({ where: { tenantId: ctx.tenantId, entityType: 'CREDIT_NOTE', contactWafeqId }, orderBy: { createdAt: 'asc' } });
  }

  /** Clinicea bill ID from its invoice number, using the bills already synced. */
  async billIdByNumber(ctx: SyncContext, invoiceNo: string | undefined) {
    if (!invoiceNo) return null;
    const s = await this.prisma.sourceSnapshot.findFirst({ where: { tenantId: ctx.tenantId, kind: 'BILL', reference: invoiceNo }, select: { cliniceaId: true } });
    return s?.cliniceaId ?? null;
  }

  // ------------------------------------------------------------------ snapshots

  async snapshotBill(ctx: SyncContext, bill: CliniceaBill, kind: BillKind) {
    const data = {
      clinicId: bill.OrganisationID ?? null,
      ...snapshotDates('BILL', kind, bill as object as Record<string, unknown>, ctx.timezone),
      docType: kind,
      total: Math.abs(Number(bill.BillTotal ?? 0)),
      tax: billTaxTotal(bill),
      isDeleted: kind === 'DELETED',
      hash: billFinancialHash(bill),
      reference: bill.InvoiceNo ?? null,
      raw: bill as object,
    };
    await this.prisma.sourceSnapshot.upsert({
      where: { tenantId_kind_cliniceaId: { tenantId: ctx.tenantId, kind: 'BILL', cliniceaId: bill.ID } },
      create: { tenantId: ctx.tenantId, kind: 'BILL', cliniceaId: bill.ID, ...data },
      update: data,
    });
  }

  async snapshotPayment(ctx: SyncContext, p: CliniceaPayment) {
    const kind = classifyPayment(p);
    const data = {
      clinicId: p.OrganisationID ?? null,
      ...snapshotDates('PAYMENT', kind, p as object as Record<string, unknown>, ctx.timezone),
      docType: kind,
      total: Math.abs(Number(p.PaymentPaidAmt ?? 0)),
      isDeleted: kind === 'VOID',
      hash: paymentHash(p),
      reference: p.PaymentReceiptNo ?? null,
      raw: p as object,
    };
    await this.prisma.sourceSnapshot.upsert({
      where: { tenantId_kind_cliniceaId: { tenantId: ctx.tenantId, kind: 'PAYMENT', cliniceaId: p.ID } },
      create: { tenantId: ctx.tenantId, kind: 'PAYMENT', cliniceaId: p.ID, ...data },
      update: data,
    });
  }

  /** Marks a bill Clinicea no longer returns as deleted on the last copy held, dated `today`. */
  async markBillDeleted(ctx: SyncContext, billId: string, today: string) {
    await this.prisma.sourceSnapshot.updateMany({
      where: { tenantId: ctx.tenantId, kind: 'BILL', cliniceaId: billId, isDeleted: false },
      data: { docType: 'DELETED', isDeleted: true, reversalDate: new Date(today + 'T00:00:00Z') },
    });
  }

  /** Whether this bill's deletion has already been recorded (from the change feed or a delete event). */
  async snapshotDeleted(ctx: SyncContext, billId: string) {
    const s = await this.prisma.sourceSnapshot.findUnique({ where: { tenantId_kind_cliniceaId: { tenantId: ctx.tenantId, kind: 'BILL', cliniceaId: billId } }, select: { isDeleted: true } });
    return !!s?.isDeleted;
  }

  async snapshotRaw(ctx: SyncContext, billId: string) {
    const s = await this.prisma.sourceSnapshot.findUnique({ where: { tenantId_kind_cliniceaId: { tenantId: ctx.tenantId, kind: 'BILL', cliniceaId: billId } } });
    return s?.raw ?? null;
  }
}
