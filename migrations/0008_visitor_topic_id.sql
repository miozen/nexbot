-- NexBot Migration 0008: Preserve visitor-side private forum topic_id for threaded-mode replies.

ALTER TABLE private_contacts ADD COLUMN visitor_topic_id TEXT;

UPDATE installation
SET schema_version = 8,
    updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE id = 1 AND schema_version < 8;
