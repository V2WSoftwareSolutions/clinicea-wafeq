import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { PrismaClient } from '../generated/prisma/client';
import { env } from './env';

/** mysql:// URLs work with the MariaDB driver, which speaks the MySQL protocol. */
function adapterUrl(url: string) {
  return url.replace(/^mysql:\/\//, 'mariadb://');
}

@Injectable()
export class PrismaService extends PrismaClient implements OnApplicationShutdown {
  constructor() {
    super({ adapter: new PrismaMariaDb(adapterUrl(env().DATABASE_URL)) });
  }
  /** After every onModuleDestroy (the worker drains its jobs there), so running jobs keep their connection. */
  async onApplicationShutdown() {
    await this.$disconnect();
  }
}

export * from '../generated/prisma/client';
