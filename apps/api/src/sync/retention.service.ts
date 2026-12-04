import { Injectable, Logger } from '@nestjs/common';
import { env } from '../common/env';
import { PrismaService } from '../common/prisma.service';

/**
 * Data minimisation. Webhook payloads can carry patient names and phone numbers; once processed
 * they are only needed for troubleshooting, so their bodies are erased after DATA_RETENTION_DAYS
 * (the row stays for the audit trail). Succeeded/skipped job history is deleted after
 * JOB_RETENTION_DAYS. Failed and dead jobs, links, snapshots and the audit log are kept: they are
 * the financial record of what was posted to Wafeq.
 */
@Injectable()
export class RetentionService {
  private readonly log = new Logger('Retention');
  constructor(private readonly prisma: PrismaService) {}

  async run(now = new Date()) {
    const dataCut = new Date(now.getTime() - env().DATA_RETENTION_DAYS * 86400_000);
    const jobCut = new Date(now.getTime() - env().JOB_RETENTION_DAYS * 86400_000);
    let scrubbed = 0;
    let jobs = 0;
    // Batches keep each statement short so the sync workers are never blocked for long.
    for (;;) {
      const batch = await this.prisma.webhookEvent.findMany({ where: { receivedAt: { lt: dataCut }, OR: [{ note: null }, { note: { not: 'payload erased' } }] } /* NOT alone skips NULL notes */, select: { id: true }, take: 1000 });
      if (!batch.length) break;
      const r = await this.prisma.webhookEvent.updateMany({ where: { id: { in: batch.map((b) => b.id) } }, data: { payload: {}, note: 'payload erased' } });
      scrubbed += r.count;
    }
    for (;;) {
      const batch = await this.prisma.syncJob.findMany({ where: { status: { in: ['SUCCEEDED', 'SKIPPED'] }, finishedAt: { lt: jobCut } }, select: { id: true }, take: 1000 });
      if (!batch.length) break;
      const r = await this.prisma.syncJob.deleteMany({ where: { id: { in: batch.map((b) => b.id) } } });
      jobs += r.count;
    }
    const tokens = await this.prisma.refreshToken.deleteMany({ where: { expiresAt: { lt: now } } });
    this.log.log(`Erased ${scrubbed} webhook payloads, deleted ${jobs} old jobs and ${tokens.count} expired sessions`);
    return { scrubbed, jobs, tokens: tokens.count };
  }
}
