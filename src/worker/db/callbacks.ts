import { generateRandomHex } from "../../domain/auth/crypto";
import type { BotStatus } from "../../shared/api";

export interface CallbackTokenRecord {
  token: string;
  serviceKey: string;
  botId: string;
  action: string;
  payload: Record<string, unknown>;
  boundChatId: string | null;
  boundTopicId: string | null;
  boundMessageId: string | null;
  boundActorTgUserId: string | null;
  singleUse: boolean;
  runtimeEpoch: number;
  expiresAt: string;
  consumedAt: string | null;
  createdAt: string;
}

interface CallbackTokenRow {
  token: string;
  service_key: string;
  bot_id: string;
  action: string;
  payload_json: string;
  bound_chat_id: string | null;
  bound_topic_id: string | null;
  bound_message_id: string | null;
  bound_actor_tg_user_id: string | null;
  single_use: number;
  runtime_epoch: number;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
}

const DEFAULT_CALLBACK_TTL_SECONDS = 30 * 24 * 3600; // 30 days

function mapCallbackRow(row: CallbackTokenRow): CallbackTokenRecord {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.payload_json) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = {};
  }
  return {
    token: row.token,
    serviceKey: row.service_key,
    botId: row.bot_id,
    action: row.action,
    payload,
    boundChatId: row.bound_chat_id,
    boundTopicId: row.bound_topic_id,
    boundMessageId: row.bound_message_id,
    boundActorTgUserId: row.bound_actor_tg_user_id,
    singleUse: row.single_use === 1,
    runtimeEpoch: row.runtime_epoch,
    expiresAt: row.expires_at,
    consumedAt: row.consumed_at,
    createdAt: row.created_at,
  };
}

/**
 * Issue a compact (<=64B) high-entropy opaque callback token stored in D1.
 */
export async function issueCallbackToken(params: {
  db: D1Database;
  serviceKey: string;
  botId: string;
  action: string;
  payload: Record<string, unknown>;
  boundChatId?: string | null;
  boundTopicId?: string | null;
  boundMessageId?: string | null;
  boundActorTgUserId?: string | null;
  singleUse?: boolean;
  runtimeEpoch: number;
  expiresInSeconds?: number;
  now?: Date;
}): Promise<string> {
  const now = params.now ?? new Date();
  const ttl = Math.max(
    60,
    Math.min(params.expiresInSeconds ?? DEFAULT_CALLBACK_TTL_SECONDS, 90 * 24 * 3600),
  );
  const expiresAt = new Date(now.getTime() + ttl * 1000).toISOString();
  // "cb_" (3) + 32 hex chars (16 bytes entropy) = 35 bytes (well within Telegram 64B limit)
  const token = `cb_${generateRandomHex(16)}`;

  await params.db
    .prepare(
      `INSERT INTO callback_tokens (
         token, service_key, bot_id, action, payload_json,
         bound_chat_id, bound_topic_id, bound_message_id, bound_actor_tg_user_id,
         single_use, runtime_epoch, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      token,
      params.serviceKey,
      params.botId,
      params.action,
      JSON.stringify(params.payload),
      params.boundChatId ?? null,
      params.boundTopicId ?? null,
      params.boundMessageId ?? null,
      params.boundActorTgUserId ?? null,
      params.singleUse ? 1 : 0,
      params.runtimeEpoch,
      expiresAt,
      now.toISOString(),
    )
    .run();

  return token;
}

export interface BatchCallbackTokenItem {
  serviceKey: string;
  botId: string;
  action: string;
  payload: Record<string, unknown>;
  boundChatId?: string | null;
  boundTopicId?: string | null;
  boundMessageId?: string | null;
  boundActorTgUserId?: string | null;
  singleUse?: boolean;
  runtimeEpoch: number;
  expiresInSeconds?: number;
}

/**
 * Issue multiple opaque callback tokens in a single D1 batch roundtrip.
 */
export async function issueCallbackTokensBatch(
  db: D1Database,
  items: BatchCallbackTokenItem[],
  now: Date = new Date(),
): Promise<string[]> {
  if (items.length === 0) return [];
  const nowIso = now.toISOString();
  const tokens: string[] = [];
  const stmts: D1PreparedStatement[] = [];

  for (const item of items) {
    const ttl = Math.max(
      60,
      Math.min(item.expiresInSeconds ?? DEFAULT_CALLBACK_TTL_SECONDS, 90 * 24 * 3600),
    );
    const expiresAt = new Date(now.getTime() + ttl * 1000).toISOString();
    const token = `cb_${generateRandomHex(16)}`;
    tokens.push(token);
    stmts.push(
      db
        .prepare(
          `INSERT INTO callback_tokens (
             token, service_key, bot_id, action, payload_json,
             bound_chat_id, bound_topic_id, bound_message_id, bound_actor_tg_user_id,
             single_use, runtime_epoch, expires_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          token,
          item.serviceKey,
          item.botId,
          item.action,
          JSON.stringify(item.payload),
          item.boundChatId ?? null,
          item.boundTopicId ?? null,
          item.boundMessageId ?? null,
          item.boundActorTgUserId ?? null,
          item.singleUse ? 1 : 0,
          item.runtimeEpoch,
          expiresAt,
          nowIso,
        ),
    );
  }

  await db.batch(stmts);
  return tokens;
}

/**
 * Bind previously issued callback tokens to the actual sent Telegram message_id
 * so callbacks cannot be replayed from a forged or unrelated message.
 */
