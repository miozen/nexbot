import {
  normalizeNexBridgeTagIndices,
  parseNexBridgeSelectedTags,
  toggleNexBridgeTagIndex,
} from "./tags";

export interface NexBridgeKeyboardTokens {
  tags: Record<string, string>;
  pub: string;
  prv: string;
}

export interface NexBridgeSessionRecord {
  sessionId: string;
  botId: string;
  chatId: string;
  topicId: string | null;
  actorTgUserId: string;
  sourceMessageId: string;
  controlMessageId: string | null;
  keyboardTokens: NexBridgeKeyboardTokens | null;
  content: string;
  selectedTags: number[];
  mediaSettleToken: string | null;
  mediaCount: number;
  fileIds: string[];
  expiresAt: string;
  updatedAt: string;
}

export interface NexBridgeSyncJobRecord {
  id: string;
  sessionId: string;
  deliveryJobId: string;
  visibility: "PUBLIC" | "PRIVATE";
  selectedTags: number[];
  resultChatId: string;
  resultTopicId: string | null;
  resultMessageId: string;
}

interface SessionRow {
  session_id: string;
  bot_id: string;
  chat_id: string;
  topic_id: string | null;
  actor_tg_user_id: string;
  source_message_id: string;
  control_message_id: string | null;
  keyboard_tokens_json: string | null;
  content: string;
  selected_tags_json: string;
  media_settle_token: string | null;
  expires_at: string;
  updated_at: string;
}

export async function upsertNexBridgeSessionMessage(params: {
  db: D1Database;
  sessionId: string;
  botId: string;
  chatId: string;
  topicId: string | null;
  actorTgUserId: string;
  messageId: string;
  text: string;
  photoFileId: string | null;
  mediaSettleToken: string | null;
}): Promise<NexBridgeSessionRecord> {
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + 24 * 3600 * 1000).toISOString();

  const stmts: D1PreparedStatement[] = [
    params.db
      .prepare(
        `INSERT INTO nb_sync_sessions (
           session_id, bot_id, chat_id, topic_id, actor_tg_user_id,
           source_message_id, content, selected_tags_json, media_settle_token,
           expires_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           content = CASE WHEN excluded.content <> '' THEN excluded.content ELSE nb_sync_sessions.content END,
           media_settle_token = COALESCE(excluded.media_settle_token, nb_sync_sessions.media_settle_token),
           updated_at = excluded.updated_at`,
      )
      .bind(
        params.sessionId,
        params.botId,
        params.chatId,
        params.topicId,
        params.actorTgUserId,
        params.messageId,
        params.text,
        params.mediaSettleToken,
        expiresAt,
        nowIso,
        nowIso,
      ),
  ];

  if (params.photoFileId) {
    const numMsgId = Number.parseInt(params.messageId, 10) || Date.now();
    stmts.push(
      params.db
        .prepare(
          `INSERT OR IGNORE INTO nb_sync_media (session_id, message_id, file_id, sort_order)
           VALUES (?, ?, ?, ?)`,
        )
        .bind(params.sessionId, numMsgId, params.photoFileId, numMsgId),
    );
  }

  await params.db.batch(stmts);
  const loaded = await getNexBridgeSession(params.db, params.sessionId);
  if (!loaded) {
    throw new Error("保存 NexBridge 暂存会话后读取失败。");
  }
  return loaded;
}

export async function getNexBridgeSession(
  db: D1Database,
  sessionId: string,
): Promise<NexBridgeSessionRecord | null> {
  const [row, mediaRows] = await Promise.all([
    db
      .prepare(`SELECT * FROM nb_sync_sessions WHERE session_id = ? LIMIT 1`)
      .bind(sessionId)
      .first<SessionRow>(),
    db
      .prepare(
        `SELECT file_id FROM nb_sync_media WHERE session_id = ? ORDER BY sort_order ASC, message_id ASC`,
      )
      .bind(sessionId)
      .all<{ file_id: string }>(),
  ]);

  if (!row) return null;
  const fileIds = mediaRows.results.map((r) => r.file_id);
  let keyboardTokens: NexBridgeKeyboardTokens | null = null;
  if (row.keyboard_tokens_json) {
    try {
      const parsed = JSON.parse(row.keyboard_tokens_json) as NexBridgeKeyboardTokens;
      if (parsed && parsed.tags && typeof parsed.pub === "string" && typeof parsed.prv === "string") {
        keyboardTokens = parsed;
      }
    } catch {
      keyboardTokens = null;
    }
  }
  return {
    sessionId: row.session_id,
    botId: row.bot_id,
    chatId: row.chat_id,
    topicId: row.topic_id,
    actorTgUserId: row.actor_tg_user_id,
    sourceMessageId: row.source_message_id,
    controlMessageId: row.control_message_id,
    keyboardTokens,
    content: row.content,
    selectedTags: parseNexBridgeSelectedTags(row.selected_tags_json),
    mediaSettleToken: row.media_settle_token,
    mediaCount: fileIds.length,
    fileIds,
    expiresAt: row.expires_at,
    updatedAt: row.updated_at,
  };
}

export const CONTROL_MSG_CLAIMING = "__claiming__";

/**
 * Atomically claim the right to send the initial control message for a session.
 * Prevents concurrent media_group webhooks from sending duplicate tag keyboards.
 */
export async function claimNexBridgeControlMessage(
  db: D1Database,
  sessionId: string,
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE nb_sync_sessions
       SET control_message_id = ?, updated_at = ?
       WHERE session_id = ? AND control_message_id IS NULL`,
    )
    .bind(CONTROL_MSG_CLAIMING, new Date().toISOString(), sessionId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export async function releaseNexBridgeControlMessageClaim(
  db: D1Database,
  sessionId: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE nb_sync_sessions
       SET control_message_id = NULL, updated_at = ?
       WHERE session_id = ? AND control_message_id = ?`,
    )
    .bind(new Date().toISOString(), sessionId, CONTROL_MSG_CLAIMING)
    .run();
}

