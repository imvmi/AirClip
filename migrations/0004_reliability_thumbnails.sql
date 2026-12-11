CREATE TABLE request_receipts (
  request_id TEXT PRIMARY KEY,
  payload_hash TEXT NOT NULL,
  item_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX request_receipts_expiry ON request_receipts(expires_at);

-- Thumbnail bytes are staged only during upload, then moved into private R2.
ALTER TABLE items ADD COLUMN thumbnail_data TEXT;
ALTER TABLE items ADD COLUMN thumbnail_size INTEGER NOT NULL DEFAULT 0 CHECK (thumbnail_size >= 0);

DROP TRIGGER items_quota;
CREATE TRIGGER items_quota BEFORE INSERT ON items
WHEN NEW.object_key IS NOT NULL AND
  (SELECT bytes FROM space WHERE id = 1) + NEW.size + NEW.thumbnail_size > 1073741824
BEGIN SELECT RAISE(ABORT, 'QUOTA_EXCEEDED'); END;

DROP TRIGGER items_insert;
CREATE TRIGGER items_insert AFTER INSERT ON items BEGIN
  UPDATE space SET bytes = bytes + CASE WHEN NEW.object_key IS NOT NULL THEN NEW.size + NEW.thumbnail_size ELSE 0 END,
    revision = revision + 1 WHERE id = 1;
END;
DROP TRIGGER items_delete;
CREATE TRIGGER items_delete AFTER DELETE ON items BEGIN
  UPDATE space SET bytes = bytes - CASE WHEN OLD.object_key IS NOT NULL THEN OLD.size + OLD.thumbnail_size ELSE 0 END,
    revision = revision + 1 WHERE id = 1;
END;

CREATE INDEX items_state ON items(status, expires_at);
