-- NexBot Migration 0010: Unified Message Center (conversations, messages), Multi-Channel Outbox (nullable bot_id + email target) & Email/Reminder Settings.

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  bot_id TEXT REFERENCES bots(id) ON DELETE SET NULL,
  channel_type TEXT NOT NULL CHECK (channel_type IN ('telegram_private', 'telegram_topic', 'telegram_group', 'telegram_channel', 'system', 'gateway')),
  conversation_key TEXT NOT NULL UNIQUE,
  external_chat_id TEXT,
  external_topic_id TEXT,
  peer_user_id TEXT,
  peer_username TEXT,
  title TEXT NOT NULL DEFAULT '',
  subtitle TEXT NOT NULL DEFAULT '',
  last_message_preview TEXT NOT NULL DEFAULT '',
  last_message_at TEXT,
  last_inbound_at TEXT,
  last_replied_at TEXT,
  unreplied_reminded_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_conversations_last_msg
  ON conversations (last_message_at DESC);

CREATE INDEX IF NOT EXISTS idx_conversations_unreplied
  ON conversations (channel_type, last_inbound_at, last_replied_at);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  source_channel TEXT NOT NULL CHECK (source_channel IN ('telegram', 'web', 'gateway', 'system')),
  sender_type TEXT NOT NULL CHECK (sender_type IN ('visitor', 'admin', 'service', 'system', 'bot')),
  sender_id TEXT,
  sender_name TEXT NOT NULL DEFAULT '',
  body_text TEXT NOT NULL DEFAULT '',
  media_meta_json TEXT NOT NULL DEFAULT '[]',
  telegram_chat_id TEXT,
  telegram_topic_id TEXT,
  telegram_message_id TEXT,
  inbound_event_id TEXT,
  delivery_job_id TEXT,
  is_pinned_retention INTEGER NOT NULL DEFAULT 0 CHECK (is_pinned_retention IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_conv_created
  ON messages (conversation_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_messages_retention
  ON messages (is_pinned_retention, created_at);

CREATE INDEX IF NOT EXISTS idx_messages_delivery_job
  ON messages (delivery_job_id);

-- Safely rebuild delivery_targets & delivery_jobs so:
-- 1) delivery_jobs.bot_id can be NULL (for pure-Email / non-Telegram delivery jobs)
-- 2) delivery_jobs.job_kind allows 'web_reply'
-- 3) delivery_jobs.message_id links to messages(id)
-- 4) delivery_targets.target_type allows 'email'

