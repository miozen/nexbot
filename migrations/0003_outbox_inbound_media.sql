-- NexBot Migration 0003: Inbound Events, Media Groups, Outbox Delivery Jobs, Multi-Target Status, Leases, Job Runs & Media Cache.

CREATE TABLE IF NOT EXISTS inbound_events (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id),
  update_id INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  chat_id TEXT,
  topic_id TEXT,
  actor_tg_user_id TEXT,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'failed', 'ignored')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  content_purged_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (bot_id, update_id)
);

CREATE INDEX IF NOT EXISTS idx_inbound_events_status_created
  ON inbound_events (status, created_at);

CREATE TABLE IF NOT EXISTS inbound_media_groups (
  group_key TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id),
  chat_id TEXT NOT NULL,
  topic_id TEXT,
  actor_tg_user_id TEXT NOT NULL,
  caption TEXT NOT NULL DEFAULT '',
  media_items_json TEXT NOT NULL DEFAULT '[]',
  settle_token TEXT NOT NULL,
  last_item_at TEXT NOT NULL,
  dispatched_at TEXT,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_inbound_media_groups_expires
  ON inbound_media_groups (expires_at);

CREATE TABLE IF NOT EXISTS delivery_jobs (
  id TEXT PRIMARY KEY,
  service_key TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  bot_id TEXT NOT NULL REFERENCES bots(id),
  job_kind TEXT NOT NULL CHECK (job_kind IN ('send', 'upsert', 'edit', 'pin', 'multi_target', 'contact_relay')),
  logical_message_key TEXT,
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

CREATE INDEX IF NOT EXISTS idx_delivery_jobs_due
  ON delivery_jobs (status, next_attempt_at);

CREATE INDEX IF NOT EXISTS idx_delivery_jobs_bot_status
  ON delivery_jobs (bot_id, status);

CREATE TABLE IF NOT EXISTS delivery_targets (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES delivery_jobs(id) ON DELETE CASCADE,
  target_key TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('telegram_chat', 'telegram_channel', 'memos', 'service_webhook')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'retry', 'unknown', 'failed', 'skipped')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  external_ref_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL,
  UNIQUE (job_id, target_key)
);

CREATE TABLE IF NOT EXISTS job_leases (
  lease_key TEXT PRIMARY KEY,
  holder_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS job_runs (
  id TEXT PRIMARY KEY,
  run_kind TEXT NOT NULL CHECK (run_kind IN ('cron', 'manual_cron', 'manual_outbox', 'waituntil')),
  status TEXT NOT NULL CHECK (status IN ('running', 'succeeded', 'partial_failed', 'failed', 'skipped_paused', 'skipped_maintenance', 'skipped_lease')),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  inbound_recovered INTEGER NOT NULL DEFAULT 0,
  jobs_sent INTEGER NOT NULL DEFAULT 0,
  jobs_retried INTEGER NOT NULL DEFAULT 0,
  jobs_unknown INTEGER NOT NULL DEFAULT 0,
  jobs_dead INTEGER NOT NULL DEFAULT 0,
  error_summary TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_job_runs_started
  ON job_runs (started_at DESC);

CREATE TABLE IF NOT EXISTS media_assets (
  id TEXT PRIMARY KEY,
  service_key TEXT NOT NULL,
  media_key TEXT NOT NULL,
  storage_kind TEXT NOT NULL CHECK (storage_kind IN ('d1_inline', 'r2', 'inbound_ref')),
  r2_object_key TEXT,
  inline_base64 TEXT,
  content_type TEXT NOT NULL,
  filename TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size > 0),
  retention TEXT NOT NULL CHECK (retention IN ('ephemeral', 'reusable')),
  expires_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (service_key, media_key)
);

CREATE INDEX IF NOT EXISTS idx_media_assets_retention
  ON media_assets (retention, expires_at);

CREATE TABLE IF NOT EXISTS media_bot_cache (
  media_asset_id TEXT NOT NULL REFERENCES media_assets(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  telegram_file_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (media_asset_id, bot_id)
);

UPDATE installation
SET schema_version = 3,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND schema_version < 3;
