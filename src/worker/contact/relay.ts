import type { InstallationState } from "../../domain/system/schema";
import { escapeTelegramHtml } from "../../domain/telegram/formatting";
import type { BotSummary, NormalizedInboundEvent } from "../../shared/api";
import {
  checkAndIncrementRateLimit,
  clearPrivateContactAdminTopic,
  clearPrivateContactVisitorTopic,
  getPrivateContactByVisitor,
  recordContactRelayMessage,
  upsertPrivateContact,
  type PrivateContactRecord,
} from "../db/contacts";
import { readSystemSettings } from "../db/installation";
import {
  buildPrivateContactConversationKey,
  markConversationReplied,
  recordMessage,
  upsertConversation,
} from "../db/messages";
import { upsertChatTarget } from "../db/routes";
import type { TelegramApiClient } from "../telegram/client";

const VISITOR_WELCOME_MESSAGE =
  "您好，您正在通过 NexBot 联系管理员。您发送的文字、图片、文件和语音将由机器人转达给管理员，管理员的回复也会通过本机器人发送给您。";

function isTopicNotFoundError(description: string): boolean {
  const lower = description.toLowerCase();
  return (
    lower.includes("message thread not found") ||
    lower.includes("topic_deleted") ||
    lower.includes("topic not found") ||
    lower.includes("thread not found")
  );
}

async function relayMessagePayload(params: {
  client: TelegramApiClient;
  targetChatId: string;
  targetTopicId?: string | null;
  event: NormalizedInboundEvent;
  prefixHtml?: string;
}): Promise<
  | { ok: true; sentMessageId: string | null }
  | { ok: false; errorCode?: number; description: string }
> {
  const msg = params.event.message;
  if (!msg) {
    return { ok: false, description: "无可转发的消息内容。" };
  }

  const caption = msg.text?.trim() || undefined;
  const media = msg.media[0];

  if (media) {
    if (media.kind === "photo") {
      const res = await params.client.sendPhotoByFileId({
        chatId: params.targetChatId,
        topicId: params.targetTopicId,
        fileId: media.fileId,
        caption: params.prefixHtml
          ? `${params.prefixHtml}${caption ? `\n${escapeTelegramHtml(caption)}` : ""}`
          : caption,
        parseMode: params.prefixHtml ? "HTML" : null,
      });
      return res.ok
        ? { ok: true, sentMessageId: String(res.result.message_id) }
        : { ok: false, errorCode: res.errorCode, description: res.description };
    }

    if (media.kind === "document") {
      const res = await params.client.sendDocumentByFileId({
        chatId: params.targetChatId,
        topicId: params.targetTopicId,
        fileId: media.fileId,
        caption: params.prefixHtml
          ? `${params.prefixHtml}${caption ? `\n${escapeTelegramHtml(caption)}` : ""}`
          : caption,
        parseMode: params.prefixHtml ? "HTML" : null,
      });
      return res.ok
        ? { ok: true, sentMessageId: String(res.result.message_id) }
        : { ok: false, errorCode: res.errorCode, description: res.description };
    }

    if (media.kind === "voice") {
      const res = await params.client.sendVoiceByFileId({
        chatId: params.targetChatId,
        topicId: params.targetTopicId,
        fileId: media.fileId,
        caption: params.prefixHtml
          ? `${params.prefixHtml}${caption ? `\n${escapeTelegramHtml(caption)}` : ""}`
          : caption,
        parseMode: params.prefixHtml ? "HTML" : null,
      });
      return res.ok
        ? { ok: true, sentMessageId: String(res.result.message_id) }
        : { ok: false, errorCode: res.errorCode, description: res.description };
    }
  }

  const text = msg.text?.trim();
  if (!text) {
    return {
      ok: false,
      description: "暂不支持转发此类型消息，请发送文字、图片、文件或语音。",
    };
  }

  const res = await params.client.sendMessage({
    chatId: params.targetChatId,
    topicId: params.targetTopicId,
    text: params.prefixHtml
      ? `${params.prefixHtml}\n${escapeTelegramHtml(text)}`
      : text,
    parseMode: params.prefixHtml ? "HTML" : null,
  });

  return res.ok
    ? { ok: true, sentMessageId: String(res.result.message_id) }
    : { ok: false, errorCode: res.errorCode, description: res.description };
}

