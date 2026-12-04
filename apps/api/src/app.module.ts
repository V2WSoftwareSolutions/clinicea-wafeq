import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { RedisService } from './common/redis.service';
import { AuthModule } from './auth/auth.module';
import { CommonModule } from './common/common.module';
import { MonitoringModule } from './monitoring/monitoring.module';
import { ReconciliationModule } from './reconciliation/reconciliation.module';
import { SyncModule } from './sync/sync.module';
import { TenantsModule } from './tenants/tenants.module';
import { WebhooksModule } from './webhooks/webhooks.module';

@Module({
  imports: [
    // Counters live in Redis, so limits hold across every API instance behind the load balancer.
    ThrottlerModule.forRootAsync({
      imports: [CommonModule],
      inject: [RedisService],
      useFactory: (redis: RedisService) => ({
        throttlers: [{ ttl: 60_000, limit: 300 }],
        storage: new ThrottlerStorageRedisService(redis.client),
      }),
    }),
    CommonModule,
    AuthModule,
    SyncModule,
    TenantsModule,
    WebhooksModule,
    ReconciliationModule,
    MonitoringModule,
  ],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class AppModule {}
