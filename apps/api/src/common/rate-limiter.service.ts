import { Injectable } from '@nestjs/common';
import { RedisService } from './redis.service';

export interface Window {
  /** Bucket name, e.g. "clinicea:min" */
  name: string;
  limit: number;
  windowMs: number;
}

/**
 * Sliding-window limiter in Redis, one budget per tenant and per vendor.
 * Clinicea: 20/min and 300/hour per account (we stay below with 15 and 250).
 * Wafeq: 60/min per organisation and document type (we use 50).
 * Returns 0 when a call may go ahead now, otherwise the milliseconds to wait.
 */
@Injectable()
export class RateLimiterService {
  private readonly script = `
    local now = tonumber(ARGV[1])
    local wait = 0
    local n = (#KEYS)
    for i = 1, n do
      local limit = tonumber(ARGV[1 + (i-1)*2 + 1])
      local win = tonumber(ARGV[1 + (i-1)*2 + 2])
      redis.call('ZREMRANGEBYSCORE', KEYS[i], 0, now - win)
      local count = redis.call('ZCARD', KEYS[i])
      if count >= limit then
        local oldest = redis.call('ZRANGE', KEYS[i], 0, 0, 'WITHSCORES')
        local w = tonumber(oldest[2]) + win - now
        if w > wait then wait = w end
      end
    end
    if wait > 0 then return wait end
    for i = 1, n do
      local win = tonumber(ARGV[1 + (i-1)*2 + 2])
      redis.call('ZADD', KEYS[i], now, ARGV[#ARGV] .. ':' .. i)
      redis.call('PEXPIRE', KEYS[i], win)
    end
    return 0
  `;

  constructor(private readonly redis: RedisService) {}

  async tryAcquire(scope: string, windows: Window[]): Promise<number> {
    const keys = windows.map((w) => `rl:${scope}:${w.name}`);
    const args: (string | number)[] = [Date.now()];
    for (const w of windows) args.push(w.limit, w.windowMs);
    args.push(`${Date.now()}-${Math.random().toString(36).slice(2)}`);
    const res = await this.redis.client.eval(this.script, keys.length, ...keys, ...args);
    return Number(res);
  }

  /** Waits up to maxWaitMs for a slot; returns false if the budget is still exhausted. */
  async acquire(scope: string, windows: Window[], maxWaitMs = 5000): Promise<{ ok: boolean; waitMs: number }> {
    const started = Date.now();
    for (;;) {
      const wait = await this.tryAcquire(scope, windows);
      if (wait === 0) return { ok: true, waitMs: 0 };
      if (Date.now() - started + wait > maxWaitMs) return { ok: false, waitMs: wait };
      await new Promise((r) => setTimeout(r, wait + 5));
    }
  }
}
