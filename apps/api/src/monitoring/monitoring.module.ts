import { Module } from '@nestjs/common';
import { SyncModule } from '../sync/sync.module';
import { HealthController } from './health.controller';
import { MonitoringController } from './monitoring.controller';

@Module({ imports: [SyncModule], controllers: [MonitoringController, HealthController] })
export class MonitoringModule {}
