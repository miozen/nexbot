import { generateRandomHex, sha256Hex } from "../../domain/auth/crypto";
import { prepareAuditStatement } from "./audit";

export interface PrivateContactRecord {
  id: string;
  botId: string;
  visitorTgUserId: string;
  visitorUsername: string | null;
  visitorDisplayName: string;
  adminTopicId: string | null;
  visitorTopicId: string | null;
  isBlocked: boolean;
  blockedReason: string | null;
  lastActiveAt: string;
  createdAt: string;
  updatedAt: string;
}

interface PrivateContactRow {
  id: string;
  bot_id: string;
  visitor_tg_user_id: string;
  visitor_username: string | null;
  visitor_display_name: string;
  admin_topic_id: string | null;
  visitor_topic_id: string | null;
  is_blocked: number;
  blocked_reason: string | null;
  last_active_at: string;
  created_at: string;
  updated_at: string;
}

function mapContactRow(row: PrivateContactRow): PrivateContactRecord {
  return {
    id: row.id,
    botId: row.bot_id,
    visitorTgUserId: row.visitor_tg_user_id,
    visitorUsername: row.visitor_username,
    visitorDisplayName: row.visitor_display_name,
    adminTopicId: row.admin_topic_id,
    visitorTopicId: row.visitor_topic_id ?? null,
    isBlocked: row.is_blocked === 1,
    blockedReason: row.blocked_reason,
    lastActiveAt: row.last_active_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function getPrivateContactByVisitor(
  db: D1Database,
  botId: string,
  visitorTgUserId: string,
): Promise<PrivateContactRecord | null> {
  const row = await db
    .prepare(
      `SELECT * FROM private_contacts
       WHERE bot_id = ? AND visitor_tg_user_id = ?
       LIMIT 1`,
    )
    .bind(botId, visitorTgUserId)
    .first<PrivateContactRow>();
  return row ? mapContactRow(row) : null;
}

export async function getPrivateContactByAdminTopic(
  db: D1Database,
  botId: string,
  adminTopicId: string,
): Promise<PrivateContactRecord | null> {
  const row = await db
    .prepare(
      `SELECT * FROM private_contacts
       WHERE bot_id = ? AND admin_topic_id = ?
       LIMIT 1`,
    )
    .bind(botId, adminTopicId)
    .first<PrivateContactRow>();
  return row ? mapContactRow(row) : null;
}

export async function upsertPrivateContact(params: {
  db: D1Database;
  botId: string;
  visitorTgUserId: string;
  visitorUsername?: string | null;
  visitorDisplayName: string;
  adminTopicId?: string | null;
  visitorTopicId?: string | null;
}): Promise<PrivateContactRecord> {
  const nowIso = new Date().toISOString();
  const id = `cnt_${crypto.randomUUID().slice(0, 12)}`;

  await params.db
    .prepare(
      `INSERT INTO private_contacts (
         id, bot_id, visitor_tg_user_id, visitor_username, visitor_display_name,
         admin_topic_id, visitor_topic_id, is_blocked, last_active_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
       ON CONFLICT(bot_id, visitor_tg_user_id) DO UPDATE SET
         visitor_username = COALESCE(excluded.visitor_username, private_contacts.visitor_username),
         visitor_display_name = CASE
           WHEN excluded.visitor_display_name <> '' THEN excluded.visitor_display_name
           ELSE private_contacts.visitor_display_name
         END,
         admin_topic_id = COALESCE(excluded.admin_topic_id, private_contacts.admin_topic_id),
         visitor_topic_id = COALESCE(excluded.visitor_topic_id, private_contacts.visitor_topic_id),
         last_active_at = excluded.last_active_at,
         updated_at = excluded.updated_at`,
    )
    .bind(
      id,
      params.botId,
      params.visitorTgUserId,
      params.visitorUsername ?? null,
      params.visitorDisplayName,
      params.adminTopicId ?? null,
      params.visitorTopicId ?? null,
      nowIso,
      nowIso,
      nowIso,
    )
    .run();

  const loaded = await getPrivateContactByVisitor(
    params.db,
    params.botId,
    params.visitorTgUserId,
  );
  if (!loaded) {
    throw new Error("保存私人联络映射后读取失败。");
  }
  return loaded;
}

export async function clearPrivateContactVisitorTopic(
  db: D1Database,
  botId: string,
  visitorTgUserId: string,
): Promise<void> {
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `UPDATE private_contacts
       SET visitor_topic_id = NULL, updated_at = ?
       WHERE bot_id = ? AND visitor_tg_user_id = ?`,
    )
    .bind(nowIso, botId, visitorTgUserId)
    .run();
}

export async function setPrivateContactBlocked(params: {
  db: D1Database;
  botId: string;
  visitorTgUserId: string;
  blocked: boolean;
  reason?: string | null;
  requestId: string;
}): Promise<void> {
  const nowIso = new Date().toISOString();
  const existing = await getPrivateContactByVisitor(
    params.db,
    params.botId,
    params.visitorTgUserId,
  );
  if (!existing) {
    await upsertPrivateContact({
      db: params.db,
      botId: params.botId,
      visitorTgUserId: params.visitorTgUserId,
      visitorDisplayName: `User ${params.visitorTgUserId.slice(-4)}`,
    });
  }

  await params.db.batch([
    params.db
      .prepare(
        `UPDATE private_contacts
         SET is_blocked = ?, blocked_reason = ?, updated_at = ?
         WHERE bot_id = ? AND visitor_tg_user_id = ?`,
      )
      .bind(
        params.blocked ? 1 : 0,
        params.blocked ? (params.reason?.trim() || null) : null,
        nowIso,
        params.botId,
        params.visitorTgUserId,
      ),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: params.blocked ? "contact.block" : "contact.unblock",
      entityType: "private_contact",
      entityId: `${params.botId}:${params.visitorTgUserId}`,
      summary: params.blocked
        ? `拉黑访客 ${params.visitorTgUserId}${params.reason ? `：${params.reason}` : ""}`
        : `解除访客 ${params.visitorTgUserId} 黑名单`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
}

/**
 * Fixed-window rate limiter backed by D1 `rate_limit_buckets`.
 */
export async function checkAndIncrementRateLimit(params: {
  db: D1Database;
  bucketKey: string;
  limit: number;
  windowSeconds: number;
  now?: Date;
}): Promise<{ allowed: boolean; currentCount: number; retryAfterSeconds: number }> {
  const now = params.now ?? new Date();
  const windowMs = params.windowSeconds * 1000;
  const windowStartMs = Math.floor(now.getTime() / windowMs) * windowMs;
  const windowStartIso = new Date(windowStartMs).toISOString();
  const expiresAtIso = new Date(windowStartMs + windowMs).toISOString();

  await params.db
    .prepare(
      `INSERT INTO rate_limit_buckets (bucket_key, window_start, count, expires_at)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         count = CASE
           WHEN rate_limit_buckets.window_start = excluded.window_start
             THEN rate_limit_buckets.count + 1
           ELSE 1
         END,
         window_start = excluded.window_start,
         expires_at = excluded.expires_at`,
    )
    .bind(params.bucketKey, windowStartIso, expiresAtIso)
    .run();

  const row = await params.db
    .prepare(`SELECT count, expires_at FROM rate_limit_buckets WHERE bucket_key = ? LIMIT 1`)
    .bind(params.bucketKey)
    .first<{ count: number; expires_at: string }>();

  const count = row?.count ?? 1;
  const retryAfterSeconds = Math.max(
    1,
    Math.ceil((windowStartMs + windowMs - now.getTime()) / 1000),
  );

  return {
    allowed: count <= params.limit,
    currentCount: count,
    retryAfterSeconds,
  };
}

/**
 * Create a one-time admin bind code (returned plaintext once; only SHA-256 stored in D1).
 */
export async function createAdminBindCode(params: {
  db: D1Database;
  ttlMinutes?: number;
  requestId: string;
  now?: Date;
}): Promise<{ id: string; code: string; expiresAt: string }> {
  const now = params.now ?? new Date();
  const ttlMs = Math.max(1, Math.min(params.ttlMinutes ?? 10, 60)) * 60 * 1000;
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
  const code = `NB-${generateRandomHex(6).toUpperCase()}`;
  const codeHash = await sha256Hex(code);
  const id = `bind_${crypto.randomUUID().slice(0, 12)}`;

  await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO admin_bind_codes (id, code_hash, expires_at, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .bind(id, codeHash, expiresAt, now.toISOString()),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "admin.bind_code.create",
      entityType: "admin_bind_code",
      entityId: id,
      summary: `签发一次性管理员绑定码（有效期至 ${expiresAt}）`,
      requestId: params.requestId,
      createdAt: now.toISOString(),
    }),
  ]);

  return { id, code, expiresAt };
}

