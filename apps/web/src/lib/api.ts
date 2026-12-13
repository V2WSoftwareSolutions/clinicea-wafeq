/**
 * The browser talks only to our NestJS backend, never to Clinicea or Wafeq.
 * The access token lives in memory only; the refresh token is an httpOnly cookie the
 * browser sends to /api/auth/refresh. Nothing is put in localStorage.
 */
import { currentLang, t } from '../i18n';

let accessToken: string | null = null;
let refreshing: Promise<boolean> | null = null;
let onLoggedOut: () => void = () => undefined;

export function setLoggedOutHandler(fn: () => void) {
  onLoggedOut = fn;
}

export function setAccessToken(t: string | null) {
  accessToken = t;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public body: unknown,
  ) {
    super(message);
  }
}

async function refresh(): Promise<boolean> {
  if (!refreshing) {
    refreshing = fetch('/api/auth/refresh', { method: 'POST', credentials: 'include' })
      .then(async (r) => {
        if (!r.ok) return false;
        accessToken = (await r.json()).accessToken;
        return true;
      })
      .catch(() => false)
      .finally(() => setTimeout(() => (refreshing = null), 0));
  }
  return refreshing;
}

export async function restoreSession(): Promise<boolean> {
  return refresh();
}

export async function api<T = unknown>(path: string, opts: { method?: string; body?: unknown; retry?: boolean } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
    method: opts.method ?? 'GET',
    credentials: 'include',
    headers: {
      ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    throw new ApiError(0, t('common.errOffline'), null);
  }
  if (res.status === 401 && opts.retry !== false && !path.startsWith('/api/auth/')) {
    if (await refresh()) return api<T>(path, { ...opts, retry: false });
    accessToken = null;
    onLoggedOut();
  }
  const text = await res.text();
  const data = text ? safeJson(text) : null;
  if (!res.ok) {
    throw new ApiError(res.status, errorText(res, data), data);
  }
  return data as T;
}

/**
 * One plain sentence for the person using the screen. The server's own message is used when it is
 * written for people (4xx); otherwise a short message by status. Server errors add a short support
 * code (the start of the request ID) so support can find the log line.
 */
function errorText(res: Response, data: unknown): string {
  const s = res.status;
  if (s >= 500 || s === 0) {
    const rid = res.headers.get('X-Request-Id') ?? (data as { requestId?: string } | null)?.requestId;
    // 502/503/504 come from the proxy when the API is restarting or unreachable.
    const base = s >= 502 && s <= 504 && !rid ? t('common.errOffline') : t('common.errServer');
    return rid ? `${base} ${t('common.errSupportCode', { code: String(rid).slice(0, 8) })}` : base;
  }
  if (s === 429) return t('common.errTooMany');
  const msg = extractMessage(data);
  // Framework defaults such as "Forbidden resource", "Cannot GET /api/x" or "ThrottlerException" are not for people.
  const technical = !msg || /^(Forbidden resource|Not Found|Cannot (GET|POST|PUT|PATCH|DELETE) |Bad Request|Unauthorized|ThrottlerException|Internal server error)/i.test(msg);
  if (!technical) return msg;
  if (s === 403) return t('common.errForbidden');
  if (s === 404) return t('common.errNotFound');
  return t('common.errGeneric');
}

function safeJson(t: string) {
  try {
    return JSON.parse(t);
  } catch {
    return t;
  }
}

function extractMessage(d: unknown): string | null {
  if (!d || typeof d !== 'object') return typeof d === 'string' ? d : null;
  const o = d as { message?: unknown; missing?: string[] };
  if (Array.isArray(o.message)) return o.message.join('; ');
  if (typeof o.message === 'string') return o.missing?.length ? `${o.message}: ${o.missing.join(', ')}` : o.message;
  if (o.message && typeof o.message === 'object') return extractMessage(o.message);
  return null;
}

/**
 * Locale for display. Arabic uses Latin digits (latn): standard on UAE invoices and in Wafeq, and
 * amounts must read the same as in the accounting system.
 */
const locale = () => (currentLang === 'ar' ? 'ar-AE-u-nu-latn' : 'en-GB');

export const fmtNumber = (v: number | string | null | undefined, digits = 0) =>
  v === null || v === undefined || v === '' ? '—' : Number(v).toLocaleString(locale(), { minimumFractionDigits: digits, maximumFractionDigits: digits });

export const fmtMoney = (v: number | string | null | undefined, cur = 'AED') =>
  v === null || v === undefined || v === '' ? '—' : `${fmtNumber(v, 2)} ${cur}`;

export const fmtDate = (v: string | null | undefined, withTime = true) => {
  if (!v) return '—';
  const d = new Date(v);
  return withTime
    ? d.toLocaleString(locale(), { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString(locale(), { day: '2-digit', month: 'short', year: 'numeric' });
};

/** "5 min ago" / "in 5 min" (future dates read as "in …"). */
export const timeAgo = (v: string | null | undefined) => {
  if (!v) return t('common.never');
  const s = Math.round((new Date(v).getTime() - Date.now()) / 1000);
  const rtf = new Intl.RelativeTimeFormat(locale(), { numeric: 'auto', style: 'short' });
  const a = Math.abs(s);
  if (a < 60) return rtf.format(s, 'second');
  if (a < 3600) return rtf.format(Math.round(s / 60), 'minute');
  if (a < 86400) return rtf.format(Math.round(s / 3600), 'hour');
  return rtf.format(Math.round(s / 86400), 'day');
};
