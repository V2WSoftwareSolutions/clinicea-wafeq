-- CreateTable
CREATE TABLE `Tenant` (
    `id` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `legalName` VARCHAR(191) NULL,
    `trn` VARCHAR(191) NULL,
    `contactEmail` VARCHAR(191) NULL,
    `status` ENUM('ACTIVE', 'PAUSED', 'DISABLED') NOT NULL DEFAULT 'ACTIVE',
    `timezone` VARCHAR(191) NOT NULL DEFAULT 'Asia/Dubai',
    `currency` VARCHAR(191) NOT NULL DEFAULT 'AED',
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `TenantSettings` (
    `tenantId` VARCHAR(191) NOT NULL,
    `syncEnabled` BOOLEAN NOT NULL DEFAULT false,
    `syncStartDate` DATE NULL,
    `finalizeInvoices` BOOLEAN NOT NULL DEFAULT true,
    `reissueOnEdit` BOOLEAN NOT NULL DEFAULT false,
    `totalsTolerance` DECIMAL(10, 2) NOT NULL DEFAULT 0.01,
    `pollIntervalMinutes` INTEGER NOT NULL DEFAULT 60,
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`tenantId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `User` (
    `id` VARCHAR(191) NOT NULL,
    `email` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `passwordHash` VARCHAR(191) NOT NULL,
    `isSuperAdmin` BOOLEAN NOT NULL DEFAULT false,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `lastLoginAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `User_email_key`(`email`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `TenantUser` (
    `tenantId` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `role` ENUM('TENANT_ADMIN', 'SUPPORT') NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `TenantUser_userId_idx`(`userId`),
    PRIMARY KEY (`tenantId`, `userId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `RefreshToken` (
    `id` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NOT NULL,
    `tokenHash` VARCHAR(191) NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `revokedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `RefreshToken_tokenHash_key`(`tokenHash`),
    INDEX `RefreshToken_userId_idx`(`userId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `CliniceaConnection` (
    `tenantId` VARCHAR(191) NOT NULL,
    `apiKeyEnc` TEXT NULL,
    `apiKeyLast4` VARCHAR(191) NULL,
    `headOrgId` VARCHAR(191) NULL,
    `webhookTokenHash` VARCHAR(191) NULL,
    `webhookTokenSetAt` DATETIME(3) NULL,
    `status` ENUM('NOT_CONFIGURED', 'CONNECTED', 'ERROR') NOT NULL DEFAULT 'NOT_CONFIGURED',
    `lastError` TEXT NULL,
    `lastTestedAt` DATETIME(3) NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`tenantId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `WafeqConnection` (
    `tenantId` VARCHAR(191) NOT NULL,
    `apiKeyEnc` TEXT NULL,
    `apiKeyLast4` VARCHAR(191) NULL,
    `organizationId` VARCHAR(191) NULL,
    `organizationName` VARCHAR(191) NULL,
    `hasVatTrn` BOOLEAN NULL,
    `status` ENUM('NOT_CONFIGURED', 'CONNECTED', 'ERROR') NOT NULL DEFAULT 'NOT_CONFIGURED',
    `lastError` TEXT NULL,
    `lastTestedAt` DATETIME(3) NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`tenantId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ClinicMapping` (
    `id` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `cliniceaClinicId` VARCHAR(191) NOT NULL,
    `clinicName` VARCHAR(191) NOT NULL,
    `wafeqCostCenterId` VARCHAR(191) NULL,
    `wafeqBranchId` VARCHAR(191) NULL,
    `enabled` BOOLEAN NOT NULL DEFAULT true,

    UNIQUE INDEX `ClinicMapping_tenantId_cliniceaClinicId_key`(`tenantId`, `cliniceaClinicId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `TaxMapping` (
    `id` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `cliniceaTaxId` VARCHAR(191) NOT NULL,
    `cliniceaName` VARCHAR(191) NOT NULL,
    `ratePercent` DECIMAL(6, 3) NOT NULL,
    `wafeqTaxRateId` VARCHAR(191) NOT NULL,

    UNIQUE INDEX `TaxMapping_tenantId_cliniceaTaxId_key`(`tenantId`, `cliniceaTaxId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `IncomeAccountMapping` (
    `id` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `itemType` VARCHAR(191) NOT NULL DEFAULT '*',
    `itemCategory` VARCHAR(191) NOT NULL DEFAULT '*',
    `wafeqAccountId` VARCHAR(191) NOT NULL,

    UNIQUE INDEX `IncomeAccountMapping_tenantId_itemType_itemCategory_key`(`tenantId`, `itemType`, `itemCategory`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `PaymentModeMapping` (
    `id` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `paymentMode` VARCHAR(191) NOT NULL,
    `wafeqAccountId` VARCHAR(191) NOT NULL,

    UNIQUE INDEX `PaymentModeMapping_tenantId_paymentMode_key`(`tenantId`, `paymentMode`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ExternalLink` (
    `id` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `entityType` ENUM('CONTACT', 'INVOICE', 'CREDIT_NOTE', 'PAYMENT') NOT NULL,
    `cliniceaId` VARCHAR(191) NOT NULL,
    `wafeqId` VARCHAR(191) NOT NULL,
    `externalId` VARCHAR(191) NOT NULL,
    `sourceHash` VARCHAR(191) NULL,
    `wafeqStatus` VARCHAR(191) NULL,
    `amount` DECIMAL(14, 2) NULL,
    `taxAmount` DECIMAL(14, 2) NULL,
    `clinicId` VARCHAR(191) NULL,
    `docDate` DATE NULL,
    `reference` VARCHAR(191) NULL,
    `relatedCliniceaId` VARCHAR(191) NULL,
    `contactWafeqId` VARCHAR(191) NULL,
    `drift` TEXT NULL,
    `lastSyncedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `ExternalLink_tenantId_entityType_wafeqId_idx`(`tenantId`, `entityType`, `wafeqId`),
    INDEX `ExternalLink_tenantId_docDate_idx`(`tenantId`, `docDate`),
    UNIQUE INDEX `ExternalLink_tenantId_entityType_cliniceaId_key`(`tenantId`, `entityType`, `cliniceaId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `WebhookEvent` (
    `id` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `dedupeKey` VARCHAR(191) NOT NULL,
    `module` VARCHAR(191) NULL,
    `operation` VARCHAR(191) NULL,
    `cliniceaId` VARCHAR(191) NULL,
    `payload` JSON NOT NULL,
    `status` ENUM('RECEIVED', 'QUEUED', 'DUPLICATE', 'IGNORED', 'REJECTED') NOT NULL DEFAULT 'RECEIVED',
    `note` VARCHAR(191) NULL,
    `jobId` VARCHAR(191) NULL,
    `receivedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `WebhookEvent_tenantId_receivedAt_idx`(`tenantId`, `receivedAt`),
    UNIQUE INDEX `WebhookEvent_tenantId_dedupeKey_key`(`tenantId`, `dedupeKey`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SyncJob` (
    `id` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `entity` ENUM('BILL', 'PAYMENT', 'DELETED_BILL') NOT NULL,
    `cliniceaId` VARCHAR(191) NOT NULL,
    `activeLock` VARCHAR(191) NULL DEFAULT '1',
    `status` ENUM('PENDING', 'RUNNING', 'WAITING_DEPENDENCY', 'SUCCEEDED', 'SKIPPED', 'FAILED', 'DEAD') NOT NULL DEFAULT 'PENDING',
    `trigger` ENUM('WEBHOOK', 'POLL', 'MANUAL', 'DEPENDENCY') NOT NULL,
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `maxAttempts` INTEGER NOT NULL DEFAULT 6,
    `nextRunAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `rerun` BOOLEAN NOT NULL DEFAULT false,
    `dependsOn` VARCHAR(191) NULL,
    `reference` VARCHAR(191) NULL,
    `wafeqRef` VARCHAR(191) NULL,
    `errorClass` VARCHAR(191) NULL,
    `errorCode` VARCHAR(191) NULL,
    `lastError` TEXT NULL,
    `context` JSON NULL,
    `warnings` JSON NULL,
    `result` JSON NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    `finishedAt` DATETIME(3) NULL,

    INDEX `SyncJob_tenantId_status_idx`(`tenantId`, `status`),
    INDEX `SyncJob_status_nextRunAt_idx`(`status`, `nextRunAt`),
    INDEX `SyncJob_createdAt_idx`(`createdAt`),
    UNIQUE INDEX `SyncJob_tenantId_entity_cliniceaId_activeLock_key`(`tenantId`, `entity`, `cliniceaId`, `activeLock`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SyncAttempt` (
    `id` VARCHAR(191) NOT NULL,
    `jobId` VARCHAR(191) NOT NULL,
    `startedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `durationMs` INTEGER NULL,
    `outcome` VARCHAR(191) NOT NULL,
    `steps` JSON NULL,
    `error` TEXT NULL,

    INDEX `SyncAttempt_jobId_idx`(`jobId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SyncCursor` (
    `tenantId` VARCHAR(191) NOT NULL,
    `feed` VARCHAR(191) NOT NULL,
    `cursor` DATETIME(3) NOT NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`tenantId`, `feed`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SourceSnapshot` (
    `id` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `kind` VARCHAR(191) NOT NULL,
    `cliniceaId` VARCHAR(191) NOT NULL,
    `clinicId` VARCHAR(191) NULL,
    `docDate` DATE NULL,
    `reversalDate` DATE NULL,
    `docType` VARCHAR(191) NOT NULL,
    `total` DECIMAL(14, 2) NOT NULL,
    `tax` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    `isDeleted` BOOLEAN NOT NULL DEFAULT false,
    `hash` VARCHAR(191) NOT NULL,
    `reference` VARCHAR(191) NULL,
    `raw` JSON NOT NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `SourceSnapshot_tenantId_docDate_idx`(`tenantId`, `docDate`),
    UNIQUE INDEX `SourceSnapshot_tenantId_kind_cliniceaId_key`(`tenantId`, `kind`, `cliniceaId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ReconciliationDay` (
    `id` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `clinicId` VARCHAR(191) NOT NULL,
    `date` DATE NOT NULL,
    `cliniceaBills` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    `cliniceaReturns` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    `cliniceaPayments` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    `cliniceaVat` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    `wafeqInvoices` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    `wafeqCreditNotes` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    `wafeqPayments` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    `wafeqVat` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    `closingBills` DECIMAL(14, 2) NULL,
    `closingPayments` DECIMAL(14, 2) NULL,
    `closingRefunds` DECIMAL(14, 2) NULL,
    `difference` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    `status` ENUM('MATCHED', 'MISMATCH', 'CLOSING_MISMATCH', 'PENDING') NOT NULL DEFAULT 'PENDING',
    `details` JSON NULL,
    `computedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `ReconciliationDay_tenantId_clinicId_date_key`(`tenantId`, `clinicId`, `date`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AuditLog` (
    `id` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NULL,
    `actorUserId` VARCHAR(191) NULL,
    `actorEmail` VARCHAR(191) NULL,
    `action` VARCHAR(191) NOT NULL,
    `target` VARCHAR(191) NULL,
    `details` JSON NULL,
    `ip` VARCHAR(191) NULL,
    `at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `AuditLog_tenantId_at_idx`(`tenantId`, `at`),
    INDEX `AuditLog_at_idx`(`at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `TenantSettings` ADD CONSTRAINT `TenantSettings_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `TenantUser` ADD CONSTRAINT `TenantUser_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `TenantUser` ADD CONSTRAINT `TenantUser_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `RefreshToken` ADD CONSTRAINT `RefreshToken_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `User`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `CliniceaConnection` ADD CONSTRAINT `CliniceaConnection_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `WafeqConnection` ADD CONSTRAINT `WafeqConnection_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `ClinicMapping` ADD CONSTRAINT `ClinicMapping_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `TaxMapping` ADD CONSTRAINT `TaxMapping_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `IncomeAccountMapping` ADD CONSTRAINT `IncomeAccountMapping_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `PaymentModeMapping` ADD CONSTRAINT `PaymentModeMapping_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `ExternalLink` ADD CONSTRAINT `ExternalLink_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `WebhookEvent` ADD CONSTRAINT `WebhookEvent_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `SyncJob` ADD CONSTRAINT `SyncJob_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `SyncAttempt` ADD CONSTRAINT `SyncAttempt_jobId_fkey` FOREIGN KEY (`jobId`) REFERENCES `SyncJob`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `SyncCursor` ADD CONSTRAINT `SyncCursor_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `SourceSnapshot` ADD CONSTRAINT `SourceSnapshot_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `ReconciliationDay` ADD CONSTRAINT `ReconciliationDay_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
