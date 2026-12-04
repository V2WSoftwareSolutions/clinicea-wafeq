import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { configureApp } from './bootstrap';
import { env } from './common/env';
import { AppLogger } from './common/logger';
import { installProcessHandlers } from './common/request-context';

async function main() {
  installProcessHandlers('Main');
  const app = await NestFactory.create(AppModule, { bodyParser: false, logger: new AppLogger() });
  configureApp(app);
  await app.listen(env().PORT);
  new Logger('Main').log(`API on :${env().PORT} (workers ${env().RUN_WORKERS}, schedulers ${env().RUN_SCHEDULERS})`);
}
main();
