import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { redact } from '../common/redact';

export interface Actor {
  userId?: string;
  email?: string;
  ip?: string;
}

@Injectable()
export class AuditService {
  private readonly log = new Logger('Audit');
  constructor(private readonly prisma: PrismaService) {}

  async record(action: string, opts: { tenantId?: string | null; actor?: Actor; target?: string; details?: unknown } = {}) {
    try {
      await this.prisma.auditLog.create({
        data: {
          action,
          tenantId: opts.tenantId ?? null,
          actorUserId: opts.actor?.userId,
          actorEmail: opts.actor?.email,
          ip: opts.actor?.ip,
          target: opts.target,
          details: opts.details === undefined ? undefined : (redact(opts.details) as object),
        },
      });
    } catch (e) {
      // Auditing must never break the action itself, but it must be visible.
      this.log.error(`Failed to write audit entry ${action}: ${(e as Error).message}`);
    }
  }
}
