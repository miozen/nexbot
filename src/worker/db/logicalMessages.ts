export interface LogicalMessageRecord {
  id: string;
  serviceKey: string;
  logicalMessageKey: string;
  botId: string;
  chatId: string;
  topicId: string | null;
  primaryMessageId: string;
  chunkMessageIds: string[];
  mediaMessageId: string | null;
  renderMode: "text" | "photo" | "text_split" | "media_group" | "document" | "voice";
  isPinned: boolean;
  runtimeEpoch: number;
}

interface LogicalMessageRow {
  id: string;
  service_key: string;
  logical_message_key: string;
  bot_id: string;
  chat_id: string;
  topic_id: string | null;
  primary_message_id: string;
  chunk_message_ids_json: string;
  media_message_id: string | null;
  render_mode: LogicalMessageRecord["renderMode"];
  is_pinned: number;
  runtime_epoch: number;
}

export async function getLogicalMessage(params: {
  db: D1Database;
  serviceKey: string;
  logicalMessageKey: string;
  botId: string;
}): Promise<LogicalMessageRecord | null> {
  const row = await params.db
    .prepare(
      `SELECT * FROM logical_messages
       WHERE service_key = ? AND logical_message_key = ? AND bot_id = ?
       LIMIT 1`,
    )
    .bind(params.serviceKey, params.logicalMessageKey, params.botId)
    .first<LogicalMessageRow>();

  if (!row) return null;

  let chunkIds: string[] = [];
  try {
    const parsed = JSON.parse(row.chunk_message_ids_json) as unknown;
    if (Array.isArray(parsed)) {
      chunkIds = parsed.filter((x): x is string => typeof x === "string");
    }
  } catch {
    chunkIds = [row.primary_message_id];
  }

  return {
    id: row.id,
    serviceKey: row.service_key,
    logicalMessageKey: row.logical_message_key,
    botId: row.bot_id,
    chatId: row.chat_id,
    topicId: row.topic_id,
    primaryMessageId: row.primary_message_id,
    chunkMessageIds: chunkIds,
    mediaMessageId: row.media_message_id,
    renderMode: row.render_mode,
    isPinned: row.is_pinned === 1,
    runtimeEpoch: row.runtime_epoch,
  };
}

export async function upsertLogicalMessage(params: {
  db: D1Database;
  serviceKey: string;
  logicalMessageKey: string;
  botId: string;
  chatId: string;
  topicId?: string | null;
  primaryMessageId: string;
  chunkMessageIds: string[];
  mediaMessageId?: string | null;
  renderMode: LogicalMessageRecord["renderMode"];
  isPinned?: boolean;
  runtimeEpoch?: number;
}): Promise<void> {
  const nowIso = new Date().toISOString();
  const id = `lmsg_${crypto.randomUUID().slice(0, 12)}`;
  await params.db
    .prepare(
      `INSERT INTO logical_messages (
         id, service_key, logical_message_key, bot_id, chat_id, topic_id,
         primary_message_id, chunk_message_ids_json, media_message_id,
         render_mode, is_pinned, runtime_epoch, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(service_key, logical_message_key, bot_id) DO UPDATE SET
         chat_id = excluded.chat_id,
         topic_id = excluded.topic_id,
         primary_message_id = excluded.primary_message_id,
         chunk_message_ids_json = excluded.chunk_message_ids_json,
         media_message_id = excluded.media_message_id,
         render_mode = excluded.render_mode,
         is_pinned = excluded.is_pinned,
         runtime_epoch = excluded.runtime_epoch,
         updated_at = excluded.updated_at`,
    )
    .bind(
      id,
      params.serviceKey,
      params.logicalMessageKey,
      params.botId,
      params.chatId,
      params.topicId ?? null,
      params.primaryMessageId,
      JSON.stringify(params.chunkMessageIds),
      params.mediaMessageId ?? null,
      params.renderMode,
      params.isPinned ? 1 : 0,
      params.runtimeEpoch ?? 1,
      nowIso,
      nowIso,
    )
    .run();
}

export async function getLogicalMessageByPrimaryMessageId(params: {
  db: D1Database;
  botId: string;
  chatId: string;
  primaryMessageId: string;
}): Promise<LogicalMessageRecord | null> {
  const row = await params.db
    .prepare(
      `SELECT * FROM logical_messages
       WHERE bot_id = ? AND chat_id = ? AND primary_message_id = ?
       LIMIT 1`,
    )
    .bind(params.botId, params.chatId, params.primaryMessageId)
    .first<LogicalMessageRow>();

  if (!row) return null;

  let chunkIds: string[] = [];
  try {
    const parsed = JSON.parse(row.chunk_message_ids_json) as unknown;
    if (Array.isArray(parsed)) {
      chunkIds = parsed.filter((x): x is string => typeof x === "string");
    }
  } catch {
    chunkIds = [row.primary_message_id];
  }

  return {
    id: row.id,
    serviceKey: row.service_key,
    logicalMessageKey: row.logical_message_key,
    botId: row.bot_id,
    chatId: row.chat_id,
    topicId: row.topic_id,
    primaryMessageId: row.primary_message_id,
    chunkMessageIds: chunkIds,
    mediaMessageId: row.media_message_id,
    renderMode: row.render_mode,
    isPinned: row.is_pinned === 1,
    runtimeEpoch: row.runtime_epoch,
  };
}

export async function updateLogicalMessagePinState(params: {
  db: D1Database;
  serviceKey: string;
  logicalMessageKey: string;
  botId: string;
  isPinned: boolean;
}): Promise<void> {
  await params.db
    .prepare(
      `UPDATE logical_messages
       SET is_pinned = ?, updated_at = ?
       WHERE service_key = ? AND logical_message_key = ? AND bot_id = ?`,
    )
    .bind(
      params.isPinned ? 1 : 0,
      new Date().toISOString(),
      params.serviceKey,
      params.logicalMessageKey,
      params.botId,
    )
    .run();
}
