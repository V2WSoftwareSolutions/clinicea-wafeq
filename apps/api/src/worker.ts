import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { AppLogger } from './common/logger';
import { installProcessHandlers } from './common/request-context';

/** Worker-only process: set RUN_WORKERS=true and run this beside API processes that have RUN_WORKERS=false. */
async function main() {
  process.env.RUN_WORKERS = 'true';
  installProcessHandlers('Worker');
  const app = await NestFactory.createApplicationContext(AppModule, { logger: new AppLogger() });
  app.enableShutdownHooks();
  new Logger('Worker').log('Worker process running');
}
main();
