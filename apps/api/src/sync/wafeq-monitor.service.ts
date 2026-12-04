import { Injectable, Logger } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { fmt, toFils } from '../common/money';
import { PrismaService } from '../common/prisma.service';
import { ConnectionsService } from '../integrations/connections.service';

/**
 * Read-only Wafeq monitoring (Wafeq has no webhooks for normal invoicing, so this polls).
 * It only updates the middleware's own status/drift fields. It never writes to Wafeq and never
 * writes anything back to Clinicea.
 */
@Injectable()
export class WafeqMonitorService {
  private readonly log = new Logger('WafeqMonitor');
  constructor(
    private readonly prisma: PrismaService,
    private readonly connections: ConnectionsService,
    private readonly audit: AuditService,
  ) {}

  async checkTenant(tenantId: string) {
    const wafeq = await this.connections.wafeq(tenantId);
    const cur = await this.prisma.syncCursor.findUnique({ where: { tenantId_feed: { tenantId, feed: 'wafeq-monitor' } } });
    const since = cur?.cursor ?? new Date(Date.now() - 7 * 86400_000);
    const started = new Date();
    const out = { checked: 0, drift: 0 };

    const invoices = await wafeq.listInvoices({ modified_ts_after: since.toISOString() });
    for (const inv of invoices) {
      if (!inv.external_id?.startsWith('cl-bill-')) continue;
      const link = await this.prisma.externalLink.findFirst({ where: { tenantId, entityType: 'INVOICE', wafeqId: inv.id } });
      if (!link) continue;
      out.checked++;
      const notes: string[] = [];
      if (link.amount !== null && toFils(link.amount) !== toFils(inv.amount)) notes.push(`total changed in Wafeq: ${fmt(toFils(link.amount))} -> ${fmt(toFils(inv.amount))}`);
      if (link.wafeqStatus && link.wafeqStatus !== inv.status && link.wafeqStatus !== 'DELETED') notes.push(`status changed in Wafeq: ${link.wafeqStatus} -> ${inv.status}`);
      await this.prisma.externalLink.update({ where: { id: link.id }, data: { wafeqStatus: inv.status, drift: notes.length ? notes.join('; ') : null } });
      if (notes.length) {
        out.drift++;
        await this.audit.record('wafeq.drift_detected', { tenantId, target: inv.invoice_number, details: { notes } });
      }
    }

    // Links whose Wafeq document no longer exists (deleted by hand): checked for recently synced invoices.
    const recent = await this.prisma.externalLink.findMany({
      where: { tenantId, entityType: 'INVOICE', OR: [{ wafeqStatus: null }, { wafeqStatus: { not: 'DELETED' } }], lastSyncedAt: { gt: new Date(Date.now() - 3 * 86400_000) } },
      take: 30,
      orderBy: { lastSyncedAt: 'desc' },
    });
    for (const l of recent) {
      const inv = await wafeq.getInvoice(l.wafeqId);
      if (!inv) {
        out.drift++;
        await this.prisma.externalLink.update({ where: { id: l.id }, data: { drift: 'Deleted in Wafeq by hand' } });
        await this.audit.record('wafeq.drift_detected', { tenantId, target: l.reference ?? l.wafeqId, details: { notes: ['deleted in Wafeq'] } });
      }
    }

    await this.prisma.syncCursor.upsert({
      where: { tenantId_feed: { tenantId, feed: 'wafeq-monitor' } },
      create: { tenantId, feed: 'wafeq-monitor', cursor: started },
      update: { cursor: started },
    });
    this.log.log(`Tenant ${tenantId}: ${JSON.stringify(out)}`);
    return out;
  }
}
