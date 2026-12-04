/** Removes secrets from anything that may end up in logs, the audit trail or job history. */
const SECRET_KEYS = /^(api_?key|apikey|authorization|password|pwd|token|secret|apiKeyEnc|passwordHash|refresh_?token|x-wafeq-idempotency-key)$/i;

export function redact<T>(value: T, depth = 0): T {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value
      .replace(/(Api-Key\s+)[A-Za-z0-9._\-]+/gi, '$1[REDACTED]')
      .replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, '$1[REDACTED]')
      .replace(/([?&](api_key|apiKey|pwd|token)=)[^&\s]+/gi, '$1[REDACTED]') as unknown as T;
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1)) as unknown as T;
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEYS.test(k) ? '[REDACTED]' : redact(v, depth + 1);
    }
    return out as T;
  }
  return value;
}