async function createVisitorTopicAndCard(params: {
  db: D1Database;
  bot: BotSummary;
  client: TelegramApiClient;
  adminPrivateChatId: string;
  visitorTgUserId: string;
  visitorUsername: string | null;
  displayName: string;
  visitorTopicId?: string | null;
}): Promise<string | null> {
  let adminTopicId: string | null = null;
  const topicTitle = `联络 · ${params.displayName} (#${params.visitorTgUserId.slice(-4)})`;
  const topicRes = await params.client.createForumTopic({
    chatId: params.adminPrivateChatId,
    name: topicTitle,
  });
  if (topicRes.ok && topicRes.result.message_thread_id) {
    adminTopicId = String(topicRes.result.message_thread_id);
    await upsertChatTarget({
      db: params.db,
      botId: params.bot.id,
      chatId: params.adminPrivateChatId,
      topicId: adminTopicId,
      chatType: "private_topic",
      title: "管理员私聊",
      topicTitle,
    });
  }

  await upsertPrivateContact({
    db: params.db,
    botId: params.bot.id,
    visitorTgUserId: params.visitorTgUserId,
    visitorUsername: params.visitorUsername,
    visitorDisplayName: params.displayName,
    adminTopicId,
    visitorTopicId: params.visitorTopicId ?? null,
  });

  const userMeta = params.visitorUsername
    ? `${escapeTelegramHtml(params.displayName)} (@${escapeTelegramHtml(params.visitorUsername)})`
    : escapeTelegramHtml(params.displayName);
  const cardHint = adminTopicId
    ? "直接在此话题回复即可通过机器人转达给访客。"
    : "请使用 Telegram「回复」功能回复下方转达消息以回信给访客。";
  const cardRes = await params.client.sendMessage({
    chatId: params.adminPrivateChatId,
    topicId: adminTopicId,
    text: `📩 <b>新访客联络</b>\n访客：${userMeta}\nID：<code>${escapeTelegramHtml(params.visitorTgUserId)}</code>\n${cardHint}`,
    parseMode: "HTML",
  });
  if (cardRes.ok && !adminTopicId) {
    await recordContactRelayMessage({
      db: params.db,
      botId: params.bot.id,
      adminMessageId: String(cardRes.result.message_id),
      visitorTgUserId: params.visitorTgUserId,
    });
  }
  return adminTopicId;
}

/**
 * Level 7: Non-admin private message -> Private Contact two-way relay (NB-D06 / NB-D17).
 */
