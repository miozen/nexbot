-- NexBot Migration 0004: NB-03 Routing, Chat Targets, Callback Tokens, Private Contacts, Rate Limits, Bind Codes & Inbound Media Refs.

ALTER TABLE services ADD COLUMN allowed_route_keys_json TEXT NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS admin_bind_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_bind_codes_expires
  ON admin_bind_codes (expires_at);

CREATE TABLE IF NOT EXISTS bot_switch_logs (
  id TEXT PRIMARY KEY,
  from_bot_id TEXT,
  to_bot_id TEXT NOT NULL,
  precheck_json TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('succeeded', 'failed', 'rolled_back')),
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_targets (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id),
  chat_id TEXT NOT NULL,
  topic_id TEXT,
  topic_key TEXT NOT NULL DEFAULT '',
  chat_type TEXT NOT NULL CHECK (chat_type IN ('private', 'private_topic', 'group', 'supergroup', 'channel')),
  title TEXT NOT NULL DEFAULT '',
  topic_title TEXT NOT NULL DEFAULT '',
  bot_can_send INTEGER NOT NULL DEFAULT 1 CHECK (bot_can_send IN (0, 1)),
  bot_can_pin INTEGER NOT NULL DEFAULT 0 CHECK (bot_can_pin IN (0, 1)),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (bot_id, chat_id, topic_key)
);

CREATE INDEX IF NOT EXISTS idx_chat_targets_bot_chat
  ON chat_targets (bot_id, chat_id);

CREATE TABLE IF NOT EXISTS routes (
  id TEXT PRIMARY KEY,
  route_key TEXT NOT NULL UNIQUE,
  service_key TEXT NOT NULL REFERENCES services(service_key),
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound', 'bidirectional')),
  target_chat_id TEXT,
  target_topic_id TEXT,
  command_patterns_json TEXT NOT NULL DEFAULT '[]',
  access_policy TEXT NOT NULL DEFAULT 'admin_only' CHECK (access_policy IN ('admin_only', 'bound_group', 'allowlist', 'public_contact')),
  allowlist_tg_ids_json TEXT NOT NULL DEFAULT '[]',
  priority INTEGER NOT NULL DEFAULT 100,
  is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_routes_enabled_priority
  ON routes (is_enabled, priority ASC);

CREATE TABLE IF NOT EXISTS message_templates (
  id TEXT PRIMARY KEY,
  template_key TEXT NOT NULL UNIQUE,
  service_key TEXT,
  title TEXT NOT NULL,
  body_template TEXT NOT NULL,
  parse_mode TEXT NOT NULL DEFAULT 'HTML',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS callback_tokens (
  token TEXT PRIMARY KEY,
  service_key TEXT NOT NULL,
  bot_id TEXT NOT NULL REFERENCES bots(id),
  action TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  bound_chat_id TEXT,
  bound_topic_id TEXT,
  bound_message_id TEXT,
  bound_actor_tg_user_id TEXT,
  single_use INTEGER NOT NULL DEFAULT 0 CHECK (single_use IN (0, 1)),
  runtime_epoch INTEGER NOT NULL DEFAULT 1 CHECK (runtime_epoch >= 1),
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_callback_tokens_expires
  ON callback_tokens (expires_at);

CREATE INDEX IF NOT EXISTS idx_callback_tokens_service_created
  ON callback_tokens (service_key, created_at);

CREATE TABLE IF NOT EXISTS private_contacts (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id),
  visitor_tg_user_id TEXT NOT NULL,
  visitor_username TEXT,
  visitor_display_name TEXT NOT NULL DEFAULT '',
  admin_topic_id TEXT,
  is_blocked INTEGER NOT NULL DEFAULT 0 CHECK (is_blocked IN (0, 1)),
  blocked_reason TEXT,
  last_active_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (bot_id, visitor_tg_user_id)
);

CREATE INDEX IF NOT EXISTS idx_private_contacts_admin_topic
  ON private_contacts (bot_id, admin_topic_id);

CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  bucket_key TEXT PRIMARY KEY,
  window_start TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_expires
  ON rate_limit_buckets (expires_at);

CREATE TABLE IF NOT EXISTS inbound_media_refs (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  bot_id TEXT NOT NULL REFERENCES bots(id),
  service_key TEXT NOT NULL,
  file_id TEXT NOT NULL,
  file_unique_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('photo', 'document', 'voice')),
  mime_type TEXT,
  filename TEXT,
  file_size INTEGER,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_inbound_media_refs_expires
  ON inbound_media_refs (expires_at);

UPDATE installation
SET schema_version = 4,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND schema_version < 4;
