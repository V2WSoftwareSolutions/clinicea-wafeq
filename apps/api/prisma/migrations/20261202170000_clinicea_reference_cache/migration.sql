-- Clinicea allows a full-history getChanges backfill only once per feed: keep the clinic and tax lists.
ALTER TABLE `CliniceaConnection`
  ADD COLUMN `clinicsJson` JSON NULL,
  ADD COLUMN `taxesJson` JSON NULL,
  ADD COLUMN `referenceSyncedAt` DATETIME(3) NULL;
