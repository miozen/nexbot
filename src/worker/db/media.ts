import {
  decodeBase64ToBytes,
  encodeBytesToBase64,
} from "../../domain/auth/crypto";

export interface MediaAssetRecord {
  id: string;
  serviceKey: string;
  mediaKey: string;
  storageKind: "d1_inline" | "r2" | "inbound_ref";
  r2ObjectKey: string | null;
  contentType: string;
  filename: string;
  byteSize: number;
  retention: "ephemeral" | "reusable";
  expiresAt: string | null;
}

interface MediaAssetRow {
  id: string;
  service_key: string;
  media_key: string;
  storage_kind: "d1_inline" | "r2" | "inbound_ref";
  r2_object_key: string | null;
  inline_base64: string | null;
  content_type: string;
  filename: string;
  byte_size: number;
  retention: "ephemeral" | "reusable";
  expires_at: string | null;
}

export async function upsertInlineMediaAsset(params: {
  db: D1Database;
  serviceKey: string;
  mediaKey: string;
  bytes: Uint8Array;
  contentType: string;
  filename: string;
  retention: "ephemeral" | "reusable";
  ttlHours?: number;
  r2Bucket?: R2Bucket;
}): Promise<MediaAssetRecord> {
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt =
    params.retention === "ephemeral"
      ? new Date(now.getTime() + (params.ttlHours ?? 24) * 3600 * 1000).toISOString()
      : null;

  const useR2 = Boolean(params.r2Bucket && params.bytes.byteLength > 256 * 1024);
  const id = `med_${crypto.randomUUID().slice(0, 12)}`;
  let r2Key: string | null = null;
  let inlineBase64: string | null = null;
  const storageKind: "d1_inline" | "r2" = useR2 ? "r2" : "d1_inline";

  if (useR2 && params.r2Bucket) {
    r2Key = `media/${params.serviceKey}/${params.mediaKey}`;
    await params.r2Bucket.put(r2Key, params.bytes, {
      httpMetadata: { contentType: params.contentType },
    });
  } else {
    inlineBase64 = encodeBytesToBase64(params.bytes);
  }

  await params.db
    .prepare(
      `INSERT INTO media_assets (
         id, service_key, media_key, storage_kind, r2_object_key, inline_base64,
         content_type, filename, byte_size, retention, expires_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(service_key, media_key) DO UPDATE SET
         storage_kind = excluded.storage_kind,
         r2_object_key = excluded.r2_object_key,
         inline_base64 = excluded.inline_base64,
         content_type = excluded.content_type,
         filename = excluded.filename,
         byte_size = excluded.byte_size,
         retention = excluded.retention,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at`,
    )
    .bind(
      id,
      params.serviceKey,
      params.mediaKey,
      storageKind,
      r2Key,
      inlineBase64,
      params.contentType,
      params.filename,
      params.bytes.byteLength,
      params.retention,
      expiresAt,
      nowIso,
      nowIso,
    )
    .run();

  const row = await params.db
    .prepare(
      `SELECT * FROM media_assets WHERE service_key = ? AND media_key = ? LIMIT 1`,
    )
    .bind(params.serviceKey, params.mediaKey)
    .first<MediaAssetRow>();

  if (!row) {
    throw new Error("保存媒体资产后读取失败。");
  }

  // Invalidate per-bot file_id cache when source binary is updated
  await params.db
    .prepare(`DELETE FROM media_bot_cache WHERE media_asset_id = ?`)
    .bind(row.id)
    .run();

  return {
    id: row.id,
    serviceKey: row.service_key,
    mediaKey: row.media_key,
    storageKind: row.storage_kind,
    r2ObjectKey: row.r2_object_key,
    contentType: row.content_type,
    filename: row.filename,
    byteSize: row.byte_size,
    retention: row.retention,
    expiresAt: row.expires_at,
  };
}

