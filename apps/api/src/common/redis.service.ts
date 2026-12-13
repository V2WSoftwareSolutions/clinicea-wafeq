import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { randomBytes } from 'crypto';
import IORedis, { Redis } from 'ioredis';
import { env } from './env';
import { SyncError } from './errors';

const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;
const EXTEND = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;

@Injectable()
export class RedisService implements OnApplicationShutdown {
  readonly client: Redis;
  constructor() {
    // A few retries, then the command fails: during a Redis outage webhooks, the rate limiter and
    // /health answer with an error quickly instead of hanging in the offline queue.
    this.client = new IORedis(env().REDIS_URL, { maxRetriesPerRequest: 3 });
  }
  /**
   * BullMQ needs its own connection per queue/worker. Workers block on Redis and must wait through
   * an outage (`blocking`: retry forever); queue producers fail fast like the shared client.
   */
  duplicate(opts: { blocking?: boolean } = {}): Redis {
    return this.client.duplicate({ maxRetriesPerRequest: opts.blocking ? null : 3 });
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
    // Renew while the work runs (slow vendor calls under rate limiting can outlast the TTL), so a
    // second job never takes the lock and overwrites the same record halfway through.
    const renew = setInterval(() => void this.client.eval(EXTEND, 1, k, token, String(ttl)).catch(() => undefined), Math.max(1000, Math.floor(ttl / 3)));
    renew.unref();
    try {
      return await fn();
    } finally {
      clearInterval(renew);
      await this.client.eval(RELEASE, 1, k, token).catch(() => undefined);
    }
  }

  /** After every onModuleDestroy (the worker drains its jobs there), so running jobs keep their connection. */
  async onApplicationShutdown() {
    await this.client.quit().catch(() => undefined);
  }
}
