import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { randomBytes } from 'crypto';
import IORedis, { Redis } from 'ioredis';
import { env } from './env';
import { SyncError } from './errors';

const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

@Injectable()
export class RedisService implements OnModuleDestroy {
  readonly client: Redis;
  constructor() {
    this.client = new IORedis(env().REDIS_URL, { maxRetriesPerRequest: null });
  }
  /** BullMQ needs its own connection per queue/worker. */
  duplicate(): Redis {
    return this.client.duplicate();
  }

  /**
   * Distributed mutex (SET NX PX + compare-and-delete release), shared by every worker process.
   * Used where two jobs for different Clinicea records touch the same Wafeq record at the same
   * time: creating a patient's contact, applying credit to an invoice. If the lock stays busy the
   * job fails as TRANSIENT and is retried, so nothing is lost.
   */
  async withLock<T>(key: string, fn: () => Promise<T>, opts: { ttlMs?: number; waitMs?: number } = {}): Promise<T> {
    const ttl = opts.ttlMs ?? 30_000;
    const deadline = Date.now() + (opts.waitMs ?? 10_000);
    const token = randomBytes(16).toString('hex');
    const k = `lock:${key}`;
    for (;;) {
      if (await this.client.set(k, token, 'PX', ttl, 'NX')) break;
      if (Date.now() > deadline) throw new SyncError('TRANSIENT', 'LOCK_BUSY', `Another job is updating the same record (${key}); will retry`);
      await new Promise((r) => setTimeout(r, 50 + Math.random() * 100));
    }
    try {
      return await fn();
    } finally {
      await this.client.eval(RELEASE, 1, k, token).catch(() => undefined);
    }
  }

  async onModuleDestroy() {
    await this.client.quit().catch(() => undefined);
  }
}
