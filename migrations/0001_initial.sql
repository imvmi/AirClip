CREATE TABLE space (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bytes INTEGER NOT NULL DEFAULT 0 CHECK (bytes >= 0),
  revision INTEGER NOT NULL DEFAULT 0,
  -- Shared cooldown for visit-triggered cleanup, independent of feed revisions.
  cleanup_after INTEGER NOT NULL DEFAULT 0
);
INSERT INTO space (id) VALUES (1);

CREATE TABLE items (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('text', 'image', 'file')),
  text TEXT,
  name TEXT,
  mime TEXT,
  size INTEGER NOT NULL CHECK (size >= 0),
  object_key TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending', 'uploading', 'ready', 'deleting')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  device TEXT NOT NULL DEFAULT '',
  -- Thumbnail bytes are staged only during upload, then moved into private R2.
  thumbnail_data TEXT,
  thumbnail_size INTEGER NOT NULL DEFAULT 0 CHECK (thumbnail_size >= 0)
);
CREATE INDEX items_feed ON items(status, created_at DESC, id DESC);
CREATE INDEX items_expiry ON items(expires_at);
CREATE INDEX items_pending ON items(status, updated_at);
CREATE INDEX items_state ON items(status, expires_at);

-- The quota includes reserved uploads and files awaiting deletion. This trigger
-- makes concurrent reservations atomic, including those from different devices.
CREATE TRIGGER items_quota BEFORE INSERT ON items
WHEN NEW.object_key IS NOT NULL AND
  (SELECT bytes FROM space WHERE id = 1) + NEW.size + NEW.thumbnail_size > 1073741824
BEGIN SELECT RAISE(ABORT, 'QUOTA_EXCEEDED'); END;

CREATE TRIGGER items_insert AFTER INSERT ON items BEGIN
  UPDATE space SET bytes = bytes + CASE WHEN NEW.object_key IS NOT NULL THEN NEW.size + NEW.thumbnail_size ELSE 0 END,
    revision = revision + 1 WHERE id = 1;
END;
CREATE TRIGGER items_delete AFTER DELETE ON items BEGIN
  UPDATE space SET bytes = bytes - CASE WHEN OLD.object_key IS NOT NULL THEN OLD.size + OLD.thumbnail_size ELSE 0 END,
    revision = revision + 1 WHERE id = 1;
END;
CREATE TRIGGER items_update AFTER UPDATE ON items BEGIN
  UPDATE space SET revision = revision + 1 WHERE id = 1;
END;

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  auth_version TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_expiry ON sessions(expires_at);

CREATE TABLE login_attempts (
  key TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE shortcut_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  auth_version TEXT NOT NULL,
  name TEXT NOT NULL,
  suffix TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX shortcut_tokens_expiry ON shortcut_tokens(expires_at);

CREATE TABLE request_receipts (
  request_id TEXT PRIMARY KEY,
  payload_hash TEXT NOT NULL,
  item_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX request_receipts_expiry ON request_receipts(expires_at);