CREATE TABLE delivery_targets_v10_backup (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  target_key TEXT NOT NULL,
  target_type TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  last_error TEXT,
  external_ref_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT INTO delivery_targets_v10_backup (
  id, job_id, target_key, target_type, status, attempts, last_error, external_ref_json, updated_at
)
SELECT
  id, job_id, target_key, target_type, status, attempts, last_error, external_ref_json, updated_at
FROM delivery_targets;

CREATE TABLE nb_sync_jobs_v10_backup (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  delivery_job_id TEXT NOT NULL,
  visibility TEXT NOT NULL,
  selected_tags_json TEXT NOT NULL,
  result_chat_id TEXT NOT NULL,
  result_topic_id TEXT,
  result_message_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

INSERT INTO nb_sync_jobs_v10_backup (
  id, session_id, delivery_job_id, visibility, selected_tags_json,
  result_chat_id, result_topic_id, result_message_id, created_at
)
SELECT
  id, session_id, delivery_job_id, visibility, selected_tags_json,
  result_chat_id, result_topic_id, result_message_id, created_at
FROM nb_sync_jobs;

DROP TABLE delivery_targets;
DROP TABLE nb_sync_jobs;

CREATE TABLE delivery_jobs_v10_new (
  id TEXT PRIMARY KEY,
  service_key TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  bot_id TEXT REFERENCES bots(id),
  job_kind TEXT NOT NULL CHECK (job_kind IN ('send', 'upsert', 'edit', 'pin', 'multi_target', 'contact_relay', 'web_reply')),
  logical_message_key TEXT,
  message_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'leased', 'sent', 'partial', 'retry', 'unknown', 'dead', 'cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  next_attempt_at TEXT NOT NULL,
  lease_until TEXT,
  last_error TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  UNIQUE (service_key, idempotency_key)
);

INSERT INTO delivery_jobs_v10_new (
  id, service_key, idempotency_key, request_hash, bot_id, job_kind,
  logical_message_key, message_id, status, attempts, max_attempts,
  next_attempt_at, lease_until, last_error, payload_json,
  created_at, updated_at, completed_at
)
SELECT
  id, service_key, idempotency_key, request_hash, bot_id, job_kind,
  logical_message_key, NULL, status, attempts, max_attempts,
  next_attempt_at, lease_until, last_error, payload_json,
  created_at, updated_at, completed_at
FROM delivery_jobs;

DROP TABLE delivery_jobs;
ALTER TABLE delivery_jobs_v10_new RENAME TO delivery_jobs;

CREATE INDEX IF NOT EXISTS idx_delivery_jobs_due
  ON delivery_jobs (status, next_attempt_at);

CREATE INDEX IF NOT EXISTS idx_delivery_jobs_bot_status
  ON delivery_jobs (bot_id, status);

CREATE INDEX IF NOT EXISTS idx_delivery_jobs_message
  ON delivery_jobs (message_id);

CREATE TABLE delivery_targets (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES delivery_jobs(id) ON DELETE CASCADE,
  target_key TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('telegram_chat', 'telegram_channel', 'memos', 'service_webhook', 'email')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'retry', 'unknown', 'failed', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  external_ref_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  UNIQUE (job_id, target_key)
);

INSERT INTO delivery_targets (
  id, job_id, target_key, target_type, status, attempts, last_error, external_ref_json, updated_at
)
SELECT
  id, job_id, target_key, target_type, status, attempts, last_error, external_ref_json, updated_at
FROM delivery_targets_v10_backup;

DROP TABLE delivery_targets_v10_backup;

CREATE TABLE nb_sync_jobs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES nb_sync_sessions(session_id),
  delivery_job_id TEXT NOT NULL REFERENCES delivery_jobs(id),
  visibility TEXT NOT NULL CHECK (visibility IN ('PUBLIC', 'PRIVATE')),
  selected_tags_json TEXT NOT NULL DEFAULT '[]',
  result_chat_id TEXT NOT NULL,
  result_topic_id TEXT,
  result_message_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (session_id, visibility)
);

CREATE INDEX IF NOT EXISTS idx_nb_sync_jobs_delivery
  ON nb_sync_jobs (delivery_job_id);

INSERT INTO nb_sync_jobs (
  id, session_id, delivery_job_id, visibility, selected_tags_json,
  result_chat_id, result_topic_id, result_message_id, created_at
)
SELECT
  id, session_id, delivery_job_id, visibility, selected_tags_json,
  result_chat_id, result_topic_id, result_message_id, created_at
FROM nb_sync_jobs_v10_backup;

DROP TABLE nb_sync_jobs_v10_backup;

-- Extend system_settings with message retention, Email channel & unreplied reminder settings
ALTER TABLE system_settings
  ADD COLUMN message_retention_days INTEGER NOT NULL DEFAULT 90 CHECK (message_retention_days >= 1);

ALTER TABLE system_settings
  ADD COLUMN email_enabled INTEGER NOT NULL DEFAULT 0 CHECK (email_enabled IN (0, 1));

ALTER TABLE system_settings
  ADD COLUMN email_from TEXT NOT NULL DEFAULT '';

ALTER TABLE system_settings
  ADD COLUMN email_to TEXT NOT NULL DEFAULT '';

ALTER TABLE system_settings
  ADD COLUMN failure_alert_email_enabled INTEGER NOT NULL DEFAULT 0 CHECK (failure_alert_email_enabled IN (0, 1));

ALTER TABLE system_settings
  ADD COLUMN unreplied_remind_enabled INTEGER NOT NULL DEFAULT 0 CHECK (unreplied_remind_enabled IN (0, 1));

ALTER TABLE system_settings
  ADD COLUMN unreplied_remind_minutes INTEGER NOT NULL DEFAULT 15 CHECK (unreplied_remind_minutes >= 1);

UPDATE installation
SET schema_version = 10,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND schema_version < 10;
