import { LoggerService } from '@nestjs/common';
import { AsyncLocalStorage } from 'async_hooks';
import { redact } from './redact';

/**
 * Structured logging for production troubleshooting.
 *
 * Every line is one JSON object (LOG_FORMAT=json, the default in production) so a log system
 * (CloudWatch, Loki, Datadog, ELK) can filter by field. The current request or job context
 * (requestId, tenantId, jobId, entity, cliniceaId) is attached automatically through
 * AsyncLocalStorage, so "show me everything for job X / tenant Y / request Z" is one query.
 * Everything is passed through redact(): API keys, tokens and passwords never reach the logs.
 *
 * Usage with Nest's Logger:  log.log('text')  or  log.warn({ msg: 'text', field: value })
 */
export type LogFields = Record<string, unknown>;

const store = new AsyncLocalStorage<LogFields>();

/** Runs fn with these fields attached to every log line written inside it (nested calls inherit). */
export function withLogContext<T>(fields: LogFields, fn: () => T): T {
  return store.run({ ...(store.getStore() ?? {}), ...fields }, fn);
}

/** Adds fields to the current context (e.g. tenantId once the route is resolved). */
export function addLogContext(fields: LogFields) {
  const s = store.getStore();
  if (s) Object.assign(s, fields);
}

export function logContext(): LogFields {
  return store.getStore() ?? {};
}

const LEVELS = ['fatal', 'error', 'warn', 'log', 'debug', 'verbose'] as const;
type Level = (typeof LEVELS)[number];
const NAMES: Record<Level, string> = { fatal: 'fatal', error: 'error', warn: 'warn', log: 'info', debug: 'debug', verbose: 'trace' };

export class AppLogger implements LoggerService {
  private readonly max: number;
  private readonly json: boolean;

  constructor(opts: { level?: string; format?: string } = {}) {
    const lvl = (opts.level ?? process.env.LOG_LEVEL ?? 'info').toLowerCase();
    const mapped = (Object.entries(NAMES).find(([, n]) => n === lvl)?.[0] ?? lvl) as Level;
    this.max = Math.max(0, LEVELS.indexOf(LEVELS.includes(mapped) ? mapped : 'log'));
    this.json = (opts.format ?? process.env.LOG_FORMAT ?? (process.env.NODE_ENV === 'production' ? 'json' : 'pretty')) === 'json';
  }

  log(message: unknown, ...rest: unknown[]) {
    this.write('log', message, rest);
  }
  error(message: unknown, ...rest: unknown[]) {
    this.write('error', message, rest);
  }
  warn(message: unknown, ...rest: unknown[]) {
    this.write('warn', message, rest);
  }
  debug(message: unknown, ...rest: unknown[]) {
    this.write('debug', message, rest);
  }
  verbose(message: unknown, ...rest: unknown[]) {
    this.write('verbose', message, rest);
  }
  fatal(message: unknown, ...rest: unknown[]) {
    this.write('fatal', message, rest);
  }

  /** Builds the record; exported for tests. */
  format(level: Level, message: unknown, rest: unknown[]): LogFields {
    const params = [...rest];
    // Nest passes the context name last; for error() a stack string may come before it.
    const context = typeof params[params.length - 1] === 'string' ? (params.pop() as string) : undefined;
    let stack: string | undefined;
    if (level === 'error' || level === 'fatal') {
      const s = params.find((p) => typeof p === 'string' && /\n\s+at /.test(p as string));
      if (s) stack = s as string;
    }
    let msg: string;
    let fields: LogFields = {};
    if (message instanceof Error) {
      msg = message.message;
      stack = stack ?? message.stack;
    } else if (message && typeof message === 'object') {
      const { msg: m, err, ...f } = message as LogFields;
      msg = String(m ?? '');
      fields = f;
      if (err instanceof Error) {
        fields.error = err.message;
        stack = stack ?? err.stack;
      }
    } else {
      msg = String(message);
    }
    const rec: LogFields = { time: new Date().toISOString(), level: NAMES[level], context, msg, ...logContext(), ...fields };
    if (stack) rec.stack = stack;
    return redact(rec);
  }

  private write(level: Level, message: unknown, rest: unknown[]) {
    if (LEVELS.indexOf(level) > this.max) return;
    const rec = this.format(level, message, rest);
    const out = level === 'error' || level === 'fatal' || level === 'warn' ? process.stderr : process.stdout;
    if (this.json) {
      out.write(JSON.stringify(rec) + '\n');
      return;
    }
    const { time, level: l, context, msg, stack, ...f } = rec;
    const extra = Object.keys(f).length ? ' ' + Object.entries(f).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' ') : '';
    out.write(`${time} ${String(l).toUpperCase().padEnd(5)} [${context ?? '-'}] ${msg}${extra}\n${stack ? stack + '\n' : ''}`);
  }
}
