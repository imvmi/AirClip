-- Shared cooldown for visit-triggered cleanup, independent of feed revisions.
ALTER TABLE space ADD COLUMN cleanup_after INTEGER NOT NULL DEFAULT 0;
