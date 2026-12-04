-- Resumable polling: a poll that stops part-way (Clinicea budget, error) continues from the page it reached.
ALTER TABLE `SyncCursor` ADD COLUMN `pendingSince` DATETIME(3) NULL,
    ADD COLUMN `pendingMax` DATETIME(3) NULL,
    ADD COLUMN `resumePage` INTEGER NOT NULL DEFAULT 1;
