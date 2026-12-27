-- NexBot Migration 0011: Per-conversation message retention days (NULL = permanent by default).

ALTER TABLE conversations
  ADD COLUMN retention_days INTEGER CHECK (retention_days IS NULL OR retention_days >= 1);

UPDATE installation
SET schema_version = 11,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND schema_version < 11;