export async function handleVisitorToAdminContact(params: {
  db: D1Database;
  bot: BotSummary;
  client: TelegramApiClient;
  installation: InstallationState;
  event: NormalizedInboundEvent;
  now?: Date;
}): Promise<{ status: "done" | "ignored"; purgeSensitiveText: boolean }> {
  const { db, bot, client, installation, event } = params;
  const actor = event.actor;
  const chat = event.chat;
  if (!actor || !chat) {
    return { status: "ignored", purgeSensitiveText: true };
  }

  const settings = await readSystemSettings(db);
  if (!settings.contactEnabled) {
    await client.sendMessage({
      chatId: chat.chatId,
      topicId: chat.topicId,
      text: "管理员当前已关闭访客私信入口。",
      parseMode: null,
    });
    return { status: "ignored", purgeSensitiveText: true };
  }

  const existing = await getPrivateContactByVisitor(db, bot.id, actor.tgUserId);
  if (existing?.isBlocked) {
    return { status: "ignored", purgeSensitiveText: true };
  }

  const now = params.now ?? new Date();
  const nowIso = now.toISOString();
  const mediaGroupId = event.message?.mediaGroupId?.trim() || null;
  let bypassRateLimit = false;

  if (mediaGroupId) {
    const mgBucketKey = `contact:mg:${bot.id}:${actor.tgUserId}:${mediaGroupId}`;
    const existingMg = await db
      .prepare(
        `SELECT count FROM rate_limit_buckets
         WHERE bucket_key = ? AND expires_at > ?
         LIMIT 1`,
      )
      .bind(mgBucketKey, nowIso)
      .first<{ count: number }>();

    if (existingMg) {
      if (existingMg.count === 1) {
        // Album already admitted as 1 logical message unit
        bypassRateLimit = true;
      } else {
        // Album already rejected by rate limit; drop remaining items silently
        return { status: "ignored", purgeSensitiveText: true };
      }
    }
  }

  if (!bypassRateLimit) {
    const [minLimit, hourLimit] = await Promise.all([
      checkAndIncrementRateLimit({
        db,
        bucketKey: `contact:min:${bot.id}:${actor.tgUserId}`,
        limit: settings.contactRateLimitPerMin,
        windowSeconds: 60,
        now,
      }),
      checkAndIncrementRateLimit({
        db,
        bucketKey: `contact:hour:${bot.id}:${actor.tgUserId}`,
        limit: settings.contactRateLimitPerHour,
        windowSeconds: 3600,
        now,
      }),
    ]);

    const allowed = minLimit.allowed && hourLimit.allowed;
    if (mediaGroupId) {
      const mgBucketKey = `contact:mg:${bot.id}:${actor.tgUserId}:${mediaGroupId}`;
      const mgExpiresAt = new Date(now.getTime() + 120 * 1000).toISOString();
      await db
        .prepare(
          `INSERT INTO rate_limit_buckets (bucket_key, window_start, count, expires_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(bucket_key) DO UPDATE SET
             window_start = excluded.window_start,
             count = excluded.count,
             expires_at = excluded.expires_at`,
        )
        .bind(mgBucketKey, nowIso, allowed ? 1 : 0, mgExpiresAt)
        .run();
    }

    if (!allowed) {
      const waitSec = !minLimit.allowed
        ? minLimit.retryAfterSeconds
        : hourLimit.retryAfterSeconds;
      await client.sendMessage({
        chatId: chat.chatId,
        topicId: chat.topicId,
        text: `发送过于频繁，请约 ${waitSec} 秒后再试。`,
        parseMode: null,
      });
      return { status: "ignored", purgeSensitiveText: true };
    }
  }

  if (!installation.adminPrivateChatId) {
    await client.sendMessage({
      chatId: chat.chatId,
      topicId: chat.topicId,
      text: "管理员暂未完成联络通道配置，请稍后再试。",
      parseMode: null,
    });
    return { status: "done", purgeSensitiveText: true };
  }

  const displayName = actor.tgDisplayName || `访客 ${actor.tgUserId.slice(-4)}`;
  let adminTopicId = existing?.adminTopicId ?? null;
  const isFirstContact = !existing || !existing.adminTopicId;

  if (isFirstContact) {
    if (!existing) {
      await client.sendMessage({
        chatId: chat.chatId,
        topicId: chat.topicId,
        text: VISITOR_WELCOME_MESSAGE,
        parseMode: null,
      });
    }
    adminTopicId = await createVisitorTopicAndCard({
      db,
      bot,
      client,
      adminPrivateChatId: installation.adminPrivateChatId,
      visitorTgUserId: actor.tgUserId,
      visitorUsername: actor.tgUsername,
      displayName,
      visitorTopicId: chat.topicId,
    });
  } else {
    await upsertPrivateContact({
      db,
      botId: bot.id,
      visitorTgUserId: actor.tgUserId,
      visitorUsername: actor.tgUsername,
      visitorDisplayName: displayName,
      adminTopicId,
      visitorTopicId: chat.topicId,
    });
  }

  if (
    event.eventType === "command" &&
    (event.message?.command === "start" || event.message?.command === "contact") &&
    !event.message.commandArgs &&
    event.message.media.length === 0
  ) {
    return { status: "done", purgeSensitiveText: true };
  }

  // Persist valid visitor message into unified conversations + messages (excludes commands)
  const isCommandOnly = event.eventType === "command";
  const convKey = buildPrivateContactConversationKey(bot.id, actor.tgUserId);
  const conversationId = await upsertConversation({
    db,
    botId: bot.id,
    channelType: "telegram_private",
    conversationKey: convKey,
    externalChatId: chat.chatId,
    externalTopicId: chat.topicId,
    peerUserId: actor.tgUserId,
    peerUsername: actor.tgUsername,
    title: displayName,
    subtitle: actor.tgUsername
      ? `Telegram · 私聊 (@${actor.tgUsername})`
      : "Telegram · 私聊",
    nowIso: now.toISOString(),
  });

  if (event.message && !isCommandOnly) {
    await recordMessage({
      db,
      conversationId,
      direction: "inbound",
      sourceChannel: "telegram",
      senderType: "visitor",
      senderId: actor.tgUserId,
      senderName: displayName,
      bodyText: event.message.text ?? "",
      mediaMeta: event.message.media.map((m) => ({
        kind: m.kind,
        filename: m.filename,
        mimeType: m.mimeType,
      })),
      telegramChatId: chat.chatId,
      telegramTopicId: chat.topicId,
      telegramMessageId: event.message.messageId,
      marksUnrepliedInbound: true,
      nowIso: now.toISOString(),
    });
  }

  let relayRes = await relayMessagePayload({
    client,
    targetChatId: installation.adminPrivateChatId,
    targetTopicId: adminTopicId,
    event,
    prefixHtml: adminTopicId
      ? undefined
      : `<b>[访客 ${escapeTelegramHtml(displayName)} #${escapeTelegramHtml(actor.tgUserId.slice(-4))}]</b>`,
  });

  // UX-01 Defect #2: If topic was deleted by admin, clear admin_topic_id, recreate topic & retry ONCE
  if (!relayRes.ok && adminTopicId && isTopicNotFoundError(relayRes.description)) {
    await clearPrivateContactAdminTopic(db, bot.id, actor.tgUserId);
    adminTopicId = await createVisitorTopicAndCard({
      db,
      bot,
      client,
      adminPrivateChatId: installation.adminPrivateChatId,
      visitorTgUserId: actor.tgUserId,
      visitorUsername: actor.tgUsername,
      displayName,
      visitorTopicId: chat.topicId,
    });
    relayRes = await relayMessagePayload({
      client,
      targetChatId: installation.adminPrivateChatId,
      targetTopicId: adminTopicId,
      event,
      prefixHtml: adminTopicId
        ? undefined
        : `<b>[访客 ${escapeTelegramHtml(displayName)} #${escapeTelegramHtml(actor.tgUserId.slice(-4))}]</b>`,
    });
  }

  if (relayRes.ok && relayRes.sentMessageId) {
    // UX-01 Defect #1: Record (bot_id, admin_message_id -> visitor_tg_user_id) for no-topic reply routing
    await recordContactRelayMessage({
      db,
      botId: bot.id,
      adminMessageId: relayRes.sentMessageId,
      visitorTgUserId: actor.tgUserId,
    });
  } else if (!relayRes.ok) {
    await client.sendMessage({
      chatId: chat.chatId,
      topicId: chat.topicId,
      text: "消息暂未能转达给管理员，请稍后重试或发送文字、图片、文件、语音。",
      parseMode: null,
    });
  }

  return { status: "done", purgeSensitiveText: true };
}