/**
 * Verify and atomically consume a one-time admin bind code, binding the single owner's Telegram identity.
 */
export async function consumeAdminBindCode(params: {
  db: D1Database;
  code: string;
  tgUserId: string;
  tgUsername: string | null;
  privateChatId: string;
  requestId: string;
  now?: Date;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const cleanCode = params.code.trim();
  if (!cleanCode) {
    return { ok: false, reason: "请提供有效的绑定码，例如 /bind NB-XXXX。" };
  }

  const now = params.now ?? new Date();
  const nowIso = now.toISOString();
  const codeHash = await sha256Hex(cleanCode);

  const consumeRes = await params.db
    .prepare(
      `UPDATE admin_bind_codes
       SET consumed_at = ?
       WHERE code_hash = ?
         AND consumed_at IS NULL
         AND expires_at > ?`,
    )
    .bind(nowIso, codeHash, nowIso)
    .run();

  if ((consumeRes.meta.changes ?? 0) === 0) {
    return { ok: false, reason: "绑定码无效、已使用或已过期。" };
  }

  await params.db.batch([
    params.db
      .prepare(
        `UPDATE installation
         SET admin_tg_user_id = ?,
             admin_tg_username = ?,
             admin_private_chat_id = ?,
             updated_at = ?
         WHERE id = 1`,
      )
      .bind(params.tgUserId, params.tgUsername, params.privateChatId, nowIso),
    prepareAuditStatement(params.db, {
      actor: `tg:${params.tgUserId}`,
      action: "admin.bind.succeeded",
      entityType: "installation",
      entityId: "1",
      summary: `管理员已绑定 Telegram 身份 ${params.tgUserId} (${params.tgUsername ?? "no_username"})`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);

  return { ok: true };
}

export interface InboundMediaRefRecord {
  id: string;
  eventId: string;
  botId: string;
  serviceKey: string;
  fileId: string;
  fileUniqueId: string;
  kind: "photo" | "document" | "voice";
  mimeType: string | null;
  filename: string | null;
  fileSize: number | null;
  expiresAt: string;
}

export async function createInboundMediaRef(params: {
  db: D1Database;
  eventId: string;
  botId: string;
  serviceKey: string;
  fileId: string;
  fileUniqueId: string;
  kind: "photo" | "document" | "voice";
  mimeType: string | null;
  filename: string | null;
  fileSize: number | null;
  ttlHours?: number;
}): Promise<string> {
  const now = new Date();
  const id = `mref_${crypto.randomUUID().slice(0, 12)}`;
  const expiresAt = new Date(
    now.getTime() + (params.ttlHours ?? 24) * 3600 * 1000,
  ).toISOString();

  await params.db
    .prepare(
      `INSERT INTO inbound_media_refs (
         id, event_id, bot_id, service_key, file_id, file_unique_id,
         kind, mime_type, filename, file_size, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      params.eventId,
      params.botId,
      params.serviceKey,
      params.fileId,
      params.fileUniqueId,
      params.kind,
      params.mimeType,
      params.filename,
      params.fileSize,
      expiresAt,
      now.toISOString(),
    )
    .run();

  return id;
}

export async function getInboundMediaRef(
  db: D1Database,
  mediaRefId: string,
): Promise<InboundMediaRefRecord | null> {
  const row = await db
    .prepare(`SELECT * FROM inbound_media_refs WHERE id = ? LIMIT 1`)
    .bind(mediaRefId)
    .first<{
      id: string;
      event_id: string;
      bot_id: string;
      service_key: string;
      file_id: string;
      file_unique_id: string;
      kind: "photo" | "document" | "voice";
      mime_type: string | null;
      filename: string | null;
      file_size: number | null;
      expires_at: string;
    }>();

  if (!row) return null;
  return {
    id: row.id,
    eventId: row.event_id,
    botId: row.bot_id,
    serviceKey: row.service_key,
    fileId: row.file_id,
    fileUniqueId: row.file_unique_id,
    kind: row.kind,
    mimeType: row.mime_type,
    filename: row.filename,
    fileSize: row.file_size,
    expiresAt: row.expires_at,
  };
}

export async function clearPrivateContactAdminTopic(
  db: D1Database,
  botId: string,
  visitorTgUserId: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE private_contacts
       SET admin_topic_id = NULL, updated_at = ?
       WHERE bot_id = ? AND visitor_tg_user_id = ?`,
    )
    .bind(new Date().toISOString(), botId, visitorTgUserId)
    .run();
}

export async function recordContactRelayMessage(params: {
  db: D1Database;
  botId: string;
  adminMessageId: string;
  visitorTgUserId: string;
  ttlDays?: number;
}): Promise<void> {
  const now = new Date();
  const expiresAt = new Date(
    now.getTime() + (params.ttlDays ?? 7) * 24 * 3600 * 1000,
  ).toISOString();
  await params.db
    .prepare(
      `INSERT INTO contact_relay_messages (
         bot_id, admin_message_id, visitor_tg_user_id, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(bot_id, admin_message_id) DO UPDATE SET
         visitor_tg_user_id = excluded.visitor_tg_user_id,
         expires_at = excluded.expires_at`,
    )
    .bind(
      params.botId,
      params.adminMessageId,
      params.visitorTgUserId,
      expiresAt,
      now.toISOString(),
    )
    .run();
}

export async function lookupVisitorByAdminReplyMessage(
  db: D1Database,
  botId: string,
  adminMessageId: string,
): Promise<string | null> {
  const row = await db
    .prepare(
      `SELECT visitor_tg_user_id FROM contact_relay_messages
       WHERE bot_id = ? AND admin_message_id = ? AND expires_at > ?
       LIMIT 1`,
    )
    .bind(botId, adminMessageId, new Date().toISOString())
    .first<{ visitor_tg_user_id: string }>();
  return row?.visitor_tg_user_id ?? null;
}

export async function cleanupExpiredContactAndRoutingArtifacts(params: {
  db: D1Database;
  now?: Date;
}): Promise<number> {
  const nowIso = (params.now ?? new Date()).toISOString();
  const [r1, r2, r3, r4] = await params.db.batch([
    params.db
      .prepare(`DELETE FROM rate_limit_buckets WHERE expires_at < ?`)
      .bind(nowIso),
    params.db
      .prepare(`DELETE FROM admin_bind_codes WHERE expires_at < ?`)
      .bind(nowIso),
    params.db
      .prepare(`DELETE FROM inbound_media_refs WHERE expires_at < ?`)
      .bind(nowIso),
    params.db
      .prepare(`DELETE FROM contact_relay_messages WHERE expires_at < ?`)
      .bind(nowIso),
  ]);
  return (
    (r1?.meta.changes ?? 0) +
    (r2?.meta.changes ?? 0) +
    (r3?.meta.changes ?? 0) +
    (r4?.meta.changes ?? 0)
  );
}
