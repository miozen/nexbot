-- NexBot Migration 0002: Multi-Bot Registry, Encrypted Secrets, Service Registry & Logical Message Bindings.

CREATE TABLE IF NOT EXISTS bots (
  id TEXT PRIMARY KEY,
  bot_key TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('primary', 'backup', 'other')),
  tg_bot_id TEXT,
  tg_username TEXT,
  has_topics_enabled INTEGER NOT NULL DEFAULT 0 CHECK (has_topics_enabled IN (0, 1)),
  webhook_url TEXT,
  webhook_verified_at TEXT,
  status TEXT NOT NULL DEFAULT 'standby' CHECK (status IN ('active', 'standby', 'disabled', 'error')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Enforce at most one active primary bot at any time (NB-D18).
CREATE UNIQUE INDEX IF NOT EXISTS idx_bots_single_active
  ON bots (status)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS bot_secrets (
  bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE,
  bot_token_enc TEXT NOT NULL,
  bot_token_hint TEXT NOT NULL,
  webhook_secret_enc TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS services (
  id TEXT PRIMARY KEY,
  service_key TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('builtin', 'service_binding', 'http')),
  binding_name TEXT,
  endpoint_url TEXT,
  api_token_hash TEXT,
  callback_secret_enc TEXT,
  allowed_actions_json TEXT NOT NULL DEFAULT '[]',
  is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS logical_messages (
  id TEXT PRIMARY KEY,
  service_key TEXT NOT NULL,
  logical_message_key TEXT NOT NULL,
  bot_id TEXT NOT NULL REFERENCES bots(id),
  chat_id TEXT NOT NULL,
  topic_id TEXT,
  primary_message_id TEXT NOT NULL,
  chunk_message_ids_json TEXT NOT NULL DEFAULT '[]',
  media_message_id TEXT,
  render_mode TEXT NOT NULL CHECK (render_mode IN ('text', 'photo', 'text_split', 'media_group', 'document', 'voice')),
  is_pinned INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned IN (0, 1)),
  runtime_epoch INTEGER NOT NULL DEFAULT 1 CHECK (runtime_epoch >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (service_key, logical_message_key, bot_id)
);

CREATE INDEX IF NOT EXISTS idx_logical_messages_lookup
  ON logical_messages (bot_id, chat_id, primary_message_id);

UPDATE installation
SET schema_version = 2,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND schema_version < 2;
