-- AlterTable
ALTER TABLE `Tenant` ADD COLUMN `country` VARCHAR(191) NOT NULL DEFAULT 'AE';

-- AlterTable
ALTER TABLE `ClinicMapping` MODIFY `placeOfSupply` VARCHAR(191) NULL DEFAULT 'DUBAI';

-- AlterTable
ALTER TABLE `SyncJob` ADD COLUMN `heartbeatAt` DATETIME(3) NULL;

-- CreateIndex
CREATE INDEX `ExternalLink_tenantId_cliniceaId_idx` ON `ExternalLink`(`tenantId`, `cliniceaId`);

-- CreateIndex
CREATE INDEX `ExternalLink_tenantId_entityType_contactWafeqId_idx` ON `ExternalLink`(`tenantId`, `entityType`, `contactWafeqId`);

-- CreateIndex
CREATE INDEX `ExternalLink_tenantId_relatedCliniceaId_idx` ON `ExternalLink`(`tenantId`, `relatedCliniceaId`);

-- CreateIndex
CREATE INDEX `ExternalLink_tenantId_reference_idx` ON `ExternalLink`(`tenantId`, `reference`);

-- CreateIndex
CREATE INDEX `WebhookEvent_tenantId_cliniceaId_idx` ON `WebhookEvent`(`tenantId`, `cliniceaId`);

-- CreateIndex
CREATE INDEX `WebhookEvent_receivedAt_idx` ON `WebhookEvent`(`receivedAt`);

-- CreateIndex
CREATE INDEX `SyncJob_tenantId_status_dependsOn_idx` ON `SyncJob`(`tenantId`, `status`, `dependsOn`);

-- CreateIndex
CREATE INDEX `SyncJob_status_heartbeatAt_idx` ON `SyncJob`(`status`, `heartbeatAt`);

-- CreateIndex
CREATE INDEX `SyncJob_status_updatedAt_idx` ON `SyncJob`(`status`, `updatedAt`);

-- CreateIndex
CREATE INDEX `SyncJob_status_finishedAt_idx` ON `SyncJob`(`status`, `finishedAt`);

-- CreateIndex
CREATE INDEX `SyncJob_tenantId_cliniceaId_idx` ON `SyncJob`(`tenantId`, `cliniceaId`);

-- CreateIndex
CREATE INDEX `SourceSnapshot_tenantId_reversalDate_idx` ON `SourceSnapshot`(`tenantId`, `reversalDate`);

-- CreateIndex
CREATE INDEX `SourceSnapshot_tenantId_kind_reference_idx` ON `SourceSnapshot`(`tenantId`, `kind`, `reference`);

-- CreateIndex
CREATE INDEX `SourceSnapshot_tenantId_reference_idx` ON `SourceSnapshot`(`tenantId`, `reference`);

-- CreateIndex
CREATE INDEX `SourceSnapshot_tenantId_cliniceaId_idx` ON `SourceSnapshot`(`tenantId`, `cliniceaId`);

-- CreateIndex
CREATE INDEX `SourceSnapshot_tenantId_kind_updatedAt_idx` ON `SourceSnapshot`(`tenantId`, `kind`, `updatedAt`);

