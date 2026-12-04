import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Queue } from 'bullmq';
import { RedisService } from '../common/redis.service';

export const SYNC_QUEUE = 'cw-sync';
export const SCHEDULER_QUEUE = 'cw-scheduler';

/** BullMQ's lowest priority (priorities run 1 = first .. 2^21). */
export const MAX_PRIORITY = 2_097_152;

/**
 * Queue priority from the tenant's backlog (PENDING jobs). A tenant with nothing waiting gets 1,
 * so its next bill goes ahead of a clinic that is catching up on thousands; within one tenant the
 * order is unchanged. Approximates round-robin between tenants without one queue per tenant.
 */
export function backlogPriority(pending: number): number {
  const n = Number.isFinite(pending) && pending > 0 ? Math.floor(pending) : 0;
  return Math.min(MAX_PRIORITY, n + 1);
}

/** BullMQ queues. Job data always carries tenantId; the DB SyncJob row is the source of truth. */
@Injectable()
export class QueueService implements OnModuleDestroy {
  readonly sync: Queue;
  readonly scheduler: Queue;

  constructor(redis: RedisService) {
    this.sync = new Queue(SYNC_QUEUE, { connection: redis.duplicate() });
    this.scheduler = new Queue(SCHEDULER_QUEUE, { connection: redis.duplicate() });
  }

  /**
   * Queue entries are only wake-up calls: the worker claims the SyncJob row atomically
   * (PENDING -> RUNNING), so an extra entry can never run a job twice.
   * The BullMQ job ID is derived from the row ID and its scheduled time, so re-queuing the same
   * wake-up (the sweeper, a retried webhook) is ignored by BullMQ instead of piling up entries.
   */
  async enqueue(syncJobId: string, tenantId: string, runAt: Date, tag = '', priority = 1) {
    await this.sync.add(
      'sync',
      { syncJobId, tenantId },
      {
        jobId: `${syncJobId}.${runAt.getTime()}${tag ? '.' + tag : ''}`,
        delay: Math.max(0, runAt.getTime() - Date.now()),
        priority: backlogPriority(priority - 1),
        removeOnComplete: true,
        removeOnFail: 500,
        attempts: 1,
      },
    );
  }

  async onModuleDestroy() {
    await Promise.allSettled([this.sync.close(), this.scheduler.close()]);
  }
}
