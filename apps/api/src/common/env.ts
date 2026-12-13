import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().default(3000),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().default('redis://127.0.0.1:6379'),
  /** 32-byte key, base64. Encrypts Clinicea/Wafeq API keys at rest. */
  ENCRYPTION_KEY: z.string().refine((v) => Buffer.from(v, 'base64').length === 32, 'ENCRYPTION_KEY must be 32 bytes, base64-encoded'),
  /** Previous key during a key rotation: values it encrypted still decrypt; rotate-keys re-encrypts them. */
  ENCRYPTION_KEY_PREVIOUS: z
    .string()
    .optional()
    .refine((v) => !v || Buffer.from(v, 'base64').length === 32, 'ENCRYPTION_KEY_PREVIOUS must be 32 bytes, base64-encoded'),
  JWT_SECRET: z.string().min(32),
  /** Bearer token for /metrics. Unset = /metrics is disabled. */
  METRICS_TOKEN: z.string().min(16).optional(),
  /** Webhook payloads (may contain patient data) are erased after this many days. */
  DATA_RETENTION_DAYS: z.coerce.number().int().min(7).default(90),
  /** Finished (succeeded/skipped) job history is deleted after this many days. Failed/dead jobs are kept. */
  JOB_RETENTION_DAYS: z.coerce.number().int().min(30).default(180),
  /** Failed sign-ins per e-mail before a 15-minute lock. */
  LOGIN_MAX_FAILURES: z.coerce.number().default(5),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().default(14),
  WEB_ORIGIN: z.string().default('http://localhost:5173'),
  /** Public base URL of this API, used to build each tenant's webhook URL. */
  PUBLIC_BASE_URL: z.string().default('http://localhost:3000'),
  CLINICEA_BASE_URL: z.string().default('https://api.clinicea.com'),
  WAFEQ_BASE_URL: z.string().default('https://api.wafeq.com/v1'),
  /** Run BullMQ workers and schedulers inside the API process (simple deployments). */
  RUN_WORKERS: z.enum(['true', 'false']).default('true'),
  RUN_SCHEDULERS: z.enum(['true', 'false']).default('true'),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(50).default(4),
  /** Per-tenant budgets, kept below the vendors' published limits. */
  CLINICEA_PER_MINUTE: z.coerce.number().default(15),
  CLINICEA_PER_HOUR: z.coerce.number().default(250),
  WAFEQ_PER_MINUTE: z.coerce.number().default(50),
  HTTP_TIMEOUT_MS: z.coerce.number().default(20000),
  /** Consecutive transient failures that pause one tenant for CIRCUIT_PAUSE_MINUTES. */
  CIRCUIT_THRESHOLD: z.coerce.number().default(5),
  CIRCUIT_PAUSE_MINUTES: z.coerce.number().default(10),
  SEED_ADMIN_EMAIL: z.string().optional(),
  SEED_ADMIN_PASSWORD: z.string().optional(),
  /** Retry backoff schedule in seconds (comma separated). */
  RETRY_BACKOFF_SECONDS: z
    .string()
    .default('30,120,600,1800,7200,21600')
    .refine((v) => v.split(',').every((x) => /^\d+$/.test(x.trim()) && Number(x) > 0), 'RETRY_BACKOFF_SECONDS must be positive whole seconds, comma separated'),
  /** Reverse proxies in front of the API (e.g. load balancer + nginx = 2). Sets Express "trust proxy" so per-IP limits see the real client. */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(1),
}).superRefine((e, ctx) => {
  // Production must not run on development defaults: cookies and webhook URLs depend on these.
  if (e.NODE_ENV !== 'production') return;
  for (const k of ['WEB_ORIGIN', 'PUBLIC_BASE_URL'] as const) {
    if (!/^https:\/\//.test(e[k]) || /localhost|127\.0\.0\.1/.test(e[k])) ctx.addIssue({ code: 'custom', path: [k], message: `${k} must be the public https address in production` });
  }
});

export type Env = z.infer<typeof schema>;

let cached: Env | undefined;
export function env(): Env {
  if (!cached) {
    const parsed = schema.safeParse(process.env);
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
      throw new Error(`Invalid environment: ${msg}`);
    }
    cached = parsed.data;
  }
  return cached;
}

/** Tests change process.env between suites. */
export function resetEnvCache() {
  cached = undefined;
}
