import { INestApplication, ValidationPipe } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import express from 'express';
import helmet from 'helmet';
import { env } from './common/env';
import { AllExceptionsFilter, requestContext } from './common/request-context';
import { friendlyValidationError } from './common/validation-messages';

/** Shared by main.ts and the e2e tests. */
export function configureApp(app: INestApplication) {
  app.use(requestContext); // first, so every later log line carries the request ID
  app.use(helmet());
  app.use(cookieParser());
  app.use(express.json({ limit: '256kb' }));
  app.use(express.urlencoded({ extended: false, limit: '256kb' }));
  // A body that can't be parsed: say so plainly, without the parser's own text.
  app.use((err: { status?: number; type?: string }, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (!err?.type?.startsWith('entity.') && err?.type !== 'charset.unsupported') return next(err);
    const status = err.status && err.status < 500 ? err.status : 400;
    res.status(status).json({ statusCode: status, message: status === 413 ? 'That is too much data to send at once.' : 'The form could not be read. Refresh the page and try again.' });
  });
  app.enableCors({ origin: env().WEB_ORIGIN.split(','), credentials: true });
  app.useGlobalFilters(new AllExceptionsFilter(app.getHttpAdapter()));
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true, exceptionFactory: friendlyValidationError }));
  app.enableShutdownHooks();
  (app.getHttpAdapter().getInstance() as express.Express).set('trust proxy', env().TRUST_PROXY_HOPS);
  return app;
}