export async function bindCallbackTokensToMessage(params: {
  db: D1Database;
  tokens: string[];
  chatId: string;
  topicId?: string | null;
  messageId: string;
}): Promise<void> {
  if (params.tokens.length === 0) return;
  const stmts = params.tokens.map((token) =>
    params.db
      .prepare(
        `UPDATE callback_tokens
         SET bound_chat_id = ?, bound_topic_id = ?, bound_message_id = ?
         WHERE token = ?`,
      )
      .bind(params.chatId, params.topicId ?? null, params.messageId, token),
  );
  await params.db.batch(stmts);
}

export type CallbackValidationResult =
  | { ok: true; record: CallbackTokenRecord; isStandbyCompat: boolean }
  | { ok: false; code: string; userMessage: string };

/**
 * Strictly verify callback token ownership, bot compatibility (NB-D18),
 * runtime_epoch, expiry, message/chat/topic/actor binding, and single-use consumption.
 */
export async function validateCallbackToken(params: {
  db: D1Database;
  token: string;
  botId: string;
  botStatus: BotStatus;
  currentRuntimeEpoch: number;
  chatId: string | null;
  topicId: string | null;
  messageId: string | null;
  actorTgUserId: string | null;
  now?: Date;
}): Promise<CallbackValidationResult> {
  const cleanToken = params.token.trim();
  if (!cleanToken) {
    return { ok: false, code: "EMPTY_TOKEN", userMessage: "该按钮已失效，请重新操作。" };
  }

  const row = await params.db
    .prepare(`SELECT * FROM callback_tokens WHERE token = ? LIMIT 1`)
    .bind(cleanToken)
    .first<CallbackTokenRow>();

  if (!row) {
    return { ok: false, code: "TOKEN_NOT_FOUND", userMessage: "该按钮已过期或无效。" };
  }

  const record = mapCallbackRow(row);

  if (record.botId !== params.botId) {
    return {
      ok: false,
      code: "BOT_MISMATCH",
      userMessage: "该消息由其他机器人发出，请使用最新消息操作。",
    };
  }

  if (params.botStatus === "disabled" || params.botStatus === "error") {
    return {
      ok: false,
      code: "BOT_DISABLED",
      userMessage: "该消息由旧机器人发出，请使用最新消息操作。",
    };
  }

  if (record.runtimeEpoch !== params.currentRuntimeEpoch) {
    return {
      ok: false,
      code: "EPOCH_MISMATCH",
      userMessage: "系统配置已更新，该按钮已失效，请使用最新消息。",
    };
  }

  const nowIso = (params.now ?? new Date()).toISOString();
  if (record.expiresAt <= nowIso) {
    return {
      ok: false,
      code: "TOKEN_EXPIRED",
      userMessage: "该按钮已过期，请重新触发。",
    };
  }

  if (record.singleUse && record.consumedAt !== null) {
    return {
      ok: false,
      code: "TOKEN_CONSUMED",
      userMessage: "该操作已完成，无需重复点击。",
    };
  }

  if (record.boundChatId && params.chatId !== record.boundChatId) {
    return {
      ok: false,
      code: "CHAT_MISMATCH",
      userMessage: "按钮来源会话校验失败。",
    };
  }

  if (record.boundTopicId && params.topicId !== record.boundTopicId) {
    return {
      ok: false,
      code: "TOPIC_MISMATCH",
      userMessage: "按钮来源话题校验失败。",
    };
  }

  if (record.boundMessageId && params.messageId !== record.boundMessageId) {
    return {
      ok: false,
      code: "MESSAGE_MISMATCH",
      userMessage: "按钮来源消息校验失败。",
    };
  }

  if (
    record.boundActorTgUserId &&
    params.actorTgUserId !== record.boundActorTgUserId
  ) {
    return {
      ok: false,
      code: "ACTOR_MISMATCH",
      userMessage: "您无权操作此按钮。",
    };
  }

  return {
    ok: true,
    record,
    isStandbyCompat: params.botStatus === "standby",
  };
}

/**
 * Atomically mark a callback token as consumed (returns false if already consumed by concurrent click).
 */
export async function consumeCallbackToken(
  db: D1Database,
  token: string,
  now: Date = new Date(),
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE callback_tokens
       SET consumed_at = ?
       WHERE token = ? AND consumed_at IS NULL`,
    )
    .bind(now.toISOString(), token)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

/**
 * Release a previously consumed single-use token when downstream delivery fails or times out,
 * allowing the user to click again without permanently losing the button.
 */
export async function releaseCallbackToken(
  db: D1Database,
  token: string,
): Promise<void> {
  await db
    .prepare(`UPDATE callback_tokens SET consumed_at = NULL WHERE token = ?`)
    .bind(token)
    .run();
}

export async function cleanupExpiredCallbackTokens(params: {
  db: D1Database;
  graceDays?: number;
  limit?: number;
  now?: Date;
}): Promise<number> {
  const now = params.now ?? new Date();
  const cutoff = new Date(
    now.getTime() - (params.graceDays ?? 7) * 24 * 3600 * 1000,
  ).toISOString();
  const res = await params.db
    .prepare(
      `DELETE FROM callback_tokens
       WHERE token IN (
         SELECT token FROM callback_tokens
         WHERE expires_at < ?
         LIMIT ?
       )`,
    )
    .bind(cutoff, params.limit ?? 100)
    .run();
  return res.meta.changes ?? 0;
}
