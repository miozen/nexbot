import { stripTelegramHtmlToPlainText } from "../../shared/telegramHtml";
import { sendCloudflareEmail, type EmailTransport } from "../email/client";
import type { WorkerBindings } from "../env";
import { readSystemSettings } from "./installation";

export type ConversationChannelType =
  | "telegram_private"
  | "telegram_topic"
  | "telegram_group"
  | "telegram_channel"
  | "system"
  | "gateway";

export type MessageDirection = "inbound" | "outbound";
export type MessageSourceChannel = "telegram" | "web" | "gateway" | "system";
export type MessageSenderType = "visitor" | "admin" | "service" | "system" | "bot";

export interface ConversationRecord {
  id: string;
  botId: string | null;
  channelType: ConversationChannelType;
  conversationKey: string;
  externalChatId: string | null;
  externalTopicId: string | null;
  peerUserId: string | null;
  peerUsername: string | null;
  title: string;
  subtitle: string;
  lastMessagePreview: string;
  lastMessageAt: string | null;
  lastInboundAt: string | null;
  lastRepliedAt: string | null;
  unrepliedRemindedAt: string | null;
  retentionDays: number | null;
  isUnreplied: boolean;
  isBlocked: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface MessageDeliverySummary {
  jobId: string;
  status: string;
  lastError: string | null;
  targets: Array<{
    targetKey: string;
    targetType: string;
    status: string;
    lastError: string | null;
  }>;
}

export interface MessageRecord {
  id: string;
  conversationId: string;
  direction: MessageDirection;
  sourceChannel: MessageSourceChannel;
  senderType: MessageSenderType;
  senderId: string | null;
  senderName: string;
  bodyText: string;
  mediaMeta: Array<{
    kind: string;
    filename?: string | null;
    mimeType?: string | null;
  }>;
  telegramChatId: string | null;
  telegramTopicId: string | null;
  telegramMessageId: string | null;
  inboundEventId: string | null;
  deliveryJobId: string | null;
  delivery: MessageDeliverySummary | null;
  isPinnedRetention: boolean;
  createdAt: string;
  updatedAt: string;
}

interface ConversationRow {
  id: string;
  bot_id: string | null;
  channel_type: ConversationChannelType;
  conversation_key: string;
  external_chat_id: string | null;
  external_topic_id: string | null;
  peer_user_id: string | null;
  peer_username: string | null;
  title: string;
  subtitle: string;
  last_message_preview: string;
  last_message_at: string | null;
  last_inbound_at: string | null;
  last_replied_at: string | null;
  unreplied_reminded_at: string | null;
  retention_days: number | null;
  is_blocked?: number | null;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  direction: MessageDirection;
  source_channel: MessageSourceChannel;
  sender_type: MessageSenderType;
  sender_id: string | null;
  sender_name: string;
  body_text: string;
  media_meta_json: string;
  telegram_chat_id: string | null;
  telegram_topic_id: string | null;
  telegram_message_id: string | null;
  inbound_event_id: string | null;
  delivery_job_id: string | null;
  is_pinned_retention: number;
  created_at: string;
  updated_at: string;
}

function mapConversationRow(row: ConversationRow): ConversationRecord {
  const isUnreplied =
    row.channel_type === "telegram_private" &&
    Boolean(row.last_inbound_at) &&
    (!row.last_replied_at || row.last_replied_at < row.last_inbound_at!);

  return {
    id: row.id,
    botId: row.bot_id,
    channelType: row.channel_type,
    conversationKey: row.conversation_key,
    externalChatId: row.external_chat_id,
    externalTopicId: row.external_topic_id,
    peerUserId: row.peer_user_id,
    peerUsername: row.peer_username,
    title: row.title,
    subtitle: row.subtitle,
    lastMessagePreview: row.last_message_preview,
    lastMessageAt: row.last_message_at,
    lastInboundAt: row.last_inbound_at,
    lastRepliedAt: row.last_replied_at,
    unrepliedRemindedAt: row.unreplied_reminded_at,
    retentionDays: row.retention_days ?? null,
    isUnreplied,
    isBlocked: row.is_blocked === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function buildPreview(text: string, mediaMeta: Array<{ kind: string }>): string {
  const clean = stripTelegramHtmlToPlainText(text).replace(/\s+/g, " ").trim();
  if (clean) return clean.slice(0, 120);
  if (mediaMeta.length > 0) {
    const kind = mediaMeta[0]?.kind ?? "media";
    const label =
      kind === "photo"
        ? "[图片]"
        : kind === "document"
          ? "[文件]"
          : kind === "voice"
            ? "[语音]"
            : "[媒体]";
    return mediaMeta.length > 1 ? `${label} ×${mediaMeta.length}` : label;
  }
  return "";
}

export function buildPrivateContactConversationKey(
  botId: string,
  visitorTgUserId: string,
): string {
  return `contact:${botId}:${visitorTgUserId}`;
}

export function buildTelegramChatConversationKey(
  botId: string,
  chatId: string,
  topicId?: string | null,
): string {
  return `tg:${botId}:${chatId}:${topicId?.trim() || ""}`;
}

export async function upsertConversation(params: {
  db: D1Database;
  botId: string | null;
  channelType: ConversationChannelType;
  conversationKey: string;
  externalChatId?: string | null;
  externalTopicId?: string | null;
  peerUserId?: string | null;
  peerUsername?: string | null;
  title: string;
  subtitle?: string;
  nowIso?: string;
}): Promise<string> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const newId = `conv_${crypto.randomUUID().slice(0, 12)}`;

  await params.db
    .prepare(
      `INSERT INTO conversations (
         id, bot_id, channel_type, conversation_key, external_chat_id, external_topic_id,
         peer_user_id, peer_username, title, subtitle, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(conversation_key) DO UPDATE SET
         bot_id = COALESCE(excluded.bot_id, conversations.bot_id),
         external_chat_id = COALESCE(excluded.external_chat_id, conversations.external_chat_id),
         external_topic_id = COALESCE(excluded.external_topic_id, conversations.external_topic_id),
         peer_user_id = COALESCE(excluded.peer_user_id, conversations.peer_user_id),
         peer_username = COALESCE(excluded.peer_username, conversations.peer_username),
         title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE conversations.title END,
         subtitle = CASE WHEN excluded.subtitle <> '' THEN excluded.subtitle ELSE conversations.subtitle END,
         updated_at = excluded.updated_at`,
    )
    .bind(
      newId,
      params.botId,
      params.channelType,
      params.conversationKey,
      params.externalChatId ?? null,
      params.externalTopicId ?? null,
      params.peerUserId ?? null,
      params.peerUsername ?? null,
      params.title,
      params.subtitle ?? "",
      nowIso,
      nowIso,
    )
    .run();

  const row = await params.db
    .prepare(`SELECT id FROM conversations WHERE conversation_key = ? LIMIT 1`)
    .bind(params.conversationKey)
    .first<{ id: string }>();

  return row?.id ?? newId;
}

export async function recordMessage(params: {
  db: D1Database;
  conversationId: string;
  direction: MessageDirection;
  sourceChannel: MessageSourceChannel;
  senderType: MessageSenderType;
  senderId?: string | null;
  senderName: string;
  bodyText: string;
  mediaMeta?: Array<{
    kind: string;
    filename?: string | null;
    mimeType?: string | null;
  }>;
  telegramChatId?: string | null;
  telegramTopicId?: string | null;
  telegramMessageId?: string | null;
  inboundEventId?: string | null;
  deliveryJobId?: string | null;
  marksUnrepliedInbound?: boolean;
  marksReplied?: boolean;
  nowIso?: string;
}): Promise<string> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const msgId = `msg_${crypto.randomUUID().slice(0, 12)}`;
  const mediaMeta = params.mediaMeta ?? [];
  const preview = buildPreview(params.bodyText, mediaMeta);

  const stmts: D1PreparedStatement[] = [
    params.db
      .prepare(
        `INSERT INTO messages (
           id, conversation_id, direction, source_channel, sender_type,
           sender_id, sender_name, body_text, media_meta_json,
           telegram_chat_id, telegram_topic_id, telegram_message_id,
           inbound_event_id, delivery_job_id, is_pinned_retention,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .bind(
        msgId,
        params.conversationId,
        params.direction,
        params.sourceChannel,
        params.senderType,
        params.senderId ?? null,
        params.senderName,
        params.bodyText,
        JSON.stringify(mediaMeta),
        params.telegramChatId ?? null,
        params.telegramTopicId ?? null,
        params.telegramMessageId ?? null,
        params.inboundEventId ?? null,
        params.deliveryJobId ?? null,
        nowIso,
        nowIso,
      ),
    params.db
      .prepare(
        `UPDATE conversations
         SET last_message_preview = ?,
             last_message_at = ?,
             last_inbound_at = CASE WHEN ? = 1 THEN ? ELSE last_inbound_at END,
             last_replied_at = CASE WHEN ? = 1 THEN ? ELSE last_replied_at END,
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        preview,
        nowIso,
        params.marksUnrepliedInbound ? 1 : 0,
        nowIso,
        params.marksReplied ? 1 : 0,
        nowIso,
        nowIso,
        params.conversationId,
      ),
  ];

  await params.db.batch(stmts);
  return msgId;
}

export async function linkMessageDeliveryJob(
  db: D1Database,
  messageId: string,
  deliveryJobId: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE messages
       SET delivery_job_id = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(deliveryJobId, new Date().toISOString(), messageId)
    .run();
}

export async function markConversationReplied(
  db: D1Database,
  conversationId: string,
  repliedAtIso?: string,
): Promise<void> {
  const ts = repliedAtIso ?? new Date().toISOString();
  await db
    .prepare(
      `UPDATE conversations
       SET last_replied_at = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(ts, ts, conversationId)
    .run();
}

export async function getConversationById(
  db: D1Database,
  conversationId: string,
): Promise<ConversationRecord | null> {
  const row = await db
    .prepare(
      `SELECT c.*,
              COALESCE(pc.is_blocked, 0) AS is_blocked
       FROM conversations c
       LEFT JOIN private_contacts pc
         ON c.channel_type = 'telegram_private'
        AND pc.bot_id = c.bot_id
        AND pc.visitor_tg_user_id = c.peer_user_id
       WHERE c.id = ?
       LIMIT 1`,
    )
    .bind(conversationId)
    .first<ConversationRow>();

  return row ? mapConversationRow(row) : null;
}

export async function listConversations(params: {
  db: D1Database;
  query?: string;
  filter?: "all" | "unreplied" | "private" | "group" | "gateway";
  limit?: number;
}): Promise<ConversationRecord[]> {
  const limit = Math.min(Math.max(params.limit ?? 100, 1), 200);
  const q = params.query?.trim() ?? "";
  const filter = params.filter ?? "all";

  const whereParts: string[] = [];
  const binds: unknown[] = [];

  if (filter === "unreplied") {
    whereParts.push(
      `c.channel_type = 'telegram_private' AND c.last_inbound_at IS NOT NULL AND (c.last_replied_at IS NULL OR c.last_replied_at < c.last_inbound_at)`,
    );
  } else if (filter === "private") {
    whereParts.push(`c.channel_type = 'telegram_private'`);
  } else if (filter === "group") {
    whereParts.push(
      `c.channel_type IN ('telegram_topic', 'telegram_group', 'telegram_channel')`,
    );
  } else if (filter === "gateway") {
    whereParts.push(`c.channel_type IN ('gateway', 'system')`);
  }

  if (q) {
    const like = `%${q}%`;
    whereParts.push(
      `(c.title LIKE ? OR c.peer_username LIKE ? OR c.peer_user_id LIKE ? OR c.last_message_preview LIKE ? OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.body_text LIKE ?))`,
    );
    binds.push(like, like, like, like, like);
  }

  const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : "";
  binds.push(limit);

  const rows = await params.db
    .prepare(
      `SELECT c.*,
              COALESCE(pc.is_blocked, 0) AS is_blocked
       FROM conversations c
       LEFT JOIN private_contacts pc
         ON c.channel_type = 'telegram_private'
        AND pc.bot_id = c.bot_id
        AND pc.visitor_tg_user_id = c.peer_user_id
       ${whereClause}
       ORDER BY COALESCE(c.last_message_at, c.updated_at) DESC
       LIMIT ?`,
    )
    .bind(...binds)
    .all<ConversationRow>();

  return rows.results.map(mapConversationRow);
}

export async function listMessagesForConversation(params: {
  db: D1Database;
  conversationId: string;
  query?: string;
  limit?: number;
}): Promise<MessageRecord[]> {
  const limit = Math.min(Math.max(params.limit ?? 100, 1), 200);
  const q = params.query?.trim() ?? "";

  const rows = q
    ? await params.db
        .prepare(
          `SELECT * FROM messages
           WHERE conversation_id = ? AND body_text LIKE ?
           ORDER BY created_at DESC
           LIMIT ?`,
        )
        .bind(params.conversationId, `%${q}%`, limit)
        .all<MessageRow>()
    : await params.db
        .prepare(
          `SELECT * FROM messages
           WHERE conversation_id = ?
           ORDER BY created_at DESC
           LIMIT ?`,
        )
        .bind(params.conversationId, limit)
        .all<MessageRow>();

  const ordered = [...rows.results].reverse();
  const jobIds = Array.from(
    new Set(
      ordered
        .map((r) => r.delivery_job_id)
        .filter((id): id is string => Boolean(id)),
    ),
  );

  const deliveryMap = new Map<string, MessageDeliverySummary>();
  if (jobIds.length > 0) {
    const placeholders = jobIds.map(() => "?").join(",");
    const [jobRows, targetRows] = await Promise.all([
      params.db
        .prepare(
          `SELECT id, status, last_error FROM delivery_jobs WHERE id IN (${placeholders})`,
        )
        .bind(...jobIds)
        .all<{ id: string; status: string; last_error: string | null }>(),
      params.db
        .prepare(
          `SELECT job_id, target_key, target_type, status, last_error
           FROM delivery_targets WHERE job_id IN (${placeholders})
           ORDER BY target_key ASC`,
        )
        .bind(...jobIds)
        .all<{
          job_id: string;
          target_key: string;
          target_type: string;
          status: string;
          last_error: string | null;
        }>(),
    ]);

    const targetsByJob = new Map<
      string,
      MessageDeliverySummary["targets"]
    >();
    for (const t of targetRows.results) {
      const list = targetsByJob.get(t.job_id) ?? [];
      list.push({
        targetKey: t.target_key,
        targetType: t.target_type,
        status: t.status,
        lastError: t.last_error,
      });
      targetsByJob.set(t.job_id, list);
    }

    for (const j of jobRows.results) {
      deliveryMap.set(j.id, {
        jobId: j.id,
        status: j.status,
        lastError: j.last_error,
        targets: targetsByJob.get(j.id) ?? [],
      });
    }
  }

  return ordered.map((row) => {
    let mediaMeta: MessageRecord["mediaMeta"] = [];
    try {
      const parsed = JSON.parse(row.media_meta_json) as unknown;
      if (Array.isArray(parsed)) {
        mediaMeta = parsed as MessageRecord["mediaMeta"];
      }
    } catch {
      mediaMeta = [];
    }

    return {
      id: row.id,
      conversationId: row.conversation_id,
      direction: row.direction,
      sourceChannel: row.source_channel,
      senderType: row.sender_type,
      senderId: row.sender_id,
      senderName: row.sender_name,
      bodyText: row.body_text,
      mediaMeta,
      telegramChatId: row.telegram_chat_id,
      telegramTopicId: row.telegram_topic_id,
      telegramMessageId: row.telegram_message_id,
      inboundEventId: row.inbound_event_id,
      deliveryJobId: row.delivery_job_id,
      delivery: row.delivery_job_id
        ? (deliveryMap.get(row.delivery_job_id) ?? null)
        : null,
      isPinnedRetention: row.is_pinned_retention === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  });
}

export async function setConversationRetentionDays(
  db: D1Database,
  conversationId: string,
  retentionDays: number | null,
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE conversations
       SET retention_days = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(retentionDays, new Date().toISOString(), conversationId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export async function setMessagePinnedRetention(
  db: D1Database,
  messageId: string,
  pinned: boolean,
): Promise<boolean> {
  const res = await db
    .prepare(
      `UPDATE messages
       SET is_pinned_retention = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(pinned ? 1 : 0, new Date().toISOString(), messageId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

/**
 * Bounded retention cleanup honoring per-conversation `retention_days`.
 * - Conversations with `retention_days IS NULL` are kept permanently (default).
 * - Conversations with a positive `retention_days` clean messages older than that threshold.
 * - Always protects manually pinned messages (`is_pinned_retention = 1`) and messages
 *   referenced by unfinished delivery jobs (`pending`, `leased`, `retry`, `unknown`).
 */
export async function cleanupExpiredMessages(params: {
  db: D1Database;
  retentionDays?: number;
  limit?: number;
  now?: Date;
}): Promise<number> {
  const nowIso = (params.now ?? new Date()).toISOString();

  const res = await params.db
    .prepare(
      `DELETE FROM messages
       WHERE id IN (
         SELECT m.id
         FROM messages m
         INNER JOIN conversations c ON c.id = m.conversation_id
         LEFT JOIN delivery_jobs dj ON dj.id = m.delivery_job_id
         WHERE c.retention_days IS NOT NULL
           AND m.is_pinned_retention = 0
           AND m.created_at < strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-' || c.retention_days || ' days')
           AND (dj.id IS NULL OR dj.status NOT IN ('pending', 'leased', 'retry', 'unknown'))
         LIMIT ?
       )`,
    )
    .bind(nowIso, params.limit ?? 100)
    .run();

  return res.meta.changes ?? 0;
}

export interface UnrepliedReminderResult {
  checked: number;
  remindedConversations: number;
  emailSent: boolean;
  skippedReason?: string;
}

/**
 * Cron task: check private contact conversations that have been waiting for a reply
 * longer than `unreplied_remind_minutes` (default 15) and send ONE merged Email reminder.
 *
 * Guarantees:
 * - Disabled by default (`unreplied_remind_enabled = 0`)
 * - Reminds once per unreplied round (`unreplied_reminded_at >= last_inbound_at` skipped)
 * - Excludes blocked visitors & non-private-contact / system / command events
 * - Any email failure is logged and NEVER throws or affects message flow
 */
export async function checkAndSendUnrepliedReminders(params: {
  db: D1Database;
  env: WorkerBindings;
  emailTransport?: EmailTransport;
  now?: Date;
}): Promise<UnrepliedReminderResult> {
  try {
    const settings = await readSystemSettings(params.db);
    if (!settings.unrepliedRemindEnabled) {
      return {
        checked: 0,
        remindedConversations: 0,
        emailSent: false,
        skippedReason: "reminder_disabled",
      };
    }
    if (!settings.emailEnabled || !settings.emailFrom.trim() || !settings.emailTo.trim()) {
      return {
        checked: 0,
        remindedConversations: 0,
        emailSent: false,
        skippedReason: "email_not_configured",
      };
    }

    const now = params.now ?? new Date();
    const nowIso = now.toISOString();
    const waitMs = Math.max(1, settings.unrepliedRemindMinutes) * 60 * 1000;
    const cutoffIso = new Date(now.getTime() - waitMs).toISOString();

    const dueRows = await params.db
      .prepare(
        `SELECT c.id, c.title, c.peer_username, c.peer_user_id,
                c.last_inbound_at, c.last_message_preview
         FROM conversations c
         LEFT JOIN private_contacts pc
           ON pc.bot_id = c.bot_id AND pc.visitor_tg_user_id = c.peer_user_id
         WHERE c.channel_type = 'telegram_private'
           AND COALESCE(pc.is_blocked, 0) = 0
           AND c.last_inbound_at IS NOT NULL
           AND c.last_inbound_at <= ?
           AND (c.last_replied_at IS NULL OR c.last_replied_at < c.last_inbound_at)
           AND (c.unreplied_reminded_at IS NULL OR c.unreplied_reminded_at < c.last_inbound_at)
         ORDER BY c.last_inbound_at ASC
         LIMIT 20`,
      )
      .bind(cutoffIso)
      .all<{
        id: string;
        title: string;
        peer_username: string | null;
        peer_user_id: string | null;
        last_inbound_at: string;
        last_message_preview: string;
      }>();

    if (dueRows.results.length === 0) {
      return {
        checked: 0,
        remindedConversations: 0,
        emailSent: false,
        skippedReason: "no_due_conversations",
      };
    }

    const lines = dueRows.results.map((item, idx) => {
      const sender = item.peer_username
        ? `${item.title} (@${item.peer_username})`
        : item.title || `访客 ${item.peer_user_id ?? ""}`;
      const preview = (item.last_message_preview || "(无文本摘要)").slice(0, 120);
      return `${idx + 1}. 发送人：${sender}\n   时间：${item.last_inbound_at}\n   摘要：${preview}`;
    });

    const subject =
      dueRows.results.length === 1
        ? `NexBot 私信未回复提醒：${dueRows.results[0]!.title || "访客私信"}`
        : `NexBot 私信未回复提醒（共 ${dueRows.results.length} 个会话待回复）`;

    const text = [
      `您好，以下 Telegram 私信已超过 ${settings.unrepliedRemindMinutes} 分钟尚未成功回复：`,
      "",
      ...lines,
      "",
      "您可以直接在 Telegram 或登录 NexBot Web 消息中心回复。",
    ].join("\n");

    const sendRes = await sendCloudflareEmail({
      env: params.env,
      transport: params.emailTransport,
      payload: {
        from: settings.emailFrom,
        to: settings.emailTo,
        subject,
        text,
      },
    });

    if (!sendRes.ok) {
      if (sendRes.outcome !== "unconfigured") {
        console.error("[reminder] Failed to send unreplied email reminder:", sendRes.description);
      }
      return {
        checked: dueRows.results.length,
        remindedConversations: 0,
        emailSent: false,
        skippedReason: sendRes.outcome,
      };
    }

    const updateStmts = dueRows.results.map((row) =>
      params.db
        .prepare(
          `UPDATE conversations
           SET unreplied_reminded_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .bind(nowIso, nowIso, row.id),
    );
    await params.db.batch(updateStmts);

    return {
      checked: dueRows.results.length,
      remindedConversations: dueRows.results.length,
      emailSent: true,
    };
  } catch (err) {
    console.error("[reminder] Unreplied reminder check threw:", err);
    return {
      checked: 0,
      remindedConversations: 0,
      emailSent: false,
      skippedReason: "error",
    };
  }
}
