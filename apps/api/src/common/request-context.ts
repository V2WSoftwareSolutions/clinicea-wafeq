import { ArgumentsHost, Catch, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { randomUUID } from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { logContext, withLogContext } from './logger';

const accessLog = new Logger('HTTP');
const SAFE_ID = /^[A-Za-z0-9._:-]{8,100}$/;

/** Hides the secret token in /webhooks/clinicea/:tenantId/:token before a path is logged. */
export function maskPath(url: string) {
  return url.replace(/^(\/webhooks\/clinicea\/[^/]+\/)[^/?]+/, '$1***');
}

/**
 * Gives every request an ID (the caller's X-Request-Id if it looks sane, else a new one), returns
 * it in the response header, attaches it and the tenant to every log line written while handling
 * the request, and writes one access-log line when the response finishes.
 */
export function requestContext(req: Request, res: Response, next: NextFunction) {
  const given = req.header('x-request-id');
  const requestId = given && SAFE_ID.test(given) ? given : randomUUID();
  res.setHeader('X-Request-Id', requestId);
  const tenant = /^\/(?:api\/tenants|webhooks\/clinicea)\/([0-9a-f-]{36})/.exec(req.path)?.[1];
  const started = process.hrtime.bigint();
  withLogContext({ requestId, ...(tenant ? { tenantId: tenant } : {}) }, () => {
    res.on('finish', () => {
      if (req.path === '/health') return;
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      const rec = { msg: `${req.method} ${maskPath(req.originalUrl)} ${res.statusCode}`, method: req.method, path: maskPath(req.originalUrl), status: res.statusCode, durationMs: Math.round(ms), ip: req.ip };
      if (res.statusCode >= 500) accessLog.error(rec);
      else if (res.statusCode >= 400 && res.statusCode !== 404) accessLog.warn(rec);
      else accessLog.log(rec);
    });
    next();
  });
}

/**
 * Last line of defence for errors nobody handled: logs the full stack with the request ID and
 * answers 500 with only the request ID, so a user can quote it and support can find the log line.
 * Expected HTTP errors (400/401/403/404/429) pass through unchanged and unlogged here.
 */
@Catch()
export class AllExceptionsFilter extends BaseExceptionFilter {
  private readonly log = new Logger('Unhandled');

  catch(exception: unknown, host: ArgumentsHost) {
    if (exception instanceof HttpException && exception.getStatus() < 500) return super.catch(exception, host);
    const res = host.switchToHttp().getResponse<Response>();
    const req = host.switchToHttp().getRequest<Request>();
    const requestId = (logContext().requestId as string) ?? res.getHeader('X-Request-Id');
    this.log.error({ msg: `Unhandled error on ${req.method} ${maskPath(req.originalUrl)}`, err: exception instanceof Error ? exception : new Error(String(exception)) });
    const status = exception instanceof HttpException ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
    res.status(status).json({ statusCode: status, message: 'Something went wrong. Quote this request ID to support.', requestId });
  }
}

/** Process-level safety net: a promise nobody awaited, or a crash, is logged before anything else. */
export function installProcessHandlers(name: string) {
  const log = new Logger(name);
  process.on('unhandledRejection', (reason) => {
    log.error({ msg: 'Unhandled promise rejection', err: reason instanceof Error ? reason : new Error(String(reason)) });
  });
  process.on('uncaughtException', (err) => {
    log.fatal({ msg: 'Uncaught exception, exiting so the orchestrator restarts the process', err });
    setTimeout(() => process.exit(1), 200).unref();
  });
}
