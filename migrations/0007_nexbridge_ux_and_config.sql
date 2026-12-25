-- NexBot Migration 0007: NexBridge Keyboard Token Reuse & Admin-Managed Encrypted Memos Config.

ALTER TABLE nb_sync_sessions ADD COLUMN keyboard_tokens_json TEXT;

CREATE TABLE IF NOT EXISTS nb_module_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  memos_base_url TEXT,
  memos_token_enc TEXT,
  memos_token_hint TEXT,
  updated_at TEXT NOT NULL
);

INSERT INTO nb_module_config (id, updated_at)
VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
ON CONFLICT(id) DO NOTHING;

UPDATE installation
SET schema_version = 7,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND schema_version < 7;
