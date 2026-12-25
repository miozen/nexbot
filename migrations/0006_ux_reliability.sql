-- NexBot Migration 0006: UX-01 Reliability (No-Topic Contact Reply Mapping).

CREATE TABLE IF NOT EXISTS contact_relay_messages (
  bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
  admin_message_id TEXT NOT NULL,
  visitor_tg_user_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (bot_id, admin_message_id)
);

CREATE INDEX IF NOT EXISTS idx_contact_relay_messages_expires
  ON contact_relay_messages (expires_at);

UPDATE installation
SET schema_version = 6,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND schema_version < 6;
