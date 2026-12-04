process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
process.env.JWT_SECRET = 'x'.repeat(40);
process.env.DATABASE_URL = 'mysql://u:p@localhost:3306/db';

import { HttpException } from '@nestjs/common';
import { asSyncError, SyncError } from '../../src/common/errors';
import { AppLogger, withLogContext } from '../../src/common/logger';
import { AllExceptionsFilter, maskPath } from '../../src/common/request-context';

describe('logging', () => {
  const logger = new AppLogger({ level: 'debug', format: 'json' });

  it('attaches the request/job context to every line and redacts secrets', () => {
    const rec = withLogContext({ requestId: 'req-1', tenantId: 't-1' }, () =>
      withLogContext({ jobId: 'j-1' }, () => logger.format('log', { msg: 'called Wafeq', headers: { Authorization: 'Api-Key abc123' }, apiKey: 'k-999' }, ['Vendor'])),
    );
    expect(rec).toMatchObject({ level: 'info', context: 'Vendor', msg: 'called Wafeq', requestId: 'req-1', tenantId: 't-1', jobId: 'j-1', apiKey: '[REDACTED]' });
    expect(JSON.stringify(rec)).not.toContain('abc123');
    expect(JSON.stringify(rec)).not.toContain('k-999');
  });

  it('keeps the stack of an error', () => {
    const rec = logger.format('error', { msg: 'boom', err: new TypeError('x is undefined') }, ['Jobs']);
    expect(rec.error).toBe('x is undefined');
    expect(String(rec.stack)).toContain('TypeError');
  });

  it('context does not leak between unrelated work', () => {
    withLogContext({ jobId: 'a' }, () => undefined);
    expect(logger.format('log', 'free', []).jobId).toBeUndefined();
  });

  it('masks the webhook token in paths', () => {
    expect(maskPath('/webhooks/clinicea/0b4c6a0e-1111-2222-3333-444455556666/SeCrEtToKeN123456789xyz?event=bill.add')).toBe('/webhooks/clinicea/0b4c6a0e-1111-2222-3333-444455556666/***?event=bill.add');
    expect(maskPath('/api/jobs?page=2')).toBe('/api/jobs?page=2');
  });

  it('unexpected errors keep their type in the code path', () => {
    const e = asSyncError(new TypeError("Cannot read properties of undefined (reading 'id')"));
    expect(e.code).toBe('UNEXPECTED');
    expect(e.message).toContain('TypeError');
  });
});

describe('unhandled errors', () => {
  function host(headers: Record<string, string> = {}) {
    const res: any = { statusCode: 0, body: null, headers: { 'X-Request-Id': 'rid-42', ...headers } };
    res.status = (s: number) => ((res.statusCode = s), res);
    res.json = (b: unknown) => ((res.body = b), res);
    res.getHeader = (k: string) => res.headers[k];
    const req = { method: 'GET', originalUrl: '/api/x' };
    return { res, h: { switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }) } as any };
  }

  it('answers 500 with the request ID and no internals', () => {
    const f = new AllExceptionsFilter();
    const { res, h } = host();
    const spy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    f.catch(new Error('ECONNREFUSED 10.0.0.5:3306 password=hunter2'), h);
    spy.mockRestore();
    expect(res.statusCode).toBe(500);
    expect(res.body.requestId).toBe('rid-42');
    expect(JSON.stringify(res.body)).not.toMatch(/ECONNREFUSED|hunter2|at /);
  });

  it('answers a Clinicea/Wafeq problem with what happened, not an anonymous 500', () => {
    const f = new AllExceptionsFilter();
    const { res, h } = host();
    res.setHeader = (k: string, v: string) => (res.headers[k] = v);
    const spy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    f.catch(new SyncError('RATE_LIMITED', 'WAFEQ_BUDGET', 'Wafeq settings budget used up for now', undefined, 12_300), h);
    expect(res.statusCode).toBe(429);
    expect(res.headers['Retry-After']).toBe('13');
    expect(res.body).toMatchObject({ code: 'WAFEQ_BUDGET', requestId: 'rid-42' });
    expect(res.body.message).toMatch(/budget used up.*13 seconds/);
    f.catch(new SyncError('TRANSIENT', 'WAFEQ_503', 'Wafeq is unavailable'), h);
    expect(res.statusCode).toBe(502);
    f.catch(new SyncError('CONFIGURATION', 'CLINICEA_NOT_CONNECTED', 'Clinicea is not connected for this tenant'), h);
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toBe('Clinicea is not connected for this tenant');
    spy.mockRestore();
  });

  it('leaves ordinary HTTP errors (4xx) to Nest', () => {
    const f = new AllExceptionsFilter();
    const sup = jest.spyOn(Object.getPrototypeOf(AllExceptionsFilter.prototype), 'catch').mockImplementation(() => undefined);
    const { res, h } = host();
    f.catch(new HttpException('nope', 403), h);
    expect(sup).toHaveBeenCalled();
    expect(res.statusCode).toBe(0);
    sup.mockRestore();
  });
});
