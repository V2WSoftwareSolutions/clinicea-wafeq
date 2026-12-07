/**
 * Error classes drive what the sync engine does next (analysis doc, section 8).
 *  TRANSIENT     -> retry with exponential backoff
 *  RATE_LIMITED  -> wait as told, attempt not counted
 *  AUTH          -> pause tenant, alert, no retry until fixed
 *  CONFIGURATION -> FAILED, fix mapping then retry
 *  VALIDATION    -> FAILED, data mismatch shown to user
 *  BUSINESS      -> FAILED, manual review
 *  DEPENDENCY    -> WAITING_DEPENDENCY, resumes when the prerequisite job succeeds
 */
export type ErrorClass = 'TRANSIENT' | 'RATE_LIMITED' | 'AUTH' | 'CONFIGURATION' | 'VALIDATION' | 'BUSINESS' | 'DEPENDENCY';

export class SyncError extends Error {
  constructor(
    public readonly errorClass: ErrorClass,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
    public readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'SyncError';
  }

  get retryable() {
    return this.errorClass === 'TRANSIENT' || this.errorClass === 'RATE_LIMITED';
  }
}

export class DependencyError extends SyncError {
  constructor(message: string, public readonly dependency: { entity: 'BILL' | 'PAYMENT'; cliniceaId: string }) {
    super('DEPENDENCY', 'WAITING_FOR_' + dependency.entity, message, dependency);
  }
}

/**
 * Clinicea sends a webhook before its read API shows the change: for a few seconds the bill is
 * "not found" or still the old version. The job waits and reads again; it is not a failure.
 */
export class NotCaughtUpError extends SyncError {
  constructor(message: string) {
    super('TRANSIENT', 'CLINICEA_NOT_CAUGHT_UP', message);
  }
}

export function asSyncError(e: unknown): SyncError {
  if (e instanceof SyncError) return e;
  // Anything else is a bug or an infrastructure fault (DB, Redis). Retried, but kept recognisable
  // (code UNEXPECTED, original error name) and logged with its stack by the job runner.
  const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  return new SyncError('TRANSIENT', 'UNEXPECTED', msg);
}
