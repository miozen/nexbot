import { resolveBotCredentialsById } from "./bots";
import type { WorkerBindings } from "../env";
import { TelegramApiClient, type TelegramTransport } from "../telegram/client";

export const ALLOWED_AUTO_DELETE_HOURS = [6, 24, 47] as const;
const TELEGRAM_DELETE_MAX_AGE_MS = 48 * 3600 * 1000;
const TELEGRAM_DELETE_BATCH_SIZE = 100;
const DEFAULT_MAX_DELETE_BATCHES_PER_CYCLE = 8;

export function isValidAutoDeleteHours(value: unknown): value is number | null {
  if (value === null) return true;
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    (ALLOWED_AUTO_DELETE_HOURS as readonly number[]).includes(value)
  );
}

/**
 * Record sent or received message IDs for auto-deletion if and only if
 * the target (bot_id, chat_id, topic_key) has `auto_delete_hours` configured.
 *
 * Failures are logged and swallowed so tracking NEVER triggers message resend or blocks flow.
 */
export async function trackMessagesIfConfigured(params: {
  db: D1Database;
  botId: string;
  chatId: string;
  topicId?: string | null;
  messageIds: Array<string | number>;
  sentAt?: Date;
}): Promise<void> {
  try {
    const cleanIds = Array.from(
      new Set(
        params.messageIds
          .map((id) => (typeof id === "number" ? id : Number.parseInt(String(id), 10)))
          .filter((id) => Number.isSafeInteger(id) && id > 0),
      ),
    );
    if (cleanIds.length === 0) return;

    const topicKey = params.topicId?.trim() || "";
    const target = await params.db
      .prepare(
        `SELECT auto_delete_hours
         FROM chat_targets
         WHERE bot_id = ? AND chat_id = ? AND topic_key = ?
         LIMIT 1`,
      )
      .bind(params.botId, params.chatId, topicKey)
      .first<{ auto_delete_hours: number | null }>();

    const hours = target?.auto_delete_hours ?? null;
    if (!hours || hours <= 0) return;

    const sentAt = params.sentAt ?? new Date();
    const sentAtIso = sentAt.toISOString();
    const deleteAfterIso = new Date(
      sentAt.getTime() + hours * 3600 * 1000,
    ).toISOString();

    const stmts = cleanIds.map((messageId) =>
      params.db
        .prepare(
          `INSERT OR IGNORE INTO tracked_messages (
             id, bot_id, chat_id, topic_key, message_id, sent_at, delete_after
           ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          `tmsg_${crypto.randomUUID().slice(0, 12)}`,
          params.botId,
          params.chatId,
          topicKey,
          messageId,
          sentAtIso,
          deleteAfterIso,
        ),
    );

    await params.db.batch(stmts);
  } catch (err) {
    console.error("[tracked_messages] Failed to record message for auto-delete:", err);
  }
}

export async function clearTrackedMessagesForTopic(params: {
  db: D1Database;
  botId: string;
  chatId: string;
  topicId?: string | null;
}): Promise<number> {
  const topicKey = params.topicId?.trim() || "";
  const res = await params.db
    .prepare(
      `DELETE FROM tracked_messages
       WHERE bot_id = ? AND chat_id = ? AND topic_key = ?`,
    )
    .bind(params.botId, params.chatId, topicKey)
    .run();
  return res.meta.changes ?? 0;
}

interface TrackedMessageRow {
  id: string;
  bot_id: string;
  chat_id: string;
  topic_key: string;
  message_id: number;
  sent_at: string;
  delete_after: string;
}

interface LogicalMessagePinRow {
  id: string;
  primary_message_id: string;
  chunk_message_ids_json: string;
  media_message_id: string | null;
  is_pinned: number;
}

function extractLogicalMessageIds(row: LogicalMessagePinRow): Set<number> {
  const ids = new Set<number>();
  const add = (raw: string | null | undefined) => {
    if (!raw) return;
    const n = Number.parseInt(raw, 10);
    if (Number.isSafeInteger(n) && n > 0) ids.add(n);
  };
  add(row.primary_message_id);
  add(row.media_message_id);
  try {
    const parsed = JSON.parse(row.chunk_message_ids_json) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        add(typeof item === "string" ? item : String(item));
      }
    }
  } catch {
    // ignore malformed json
  }
  return ids;
}

export interface TrackedDeletionSummary {
  expiredRemoved: number;
  deletedCount: number;
  batchesCalled: number;
  failedBatches: number;
  logicalMappingsRemoved: number;
}

/**
 * Cron maintenance step:
 * 1. Remove tracked records older than 48h (Telegram Bot API hard limit).
 * 2. Group due tracked messages by (bot_id, chat_id), skipping gateway-pinned logical messages.
 * 3. Call `deleteMessages` in chunks of <= 100 (bounded by `maxBatches` per cycle).
 * 4. On success, remove tracked records AND corresponding `logical_messages` mappings.
 *    On failure, keep tracked records for retry on the next cycle (until >48h).
 */
export async function processDueTrackedMessageDeletions(params: {
  db: D1Database;
  env: WorkerBindings;
  transport?: TelegramTransport;
  maxBatches?: number;
  now?: Date;
}): Promise<TrackedDeletionSummary> {
  const now = params.now ?? new Date();
  const nowIso = now.toISOString();
  const cutoff48hIso = new Date(
    now.getTime() - TELEGRAM_DELETE_MAX_AGE_MS,
  ).toISOString();

  const summary: TrackedDeletionSummary = {
    expiredRemoved: 0,
    deletedCount: 0,
    batchesCalled: 0,
    failedBatches: 0,
    logicalMappingsRemoved: 0,
  };

  // 1. Remove any tracked messages older than 48 hours
  const expiredRes = await params.db
    .prepare(`DELETE FROM tracked_messages WHERE sent_at <= ?`)
    .bind(cutoff48hIso)
    .run();
  summary.expiredRemoved = expiredRes.meta.changes ?? 0;

  // 2. Load due messages (within 48h window)
  const maxBatches = Math.max(
    1,
    params.maxBatches ?? DEFAULT_MAX_DELETE_BATCHES_PER_CYCLE,
  );
  const dueRows = await params.db
    .prepare(
      `SELECT id, bot_id, chat_id, topic_key, message_id, sent_at, delete_after
       FROM tracked_messages
       WHERE delete_after <= ?
         AND sent_at > ?
       ORDER BY delete_after ASC
       LIMIT ?`,
    )
    .bind(nowIso, cutoff48hIso, maxBatches * TELEGRAM_DELETE_BATCH_SIZE)
    .all<TrackedMessageRow>();

  if (dueRows.results.length === 0) {
    return summary;
  }

  // Group by (bot_id, chat_id)
  const groups = new Map<string, TrackedMessageRow[]>();
  for (const row of dueRows.results) {
    const key = `${row.bot_id}\0${row.chat_id}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }

  for (const [, rows] of groups) {
    if (summary.batchesCalled >= maxBatches) break;
    const first = rows[0];
    if (!first) continue;

    const botId = first.bot_id;
    const chatId = first.chat_id;

    // Load logical_messages for this (bot_id, chat_id) to check gateway pins & clean up after delete
    const logicalRows = await params.db
      .prepare(
        `SELECT id, primary_message_id, chunk_message_ids_json, media_message_id, is_pinned
         FROM logical_messages
         WHERE bot_id = ? AND chat_id = ?`,
      )
      .bind(botId, chatId)
      .all<LogicalMessagePinRow>();

    const pinnedMsgIds = new Set<number>();
    const logicalEntries = logicalRows.results.map((lr) => {
      const ids = extractLogicalMessageIds(lr);
      if (lr.is_pinned === 1) {
        for (const id of ids) pinnedMsgIds.add(id);
      }
      return { id: lr.id, ids };
    });

    const pinnedRows: TrackedMessageRow[] = [];
    const deletableRows: TrackedMessageRow[] = [];
    for (const r of rows) {
      if (pinnedMsgIds.has(r.message_id)) {
        pinnedRows.push(r);
      } else {
        deletableRows.push(r);
      }
    }

    // Remove pinned messages from tracked_messages so they are not re-scanned on every Cron cycle
    if (pinnedRows.length > 0) {
      await params.db.batch(
        pinnedRows.map((r) =>
          params.db
            .prepare(`DELETE FROM tracked_messages WHERE id = ?`)
            .bind(r.id),
        ),
      );
    }

    if (deletableRows.length === 0) continue;

    const creds = await resolveBotCredentialsById(params.db, params.env, botId);
    if (!creds || creds.bot.status === "disabled") {
      continue;
    }

    const client = new TelegramApiClient({
      botToken: creds.botToken,
      baseUrl: params.env.TELEGRAM_API_BASE_URL,
      transport: params.transport,
    });

    for (
      let offset = 0;
      offset < deletableRows.length && summary.batchesCalled < maxBatches;
      offset += TELEGRAM_DELETE_BATCH_SIZE
    ) {
      const chunk = deletableRows.slice(
        offset,
        offset + TELEGRAM_DELETE_BATCH_SIZE,
      );
      const messageIds = chunk.map((r) => r.message_id);
      summary.batchesCalled += 1;

      const delRes = await client.deleteMessages({ chatId, messageIds });
      if (!delRes.ok) {
        summary.failedBatches += 1;
        console.error(
          `[tracked_messages] deleteMessages failed for bot=${botId} chat=${chatId}: ${delRes.description}`,
        );
        continue;
      }

      const deletedSet = new Set(messageIds);
      const stmts: D1PreparedStatement[] = chunk.map((r) =>
        params.db
          .prepare(`DELETE FROM tracked_messages WHERE id = ?`)
          .bind(r.id),
      );

      const logicalIdsToRemove: string[] = [];
      for (const entry of logicalEntries) {
        for (const mid of entry.ids) {
          if (deletedSet.has(mid)) {
            logicalIdsToRemove.push(entry.id);
            break;
          }
        }
      }

      for (const lid of logicalIdsToRemove) {
        stmts.push(
          params.db
            .prepare(`DELETE FROM logical_messages WHERE id = ?`)
            .bind(lid),
        );
      }

      await params.db.batch(stmts);
      summary.deletedCount += chunk.length;
      summary.logicalMappingsRemoved += logicalIdsToRemove.length;
    }
  }

  return summary;
}
