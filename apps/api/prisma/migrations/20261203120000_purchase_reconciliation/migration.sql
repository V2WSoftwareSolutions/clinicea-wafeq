-- Purchase side of the daily reconciliation.
ALTER TABLE `ReconciliationDay`
    ADD COLUMN `cliniceaPurchases` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    ADD COLUMN `cliniceaPurchaseReturns` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    ADD COLUMN `cliniceaSupplierPayments` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    ADD COLUMN `wafeqPurchases` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    ADD COLUMN `wafeqDebitNotes` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    ADD COLUMN `wafeqSupplierPayments` DECIMAL(14, 2) NOT NULL DEFAULT 0,
    ADD COLUMN `wafeqInputVat` DECIMAL(14, 2) NOT NULL DEFAULT 0;
