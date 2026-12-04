-- Place of supply (emirate) per clinic: Wafeq requires it on UAE VAT invoices and credit notes.
ALTER TABLE `ClinicMapping` ADD COLUMN `placeOfSupply` VARCHAR(191) NOT NULL DEFAULT 'DUBAI';
