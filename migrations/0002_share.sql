-- Items are private by default. A shared item is reachable through a signed public link.
ALTER TABLE items ADD COLUMN shared INTEGER NOT NULL DEFAULT 0;
