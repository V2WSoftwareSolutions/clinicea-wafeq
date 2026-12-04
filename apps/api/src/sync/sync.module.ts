import { RetentionService } from './retention.service';
import { Module } from '@nestjs/common';
import { IntegrationsModule } from '../integrations/integrations.module';
import { ReconciliationModule } from '../reconciliation/reconciliation.module';
import { JobsService } from './jobs.service';
import { PollingService } from './polling.service';
import { QueueService } from './queue.service';
import { PurchaseEngine } from './purchase-engine.service';
import { SyncEngine } from './sync-engine.service';
import { WafeqMonitorService } from './wafeq-monitor.service';
import { WorkerService } from './worker.service';

@Module({
  imports: [IntegrationsModule, ReconciliationModule],
  providers: [RetentionService, QueueService, SyncEngine, PurchaseEngine, JobsService, PollingService, WafeqMonitorService, WorkerService],
  exports: [RetentionService, JobsService, PollingService, WafeqMonitorService, QueueService, WorkerService],
})
export class SyncModule {}
