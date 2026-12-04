import { RetentionService } from './retention.service';
import { Module } from '@nestjs/common';
import { IntegrationsModule } from '../integrations/integrations.module';
import { ReconciliationModule } from '../reconciliation/reconciliation.module';
import { JobsService } from './jobs.service';
import { PollingService } from './polling.service';
import { QueueService } from './queue.service';
import { PurchaseEngine } from './purchase-engine.service';
import { SyncEngine } from './sync-engine.service';
import { ContactSync } from './engine/contacts';
import { CreditNotes } from './engine/credit-notes';
import { InvoiceSync } from './engine/invoices';
import { LinkStore } from './engine/links';
import { PaymentSync } from './engine/payments';
import { ReversalSync } from './engine/reversals';
import { WafeqMonitorService } from './wafeq-monitor.service';
import { WorkerService } from './worker.service';
import { InventoryService } from './inventory.service';

@Module({
  imports: [IntegrationsModule, ReconciliationModule],
  providers: [RetentionService, QueueService, LinkStore, ContactSync, CreditNotes, InvoiceSync, ReversalSync, PaymentSync, SyncEngine, InventoryService, PurchaseEngine, JobsService, PollingService, WafeqMonitorService, WorkerService],
  exports: [InventoryService, RetentionService, JobsService, PollingService, WafeqMonitorService, QueueService, WorkerService],
})
export class SyncModule {}