/**
 * Level 4: Admin reply inside a visitor's dedicated contact topic (or via reply-to-message in no-topic DM)
 * -> relay back to visitor (preserving visitor's own thread topicId when threaded mode is active).
 */
export async function handleAdminTopicToVisitorRelay(params: {
  db: D1Database;
  client: TelegramApiClient;
  installation: InstallationState;
  contact: PrivateContactRecord;
  event: NormalizedInboundEvent;
}): Promise<{ status: "done" | "ignored"; purgeSensitiveText: boolean }> {
  const { db, client, installation, contact, event } = params;

  if (contact.isBlocked) {
    if (installation.adminPrivateChatId) {
      await client.sendMessage({
        chatId: installation.adminPrivateChatId,
        topicId: contact.adminTopicId,
        text: "⚠️ 该访客当前处于黑名单状态，请先解除拉黑后再回复。",
        parseMode: null,
      });
    }
    return { status: "ignored", purgeSensitiveText: true };
  }

  let relayRes = await relayMessagePayload({
    client,
    targetChatId: contact.visitorTgUserId,
    targetTopicId: contact.visitorTopicId,
    event,
  });

  // If visitor deleted their thread on their client, clear visitor_topic_id and fall back once
  if (!relayRes.ok && contact.visitorTopicId && isTopicNotFoundError(relayRes.description)) {
    await clearPrivateContactVisitorTopic(db, contact.botId, contact.visitorTgUserId);
    relayRes = await relayMessagePayload({
      client,
      targetChatId: contact.visitorTgUserId,
      targetTopicId: null,
      event,
    });
  }

  if (relayRes.ok) {
    const convKey = buildPrivateContactConversationKey(
      contact.botId,
      contact.visitorTgUserId,
    );
    const convId = await upsertConversation({
      db,
      botId: contact.botId,
      channelType: "telegram_private",
      conversationKey: convKey,
      externalChatId: contact.visitorTgUserId,
      externalTopicId: contact.visitorTopicId,
      peerUserId: contact.visitorTgUserId,
      peerUsername: contact.visitorUsername,
      title: contact.visitorDisplayName || `访客 ${contact.visitorTgUserId.slice(-4)}`,
      subtitle: contact.visitorUsername
        ? `Telegram · 私聊 (@${contact.visitorUsername})`
        : "Telegram · 私聊",
    });
    const nowIso = new Date().toISOString();
    await recordMessage({
      db,
      conversationId: convId,
      direction: "outbound",
      sourceChannel: "telegram",
      senderType: "admin",
      senderId: event.actor?.tgUserId ?? null,
      senderName: event.actor?.tgDisplayName || "管理员",
      bodyText: event.message?.text ?? "",
      mediaMeta: (event.message?.media ?? []).map((m) => ({
        kind: m.kind,
        filename: m.filename,
        mimeType: m.mimeType,
      })),
      telegramChatId: contact.visitorTgUserId,
      telegramTopicId: contact.visitorTopicId,
      telegramMessageId: relayRes.sentMessageId,
      marksReplied: true,
      nowIso,
    });
    await markConversationReplied(db, convId, nowIso);
  } else if (installation.adminPrivateChatId) {
    const blockedHint =
      relayRes.errorCode === 403
        ? "访客已屏蔽机器人或不可达，消息未能送达。"
        : `消息转达失败：${relayRes.description}`;
    await client.sendMessage({
      chatId: installation.adminPrivateChatId,
      topicId: contact.adminTopicId,
      text: `⚠️ ${blockedHint}`,
      parseMode: null,
    });
  }

  return { status: "done", purgeSensitiveText: true };
}
