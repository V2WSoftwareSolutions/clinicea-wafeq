-- Bills written off in Clinicea are credited to this Wafeq account (bad debt).
ALTER TABLE `TenantSettings` ADD COLUMN `writeOffAccountId` VARCHAR(191) NULL;
