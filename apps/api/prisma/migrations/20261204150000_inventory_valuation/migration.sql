-- AlterTable
ALTER TABLE `TenantSettings` ADD COLUMN `cogsAccountId` VARCHAR(191) NULL,
    ADD COLUMN `inventoryAccountId` VARCHAR(191) NULL,
    ADD COLUMN `stockAdjustmentAccountId` VARCHAR(191) NULL,
    ADD COLUMN `syncInventory` BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE `StockMovement` (
    `id` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `cliniceaId` VARCHAR(191) NOT NULL,
    `day` DATE NOT NULL,
    `clinicId` VARCHAR(191) NULL,
    `kind` VARCHAR(191) NOT NULL,
    `stockDirection` VARCHAR(191) NULL,
    `transactionType` VARCHAR(191) NULL,
    `inventoryId` VARCHAR(191) NULL,
    `inventoryName` VARCHAR(191) NULL,
    `batchNo` VARCHAR(191) NULL,
    `quantity` DECIMAL(18, 4) NOT NULL,
    `buyingPrice` DECIMAL(18, 4) NULL,
    `valueFils` BIGINT NOT NULL DEFAULT 0,
    `unpriced` BOOLEAN NOT NULL DEFAULT false,
    `isDeleted` BOOLEAN NOT NULL DEFAULT false,
    `hash` VARCHAR(191) NOT NULL,
    `dirty` BOOLEAN NOT NULL DEFAULT true,
    `raw` JSON NOT NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `StockMovement_tenantId_dirty_day_idx`(`tenantId`, `dirty`, `day`),
    INDEX `StockMovement_tenantId_day_idx`(`tenantId`, `day`),
    UNIQUE INDEX `StockMovement_tenantId_cliniceaId_key`(`tenantId`, `cliniceaId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `InventoryJournal` (
    `id` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `day` DATE NOT NULL,
    `seq` INTEGER NOT NULL,
    `wafeqId` VARCHAR(191) NOT NULL,
    `externalId` VARCHAR(191) NOT NULL,
    `totals` JSON NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `InventoryJournal_tenantId_day_seq_key`(`tenantId`, `day`, `seq`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `StockMovement` ADD CONSTRAINT `StockMovement_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE `InventoryJournal` ADD CONSTRAINT `InventoryJournal_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

