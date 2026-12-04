-- Purchase side: expense vouchers, supplier bills, debit notes.
ALTER TABLE `ExternalLink` MODIFY `entityType` ENUM('CONTACT', 'INVOICE', 'CREDIT_NOTE', 'PAYMENT', 'EXPENSE', 'BILL', 'DEBIT_NOTE', 'BILL_PAYMENT') NOT NULL;
ALTER TABLE `SyncJob` MODIFY `entity` ENUM('BILL', 'PAYMENT', 'DELETED_BILL', 'VOUCHER') NOT NULL;
ALTER TABLE `TenantSettings` ADD COLUMN `syncPurchases` BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE `ExpenseAccountMapping` (
    `id` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `accountHead` VARCHAR(191) NOT NULL DEFAULT '*',
    `wafeqAccountId` VARCHAR(191) NOT NULL,
    UNIQUE INDEX `ExpenseAccountMapping_tenantId_accountHead_key`(`tenantId`, `accountHead`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `PurchaseTaxMapping` (
    `id` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `cliniceaTaxKey` VARCHAR(191) NOT NULL DEFAULT '*',
    `ratePercent` DECIMAL(6, 3) NOT NULL DEFAULT 5,
    `wafeqTaxRateId` VARCHAR(191) NOT NULL,
    UNIQUE INDEX `PurchaseTaxMapping_tenantId_cliniceaTaxKey_key`(`tenantId`, `cliniceaTaxKey`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `ExpenseAccountMapping` ADD CONSTRAINT `ExpenseAccountMapping_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `PurchaseTaxMapping` ADD CONSTRAINT `PurchaseTaxMapping_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
