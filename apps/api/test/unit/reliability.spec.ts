process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
process.env.JWT_SECRET = 'x'.repeat(40);
process.env.DATABASE_URL = 'mysql://u:p@localhost:3306/db';

/**
 * Reliability rules: worker heartbeats (a slow job is never picked up twice), change-feed paging
 * (a record edited mid-poll can't push another one past the reader), fair queueing between clinics,
 * and per-clinic reconciliation times.
 */
import { HEARTBEAT_MS, JobsService, STALE_HEARTBEAT_MS } from '../../src/sync/jobs.service';
import { nextRead, PollingService } from '../../src/sync/polling.service';
import { backlogPriority, MAX_PRIORITY } from '../../src/sync/queue.service';
import { reconcileDue } from '../../src/sync/worker.service';

type FakeJob = { id: string; tenantId: string; status: string; heartbeatAt: Date | null; updatedAt: Date; nextRunAt?: Date; lastError?: string };

function jobsServiceWith(jobs: FakeJob[], hooks: { afterFind?: () => void } = {}) {
  const woken: string[] = [];
  const prisma = {
    syncJob: {
      findMany: async ({ where }: { where: { status: string; OR?: { heartbeatAt?: unknown; updatedAt?: { lt: Date } }[] } }) => {
        if (where.status !== 'RUNNING') return [];
        const [stale, legacy] = where.OR as [{ heartbeatAt: { lt: Date } }, { heartbeatAt: null; updatedAt: { lt: Date } }];
        const found = jobs
          .filter((j) => j.status === 'RUNNING')
          .filter((j) => (j.heartbeatAt !== null && j.heartbeatAt < stale.heartbeatAt.lt) || (j.heartbeatAt === null && j.updatedAt < legacy.updatedAt.lt))
          .map((j) => ({ ...j }));
        hooks.afterFind?.();
        return found;
      },
      updateMany: async ({ where, data }: { where: { id: string; status: string; heartbeatAt?: Date | null }; data: Partial<FakeJob> }) => {
        const j = jobs.find((x) => x.id === where.id && x.status === where.status);
        if (!j) return { count: 0 };
        if ('heartbeatAt' in where && (j.heartbeatAt?.getTime() ?? null) !== (where.heartbeatAt?.getTime() ?? null)) return { count: 0 };
        Object.assign(j, data);
        return { count: 1 };
      },
      groupBy: async () => [],
      count: async () => 0,
    },
  };
  const queue = { enqueue: async (id: string) => void woken.push(id) };
  const svc = new JobsService(prisma as never, queue as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  return { svc, woken, prisma };
}

describe('worker heartbeat', () => {
  const ago = (ms: number) => new Date(Date.now() - ms);

  it('recovers jobs whose heartbeat stopped, and leaves slow but live jobs alone', async () => {
    const jobs: FakeJob[] = [
      // Running for 30 minutes (the old 10-minute rule would have re-run it) but still beating.
      { id: 'slow', tenantId: 't1', status: 'RUNNING', heartbeatAt: ago(10_000), updatedAt: ago(30 * 60_000) },
      { id: 'dead', tenantId: 't1', status: 'RUNNING', heartbeatAt: ago(STALE_HEARTBEAT_MS + 60_000), updatedAt: ago(STALE_HEARTBEAT_MS + 60_000) },
      // Claimed before heartbeats existed: falls back to the old 10-minute rule.
      { id: 'legacy', tenantId: 't2', status: 'RUNNING', heartbeatAt: null, updatedAt: ago(20 * 60_000) },
      { id: 'fresh-legacy', tenantId: 't2', status: 'RUNNING', heartbeatAt: null, updatedAt: ago(60_000) },
    ];
    const { svc, woken } = jobsServiceWith(jobs);
    const r = await svc.sweep();
    expect(r.recovered).toBe(2);
    expect(woken.sort()).toEqual(['dead', 'legacy']);
    expect(jobs.find((j) => j.id === 'slow')!.status).toBe('RUNNING');
    expect(jobs.find((j) => j.id === 'fresh-legacy')!.status).toBe('RUNNING');
    expect(jobs.find((j) => j.id === 'dead')).toMatchObject({ status: 'PENDING', heartbeatAt: null });
  });

  it('does not recover a job whose heartbeat lands between the check and the update', async () => {
    const jobs: FakeJob[] = [{ id: 'racy', tenantId: 't1', status: 'RUNNING', heartbeatAt: ago(STALE_HEARTBEAT_MS + 5_000), updatedAt: ago(STALE_HEARTBEAT_MS + 5_000) }];
    const { svc, woken } = jobsServiceWith(jobs, { afterFind: () => (jobs[0].heartbeatAt = new Date()) });
    const r = await svc.sweep();
    expect(r.recovered).toBe(0);
    expect(woken).toEqual([]);
    expect(jobs[0].status).toBe('RUNNING');
  });

  it('beats every HEARTBEAT_MS while the job runs, and stops when cleared', async () => {
    jest.useFakeTimers();
    try {
      const jobs: FakeJob[] = [{ id: 'j1', tenantId: 't1', status: 'RUNNING', heartbeatAt: null, updatedAt: new Date() }];
      const { svc, prisma } = jobsServiceWith(jobs);
      const spy = jest.spyOn(prisma.syncJob, 'updateMany');
      const timer = (svc as unknown as { startHeartbeat(id: string): NodeJS.Timeout }).startHeartbeat('j1');
      jest.advanceTimersByTime(HEARTBEAT_MS * 2 + 1);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(spy.mock.calls[0][0]).toMatchObject({ where: { id: 'j1', status: 'RUNNING' } });
      clearInterval(timer);
      jest.advanceTimersByTime(HEARTBEAT_MS * 3);
      expect(spy).toHaveBeenCalledTimes(2);
      // Stale means several missed beats, not one late one.
      expect(STALE_HEARTBEAT_MS).toBeGreaterThanOrEqual(HEARTBEAT_MS * 3);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('change-feed paging', () => {
  const T0 = Date.parse('2026-12-04T08:00:00Z');
  const at = (min: number) => new Date(T0 + min * 60_000);

  it('restarts from the newest time of an in-order page, one second early', () => {
    const r = nextRead(at(0), 1, [at(1), at(2), at(5)]);
    expect(r).toEqual({ since: new Date(at(5).getTime() - 1000), page: 1 });
  });

  it('falls back to the next page number when time order or progress is not certain', () => {
    expect(nextRead(at(0), 3, [at(5), at(2)])).toEqual({ since: at(0), page: 4 }); // not in time order
    expect(nextRead(at(0), 1, [at(1), null])).toEqual({ since: at(0), page: 2 }); // a row without a time
    const same = new Date(at(0).getTime() + 500);
    expect(nextRead(at(0), 1, [same, same])).toEqual({ since: at(0), page: 2 }); // would not move forward
    expect(nextRead(at(0), 2, [])).toEqual({ since: at(0), page: 3 });
  });

  /** A Clinicea-like feed: rows changed after `since`, oldest first, 10 a page. Editing a row moves it to the end. */
  function feed(count: number) {
    const rows = Array.from({ length: count }, (_, i) => ({ ID: `r${i + 1}`, ModifiedDatetime: at(i + 1).toISOString().slice(0, 19) }));
    return {
      page(since: Date, page: number) {
        const changed = rows.filter((r) => Date.parse(r.ModifiedDatetime + 'Z') > since.getTime()).sort((a, b) => a.ModifiedDatetime.localeCompare(b.ModifiedDatetime));
        return changed.slice((page - 1) * 10, page * 10).map((r) => ({ ...r })); // copies, like an HTTP response
      },
      edit(id: string, minute: number) {
        rows.find((r) => r.ID === id)!.ModifiedDatetime = at(minute).toISOString().slice(0, 19);
      },
    };
  }

  it('page numbers alone skip a record when an earlier one is edited mid-poll (the bug)', () => {
    const f = feed(25);
    const since = at(0);
    const seen = new Set(f.page(since, 1).map((r) => r.ID));
    f.edit('r3', 100);
    for (let p = 2; p <= 3; p++) for (const r of f.page(since, p)) seen.add(r.ID);
    expect(seen.has('r11')).toBe(false);
  });

  it('reads every record when one is edited mid-poll', async () => {
    const f = feed(25);
    let cursor: Record<string, unknown> | null = null;
    const prisma = {
      syncCursor: {
        findUnique: async () => cursor,
        create: async ({ data }: { data: Record<string, unknown> }) => (cursor = { pendingSince: null, pendingMax: null, resumePage: 1, ...data }),
        update: async ({ data }: { data: Record<string, unknown> }) => (cursor = { ...cursor, ...data }),
      },
    };
    const svc = new PollingService(prisma as never, {} as never, {} as never, {} as never);
    const seen = new Set<string>();
    let fetches = 0;
    const done = await (svc as unknown as { feed: Function }).feed(
      't1',
      'bills',
      new Date(at(0).getTime() + 5 * 60_000), // the window opens OVERLAP_MS (5 min) earlier: at(0)
      async (since: Date, page: number) => {
        const rows = f.page(since, page);
        if (++fetches === 1) f.edit('r3', 100);
        return rows;
      },
      async (row: { ID: string; ModifiedDatetime: string }) => {
        seen.add(row.ID);
        return new Date(row.ModifiedDatetime + 'Z');
      },
    );
    expect(done).toBe(true);
    for (let i = 1; i <= 25; i++) expect(seen.has(`r${i}`)).toBe(true);
    expect((cursor as unknown as { cursor: Date }).cursor).toEqual(at(100));
  });
});

describe('fair queueing between clinics', () => {
  it('a clinic with nothing waiting goes first; priority grows with the backlog', () => {
    expect(backlogPriority(0)).toBe(1);
    expect(backlogPriority(4999)).toBe(5000);
    expect(backlogPriority(5000)).toBeGreaterThan(backlogPriority(0));
    expect(backlogPriority(-3)).toBe(1);
    expect(backlogPriority(Number.NaN)).toBe(1);
    expect(backlogPriority(10 ** 9)).toBe(MAX_PRIORITY);
  });
});

describe('per-clinic reconciliation time', () => {
  it("reconciles a clinic's previous day once its own clock passes 02:00", () => {
    // Dubai is UTC+4.
    expect(reconcileDue(new Date('2026-12-04T21:30:00Z'), 'Asia/Dubai', null)).toBeNull(); // 01:30 local
    expect(reconcileDue(new Date('2026-12-04T22:30:00Z'), 'Asia/Dubai', null)).toBe('2026-12-04'); // 02:30 local, 5 Dec
    // Riyadh (UTC+3) and New York (UTC-5) close their days at different UTC times.
    expect(reconcileDue(new Date('2026-12-04T22:30:00Z'), 'Asia/Riyadh', null)).toBeNull(); // 01:30 local
    expect(reconcileDue(new Date('2026-12-04T07:30:00Z'), 'America/New_York', null)).toBe('2026-12-03');
    // Half-hour offsets: Kolkata is UTC+5:30.
    expect(reconcileDue(new Date('2026-12-04T20:30:00Z'), 'Asia/Kolkata', null)).toBe('2026-12-04');
  });

  it('runs once a day, and catches up after the workers were down', () => {
    const now = new Date('2026-12-04T22:30:00Z');
    expect(reconcileDue(now, 'Asia/Dubai', '2026-12-04')).toBeNull();
    expect(reconcileDue(now, 'Asia/Dubai', '2026-12-03')).toBe('2026-12-04');
    // Down from 02:00 to 09:00 local: still due at the next hourly check.
    expect(reconcileDue(new Date('2026-12-05T05:30:00Z'), 'Asia/Dubai', '2026-12-03')).toBe('2026-12-04');
  });
});

describe('a failing Clinicea feed does not stop the poll', () => {
  const { SyncError } = require('../../src/common/errors');
  const svc = new PollingService({} as never, {} as never, {} as never, {} as never);
  const guarded = (svc as unknown as { guarded: (f: unknown[], n: string, fn: () => Promise<boolean>) => Promise<boolean> }).guarded.bind(svc);
  it('records the failed feed and carries on (Clinicea getDeletedBills 500, live 2026-12-04)', async () => {
    const failed: { feed: string; error: string }[] = [];
    expect(await guarded(failed, 'deletedBills', async () => { throw new SyncError('TRANSIENT', 'CLINICEA_500', 'getDeletedBills failed with 500'); })).toBe(false);
    expect(await guarded(failed, 'payments', async () => true)).toBe(true);
    expect(failed).toEqual([{ feed: 'deletedBills', error: 'getDeletedBills failed with 500' }]);
  });
  it('still stops for budget and credential problems', async () => {
    await expect(guarded([], 'bills', async () => { throw new SyncError('RATE_LIMITED', 'CLINICEA_BUDGET', 'budget'); })).rejects.toThrow('budget');
    await expect(guarded([], 'bills', async () => { throw new SyncError('AUTH', 'CLINICEA_401', 'key'); })).rejects.toThrow('key');
  });
});

describe('deleted bills come from the v3 feed (live 2026-12-04)', () => {
  const { isDeletedBill, REFUND_DELAY_MS } = require('../../src/sync/polling.service');
  it('reads IsDeleted / DataStatus 3 as deleted', () => {
    expect(isDeletedBill({ IsDeleted: true, DataStatus: 3 })).toBe(true);
    expect(isDeletedBill({ IsDeleted: false, DataStatus: 3 })).toBe(true);
    expect(isDeletedBill({ IsDeleted: false, DataStatus: 2 })).toBe(false);
    expect(isDeletedBill({})).toBe(false);
  });
  it('refunds wait long enough for the receipt of the same poll', () => {
    expect(REFUND_DELAY_MS).toBeGreaterThanOrEqual(30_000);
  });
});