export async function loadMediaAssetWithBytes(params: {
  db: D1Database;
  serviceKey: string;
  mediaKey: string;
  r2Bucket?: R2Bucket;
}): Promise<{ asset: MediaAssetRecord; bytes: Uint8Array } | null> {
  const row = await params.db
    .prepare(
      `SELECT * FROM media_assets WHERE service_key = ? AND media_key = ? LIMIT 1`,
    )
    .bind(params.serviceKey, params.mediaKey)
    .first<MediaAssetRow>();

  if (!row) return null;

  let bytes: Uint8Array | null = null;
  if (row.storage_kind === "r2" && row.r2_object_key && params.r2Bucket) {
    const obj = await params.r2Bucket.get(row.r2_object_key);
    if (obj) {
      bytes = new Uint8Array(await obj.arrayBuffer());
    }
  } else if (row.storage_kind === "d1_inline" && row.inline_base64) {
    bytes = decodeBase64ToBytes(row.inline_base64);
  }

  if (!bytes) return null;

  return {
    asset: {
      id: row.id,
      serviceKey: row.service_key,
      mediaKey: row.media_key,
      storageKind: row.storage_kind,
      r2ObjectKey: row.r2_object_key,
      contentType: row.content_type,
      filename: row.filename,
      byteSize: row.byte_size,
      retention: row.retention,
      expiresAt: row.expires_at,
    },
    bytes,
  };
}

export async function getBotCachedFileId(
  db: D1Database,
  mediaAssetId: string,
  botId: string,
): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT telegram_file_id FROM media_bot_cache
       WHERE media_asset_id = ? AND bot_id = ? LIMIT 1`,
    )
    .bind(mediaAssetId, botId)
    .first<{ telegram_file_id: string }>();
  return row?.telegram_file_id ?? null;
}

export async function setBotCachedFileId(
  db: D1Database,
  mediaAssetId: string,
  botId: string,
  telegramFileId: string,
): Promise<void> {
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO media_bot_cache (media_asset_id, bot_id, telegram_file_id, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(media_asset_id, bot_id) DO UPDATE SET
         telegram_file_id = excluded.telegram_file_id,
         updated_at = excluded.updated_at`,
    )
    .bind(mediaAssetId, botId, telegramFileId, nowIso)
    .run();
}

/**
 * Clean up expired ephemeral media ONLY when no active/unfinished delivery_jobs reference it (NB-02 §5.1).
 */
export async function cleanupExpiredEphemeralMedia(params: {
  db: D1Database;
  r2Bucket?: R2Bucket;
  limit?: number;
  now?: Date;
}): Promise<number> {
  const nowIso = (params.now ?? new Date()).toISOString();
  const candidates = await params.db
    .prepare(
      `SELECT id, service_key, media_key, storage_kind, r2_object_key
       FROM media_assets
       WHERE retention = 'ephemeral'
         AND expires_at IS NOT NULL
         AND expires_at <= ?
       LIMIT ?`,
    )
    .bind(nowIso, params.limit ?? 30)
    .all<{
      id: string;
      service_key: string;
      media_key: string;
      storage_kind: string;
      r2_object_key: string | null;
    }>();

  let deleted = 0;
  for (const item of candidates.results) {
    const escapedKey = item.media_key
      .replaceAll("\\", "\\\\")
      .replaceAll("%", "\\%")
      .replaceAll("_", "\\_");
    // Protect media still referenced by unfinished delivery jobs (including unknown/retry/pending/leased)
    const activeRef = await params.db
      .prepare(
        `SELECT 1 AS hit FROM delivery_jobs
         WHERE service_key = ?
           AND status IN ('pending', 'leased', 'retry', 'unknown')
           AND payload_json LIKE ? ESCAPE '\\'
         LIMIT 1`,
      )
      .bind(item.service_key, `%"${escapedKey}"%`)
      .first<{ hit: number }>();

    if (activeRef) {
      continue;
    }

    if (item.storage_kind === "r2" && item.r2_object_key && params.r2Bucket) {
      await params.r2Bucket.delete(item.r2_object_key);
    }

    await params.db
      .prepare(`DELETE FROM media_assets WHERE id = ?`)
      .bind(item.id)
      .run();
    deleted += 1;
  }

  return deleted;
}