export async function setNexBridgeControlMessageId(
  db: D1Database,
  sessionId: string,
  controlMessageId: string,
  keyboardTokens?: NexBridgeKeyboardTokens | null,
): Promise<void> {
  if (keyboardTokens) {
    await db
      .prepare(
        `UPDATE nb_sync_sessions
         SET control_message_id = ?, keyboard_tokens_json = ?, updated_at = ?
         WHERE session_id = ?`,
      )
      .bind(
        controlMessageId,
        JSON.stringify(keyboardTokens),
        new Date().toISOString(),
        sessionId,
      )
      .run();
    return;
  }
  await db
    .prepare(
      `UPDATE nb_sync_sessions SET control_message_id = ?, updated_at = ? WHERE session_id = ?`,
    )
    .bind(controlMessageId, new Date().toISOString(), sessionId)
    .run();
}

export async function toggleNexBridgeSessionTag(params: {
  db: D1Database;
  sessionId: string;
  tagIndex: number;
}): Promise<{
  ok: boolean;
  added: boolean;
  session: NexBridgeSessionRecord | null;
}> {
  const session = await getNexBridgeSession(params.db, params.sessionId);
  if (!session) {
    return { ok: false, added: false, session: null };
  }

  const nextTags = toggleNexBridgeTagIndex(session.selectedTags, params.tagIndex);
  await params.db
    .prepare(
      `UPDATE nb_sync_sessions SET selected_tags_json = ?, updated_at = ? WHERE session_id = ?`,
    )
    .bind(JSON.stringify(nextTags), new Date().toISOString(), params.sessionId)
    .run();

  return {
    ok: true,
    added: nextTags.includes(params.tagIndex),
    session: { ...session, selectedTags: nextTags },
  };
}

export async function recordNexBridgeSyncJob(params: {
  db: D1Database;
  sessionId: string;
  deliveryJobId: string;
  visibility: "PUBLIC" | "PRIVATE";
  selectedTags: number[];
  resultChatId: string;
  resultTopicId: string | null;
  resultMessageId: string;
}): Promise<{ created: boolean; record: NexBridgeSyncJobRecord }> {
  const id = `nbj_${crypto.randomUUID().slice(0, 12)}`;
  const nowIso = new Date().toISOString();
  const tagsJson = JSON.stringify(normalizeNexBridgeTagIndices(params.selectedTags));

  const res = await params.db
    .prepare(
      `INSERT OR IGNORE INTO nb_sync_jobs (
         id, session_id, delivery_job_id, visibility, selected_tags_json,
         result_chat_id, result_topic_id, result_message_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      params.sessionId,
      params.deliveryJobId,
      params.visibility,
      tagsJson,
      params.resultChatId,
      params.resultTopicId,
      params.resultMessageId,
      nowIso,
    )
    .run();

  const row = await params.db
    .prepare(
      `SELECT * FROM nb_sync_jobs WHERE session_id = ? AND visibility = ? LIMIT 1`,
    )
    .bind(params.sessionId, params.visibility)
    .first<{
      id: string;
      session_id: string;
      delivery_job_id: string;
      visibility: "PUBLIC" | "PRIVATE";
      selected_tags_json: string;
      result_chat_id: string;
      result_topic_id: string | null;
      result_message_id: string;
    }>();

  if (!row) {
    throw new Error("读取 NexBridge 同步任务记录失败。");
  }

  return {
    created: (res.meta.changes ?? 0) > 0,
    record: {
      id: row.id,
      sessionId: row.session_id,
      deliveryJobId: row.delivery_job_id,
      visibility: row.visibility,
      selectedTags: parseNexBridgeSelectedTags(row.selected_tags_json),
      resultChatId: row.result_chat_id,
      resultTopicId: row.result_topic_id,
      resultMessageId: row.result_message_id,
    },
  };
}

export async function getNexBridgeSyncJobByDeliveryId(
  db: D1Database,
  deliveryJobId: string,
): Promise<NexBridgeSyncJobRecord | null> {
  const row = await db
    .prepare(`SELECT * FROM nb_sync_jobs WHERE delivery_job_id = ? LIMIT 1`)
    .bind(deliveryJobId)
    .first<{
      id: string;
      session_id: string;
      delivery_job_id: string;
      visibility: "PUBLIC" | "PRIVATE";
      selected_tags_json: string;
      result_chat_id: string;
      result_topic_id: string | null;
      result_message_id: string;
    }>();
  if (!row) return null;
  return {
    id: row.id,
    sessionId: row.session_id,
    deliveryJobId: row.delivery_job_id,
    visibility: row.visibility,
    selectedTags: parseNexBridgeSelectedTags(row.selected_tags_json),
    resultChatId: row.result_chat_id,
    resultTopicId: row.result_topic_id,
    resultMessageId: row.result_message_id,
  };
}

export async function cleanupExpiredNexBridgeSessions(params: {
  db: D1Database;
  graceDays?: number;
  now?: Date;
}): Promise<number> {
  const now = params.now ?? new Date();
  const cutoff = new Date(
    now.getTime() - (params.graceDays ?? 7) * 24 * 3600 * 1000,
  ).toISOString();
  const res = await params.db
    .prepare(
      `DELETE FROM nb_sync_sessions
       WHERE expires_at < ?
         AND session_id NOT IN (SELECT session_id FROM nb_sync_jobs)`,
    )
    .bind(cutoff)
    .run();
  return res.meta.changes ?? 0;
}
