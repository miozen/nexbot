-- NexBot Migration 0009: Per-topic message auto-delete retention & tracked_messages table.

ALTER TABLE chat_targets
  ADD COLUMN auto_delete_hours INTEGER CHECK (auto_delete_hours IS NULL OR auto_delete_hours IN (6, 24, 47));

CREATE TABLE IF NOT EXISTS tracked_messages (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  topic_key TEXT NOT NULL DEFAULT '',
  message_id INTEGER NOT NULL,
  sent_at TEXT NOT NULL,
  delete_after TEXT NOT NULL,
  UNIQUE (bot_id, chat_id, message_id)
);

CREATE INDEX IF NOT EXISTS idx_tracked_messages_due
  ON tracked_messages (delete_after, bot_id, chat_id);

CREATE INDEX IF NOT EXISTS idx_tracked_messages_topic
  ON tracked_messages (bot_id, chat_id, topic_key);

UPDATE installation
SET schema_version = 9,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND schema_version < 9;
