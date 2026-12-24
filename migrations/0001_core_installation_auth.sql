-- NexBot Migration 0001: Core Installation Metadata, Owner Auth, System Settings, Audit & D1 Guards.
-- Note: Cloudflare D1 executes each migration without explicit BEGIN/COMMIT statements.

CREATE TABLE IF NOT EXISTS _d1_guards (
  id TEXT PRIMARY KEY,
  must_be_one INTEGER NOT NULL CHECK (must_be_one = 1)
);

CREATE TABLE IF NOT EXISTS installation (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  schema_version INTEGER NOT NULL DEFAULT 1 CHECK (schema_version >= 1),
  runtime_epoch INTEGER NOT NULL DEFAULT 1 CHECK (runtime_epoch >= 1),
  owner_password_algorithm TEXT,
  owner_password_iterations INTEGER,
  owner_password_salt_hex TEXT,
  owner_password_hash_hex TEXT,
  maintenance_mode INTEGER NOT NULL DEFAULT 0 CHECK (maintenance_mode IN (0, 1)),
  automation_paused INTEGER NOT NULL DEFAULT 0 CHECK (automation_paused IN (0, 1)),
  admin_tg_user_id TEXT,
  admin_tg_username TEXT,
  admin_private_chat_id TEXT,
  active_bot_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO installation (id, schema_version, runtime_epoch, created_at, updated_at)
VALUES (
  1,
  1,
  1,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
)
ON CONFLICT(id) DO NOTHING;

CREATE TABLE IF NOT EXISTS admin_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token TEXT NOT NULL,
  remember_me INTEGER NOT NULL DEFAULT 0 CHECK (remember_me IN (0, 1)),
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires
  ON admin_sessions (expires_at);

CREATE TABLE IF NOT EXISTS system_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  theme TEXT NOT NULL DEFAULT 'system' CHECK (theme IN ('system', 'light', 'dark')),
  contact_enabled INTEGER NOT NULL DEFAULT 1 CHECK (contact_enabled IN (0, 1)),
  contact_rate_limit_per_min INTEGER NOT NULL DEFAULT 6 CHECK (contact_rate_limit_per_min >= 1),
  contact_rate_limit_per_hour INTEGER NOT NULL DEFAULT 30 CHECK (contact_rate_limit_per_hour >= 1),
  inbound_retention_days INTEGER NOT NULL DEFAULT 7 CHECK (inbound_retention_days >= 1),
  ephemeral_media_retention_hours INTEGER NOT NULL DEFAULT 24 CHECK (ephemeral_media_retention_hours >= 1),
  job_retention_days INTEGER NOT NULL DEFAULT 30 CHECK (job_retention_days >= 1),
  updated_at TEXT NOT NULL
);

INSERT INTO system_settings (id, updated_at)
VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
ON CONFLICT(id) DO NOTHING;

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  request_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_events_created
  ON audit_events (created_at DESC);
