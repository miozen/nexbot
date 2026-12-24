import type {
  InboundEventStatus,
  NormalizedInboundEvent,
} from "../../shared/api";

export interface InboundEventRecord {
  id: string;
  botId: string;
  updateId: number;
  eventType: string;
  chatId: string | null;
  topicId: string | null;
  actorTgUserId: string | null;
  payload: NormalizedInboundEvent;
  status: InboundEventStatus;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

interface InboundEventRow {
  id: string;
  bot_id: string;
  update_id: number;
  event_type: string;
  chat_id: string | null;
  topic_id: string | null;
  actor_tg_user_id: string | null;
  payload_json: string;
  status: InboundEventStatus;
  attempts: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

function mapInboundRow(row: InboundEventRow): InboundEventRecord {
  return {
    id: row.id,
    botId: row.bot_id,
    updateId: row.update_id,
    eventType: row.event_type,
    chatId: row.chat_id,
    topicId: row.topic_id,
    actorTgUserId: row.actor_tg_user_id,
    payload: JSON.parse(row.payload_json) as NormalizedInboundEvent,
    status: row.status,
    attempts: row.attempts,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Persist an inbound event BEFORE acknowledging Telegram webhook (SUP-02 / NB-D19).
 * Deduplicates atomically using UNIQUE(bot_id, update_id).
 */
export async function persistInboundEvent(
  db: D1Database,
  event: NormalizedInboundEvent,
): Promise<{ created: boolean; eventId: string }> {
  const id = `evt_${crypto.randomUUID().slice(0, 12)}`;
  const nowIso = new Date().toISOString();

  const res = await db
    .prepare(
      `INSERT OR IGNORE INTO inbound_events (
         id, bot_id, update_id, event_type, chat_id, topic_id, actor_tg_user_id,
         payload_json, status, attempts, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
    )
    .bind(
      id,
      event.botId,
      event.updateId,
      event.eventType,
      event.chat?.chatId ?? event.callback?.chatId ?? null,
      event.chat?.topicId ?? event.callback?.topicId ?? null,
      event.actor?.tgUserId ?? null,
      JSON.stringify(event),
      nowIso,
      nowIso,
    )
    .run();

  if ((res.meta.changes ?? 0) > 0) {
    return { created: true, eventId: id };
  }

  const existing = await db
    .prepare(
      `SELECT id FROM inbound_events WHERE bot_id = ? AND update_id = ? LIMIT 1`,
    )
    .bind(event.botId, event.updateId)
    .first<{ id: string }>();

  return { created: false, eventId: existing?.id ?? id };
}

export async function claimPendingInboundEvent(
  db: D1Database,
  eventId: string,
): Promise<InboundEventRecord | null> {
  const nowIso = new Date().toISOString();
  const res = await db
    .prepare(
      `UPDATE inbound_events
       SET status = 'processing',
           attempts = attempts + 1,
           updated_at = ?
       WHERE id = ? AND status = 'pending'`,
    )
    .bind(nowIso, eventId)
    .run();

  if ((res.meta.changes ?? 0) === 0) {
    return null;
  }

  const row = await db
    .prepare(`SELECT * FROM inbound_events WHERE id = ? LIMIT 1`)
    .bind(eventId)
    .first<InboundEventRow>();

  return row ? mapInboundRow(row) : null;
}

export async function markInboundEventStatus(params: {
  db: D1Database;
  eventId: string;
  status: Exclude<InboundEventStatus, "pending" | "processing">;
  lastError?: string | null;
  purgeSensitiveText?: boolean;
}): Promise<void> {
  const nowIso = new Date().toISOString();
  if (params.purgeSensitiveText) {
    const existing = await params.db
      .prepare(`SELECT payload_json FROM inbound_events WHERE id = ? LIMIT 1`)
      .bind(params.eventId)
      .first<{ payload_json: string }>();
    let redactedJson = "{}";
    if (existing) {
      try {
        const parsed = JSON.parse(existing.payload_json) as NormalizedInboundEvent;
        if (parsed.message) {
          parsed.message.text = "";
        }
        redactedJson = JSON.stringify(parsed);
      } catch {
        redactedJson = "{}";
      }
    }
    await params.db
      .prepare(
        `UPDATE inbound_events
         SET status = ?,
             last_error = ?,
             payload_json = ?,
             content_purged_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        params.status,
        params.lastError ?? null,
        redactedJson,
        nowIso,
        nowIso,
        params.eventId,
      )
      .run();
    return;
  }

  await params.db
    .prepare(
      `UPDATE inbound_events
       SET status = ?,
           last_error = ?,
           updated_at = ?
       WHERE id = ?`,
    )
    .bind(params.status, params.lastError ?? null, nowIso, params.eventId)
    .run();
}

/**
 * Recover unconsumed inbound events (pending or stuck processing > staleSeconds) for Cron recovery.
 */
export async function listRecoverableInboundEvents(params: {
  db: D1Database;
  limit: number;
  staleProcessingSeconds?: number;
  now?: Date;
}): Promise<InboundEventRecord[]> {
  const now = params.now ?? new Date();
  const staleCutoff = new Date(
    now.getTime() - (params.staleProcessingSeconds ?? 120) * 1000,
  ).toISOString();
  const nowIso = now.toISOString();

  // Reset crashed 'processing' events back to 'pending' if under max attempts (3)
  await params.db
    .prepare(
      `UPDATE inbound_events
       SET status = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'pending' END,
           last_error = COALESCE(last_error, '入站异步处理中断，由定时任务恢复'),
           updated_at = ?
       WHERE status = 'processing' AND updated_at <= ?`,
    )
    .bind(nowIso, staleCutoff)
    .run();

  const rows = await params.db
    .prepare(
      `SELECT * FROM inbound_events
       WHERE status = 'pending'
       ORDER BY created_at ASC
       LIMIT ?`,
    )
    .bind(Math.min(Math.max(params.limit, 1), 20))
    .all<InboundEventRow>();

  return rows.results.map(mapInboundRow);
}

/**
 * Bounded cleanup of completed/ignored inbound events older than retentionDays.
 */
export async function cleanupExpiredInboundEvents(params: {
  db: D1Database;
  retentionDays: number;
  limit?: number;
  now?: Date;
}): Promise<number> {
  const now = params.now ?? new Date();
  const cutoff = new Date(
    now.getTime() - params.retentionDays * 24 * 60 * 60 * 1000,
  ).toISOString();
  const res = await params.db
    .prepare(
      `DELETE FROM inbound_events
       WHERE id IN (
         SELECT id FROM inbound_events
         WHERE status IN ('done', 'ignored')
           AND created_at < ?
         LIMIT ?
       )`,
    )
    .bind(cutoff, params.limit ?? 100)
    .run();
  return res.meta.changes ?? 0;
}
