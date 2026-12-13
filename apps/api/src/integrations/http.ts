import { Logger } from '@nestjs/common';
import { env } from '../common/env';
import { redact } from '../common/redact';
import { SyncError } from '../common/errors';

export interface HttpResult<T> {
  status: number;
  data: T;
  headers: Headers;
}

export interface HttpCall {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
  /** 404 returns { status: 404, data: null } instead of throwing. */
  allow404?: boolean;
  vendor: 'Clinicea' | 'Wafeq';
}

const log = new Logger('Vendor');
/** Response headers vendors commonly use for their own request ID; logged if present, for support tickets. */
const VENDOR_ID_HEADERS = ['x-request-id', 'x-correlation-id', 'request-id', 'x-amzn-requestid'];

/**
 * One HTTP call with timeout and error classification (TRANSIENT / RATE_LIMITED / AUTH / VALIDATION).
 * Every call is logged (debug when it succeeds, warn when it fails) with vendor, method, path
 * (secrets redacted), status and duration. Request and response bodies are not logged here
 * (patient data); a failed call's response body is kept in the job's error details instead.
 */
export async function httpCall<T>(c: HttpCall): Promise<HttpResult<T>> {
  const started = Date.now();
  try {
    const r = await doCall<T>(c);
    log.debug({ msg: `${c.vendor} ${c.method} ${redact(path(c.url))} ${r.status}`, vendor: c.vendor, status: r.status, durationMs: Date.now() - started, vendorRequestId: vendorId(r.headers) });
    return r;
  } catch (e) {
    const err = e as SyncError & { status?: number; vendorRequestId?: string };
    log.warn({ msg: `${c.vendor} ${c.method} ${redact(path(c.url))} failed: ${err.code}`, vendor: c.vendor, status: err.status, errorCode: err.code, durationMs: Date.now() - started, vendorRequestId: err.vendorRequestId });
    throw e;
  }
}

function vendorId(h: Headers): string | undefined {
  for (const k of VENDOR_ID_HEADERS) {
    const v = h.get(k);
    if (v) return v.slice(0, 100);
  }
  return undefined;
}

async function doCall<T>(c: HttpCall): Promise<HttpResult<T>> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), env().HTTP_TIMEOUT_MS);
  let res: Response;
  let text: string;
  // The timeout covers the whole call, body included: a server that sends headers and then stalls
  // must not hold a worker slot for ever.
  try {
    res = await fetch(c.url, {
      method: c.method,
      headers: { Accept: 'application/json', ...(c.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...c.headers },
      body: c.body !== undefined ? JSON.stringify(c.body) : undefined,
      signal: ctrl.signal,
    });
    text = await res.text();
  } catch (e) {
    const msg = (e as Error).name === 'AbortError' ? 'timed out' : (e as Error).message;
    throw new SyncError('TRANSIENT', `${c.vendor.toUpperCase()}_UNREACHABLE`, `${c.vendor} ${c.method} ${redact(path(c.url))} ${msg}`);
  } finally {
    clearTimeout(timer);
  }

  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (res.ok) return { status: res.status, data: data as T, headers: res.headers };
  if (res.status === 404 && c.allow404) return { status: 404, data: null as T, headers: res.headers };

  try {
    throwFor(c, res, data);
  } catch (e) {
    Object.assign(e as object, { status: res.status, vendorRequestId: vendorId(res.headers) });
    throw e;
  }
  throw new Error('unreachable');
}

function throwFor(c: HttpCall, res: Response, data: unknown): never {
  const rid = vendorId(res.headers);
  const where = `${c.vendor} ${c.method} ${redact(path(c.url))}${rid ? ` [${c.vendor} request ${rid}]` : ''}`;
  const detail = typeof data === 'string' ? data.slice(0, 500) : data;
  if (res.status === 429) {
    const ra = Number(res.headers.get('retry-after'));
    const retryMs = Number.isFinite(ra) && ra > 0 ? ra * 1000 : 60_000;
    throw new SyncError('RATE_LIMITED', `${c.vendor.toUpperCase()}_429`, `${where} rate limited`, detail, retryMs);
  }
  if (res.status === 401 || res.status === 403) {
    throw new SyncError('AUTH', `${c.vendor.toUpperCase()}_${res.status}`, `${where} rejected the credentials (${res.status})`, detail);
  }
  if (res.status === 409 || res.status >= 500) {
    throw new SyncError('TRANSIENT', `${c.vendor.toUpperCase()}_${res.status}`, `${where} failed with ${res.status}`, detail);
  }
  const code = extractCode(detail);
  if (code === 'vat_trn_required') {
    throw new SyncError('CONFIGURATION', 'WAFEQ_VAT_TRN_REQUIRED', 'Wafeq refused the VAT rate: the organisation has no VAT TRN. Add the TRN in Wafeq > Settings > Organization settings.', detail);
  }
  throw new SyncError('VALIDATION', `${c.vendor.toUpperCase()}_${res.status}${code ? '_' + code.toUpperCase() : ''}`, `${where} rejected the request (${res.status}): ${summarise(detail)}`, detail);
}

function path(url: string) {
  try {
    const u = new URL(url);
    return u.pathname + u.search;
  } catch {
    return url;
  }
}

function extractCode(detail: unknown): string | undefined {
  const s = JSON.stringify(detail ?? '');
  const m = s.match(/"code"\s*:\s*"([a-z_]+)"/i);
  return m?.[1];
}

function summarise(detail: unknown): string {
  if (typeof detail === 'string') return detail.slice(0, 300);
  try {
    return JSON.stringify(detail).slice(0, 300);
  } catch {
    return 'unreadable error body';
  }
}
