-- NexBot Migration 0005: Built-in NexBridge Content Sync Module Tables (Isolated nb_sync_* namespace, NB-D15).

CREATE TABLE IF NOT EXISTS nb_sync_sessions (
  session_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id),
  chat_id TEXT NOT NULL,
  topic_id TEXT,
  actor_tg_user_id TEXT NOT NULL,
  source_message_id TEXT NOT NULL,
  control_message_id TEXT,
  content TEXT NOT NULL DEFAULT '',
  selected_tags_json TEXT NOT NULL DEFAULT '[]',
  media_settle_token TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_nb_sync_sessions_expires
  ON nb_sync_sessions (expires_at);

CREATE TABLE IF NOT EXISTS nb_sync_media (
  session_id TEXT NOT NULL REFERENCES nb_sync_sessions(session_id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL,
  file_id TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  PRIMARY KEY (session_id, message_id)
);

CREATE TABLE IF NOT EXISTS nb_sync_jobs (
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

-- Register built-in NexBridge service identity (idempotent)
INSERT OR IGNORE INTO services (
  id, service_key, display_name, kind, allowed_actions_json, allowed_route_keys_json, is_enabled, created_at, updated_at
) VALUES (
  'svc_nexbridge_builtin',
  'nexbridge_builtin',
  'NexBridge 内容同步（内置模块）',
  'builtin',
  '["send","edit","media_read","callback_handle"]',
  '["nexbridge.inbox","nexbridge.channel.public","nexbridge.channel.private"]',
  1,
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
  strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
);

UPDATE installation
SET schema_version = 5,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND schema_version < 5;
