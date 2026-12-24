import type { InstallationState } from "../../domain/system/schema";
import { escapeTelegramHtml } from "../../domain/telegram/formatting";
import type { BotSummary, NormalizedInboundEvent } from "../../shared/api";
import {
  checkAndIncrementRateLimit,
  getPrivateContactByVisitor,
  upsertPrivateContact,
  type PrivateContactRecord,
} from "../db/contacts";
import { readSystemSettings } from "../db/installation";
import { upsertChatTarget } from "../db/routes";
import type { TelegramApiClient } from "../telegram/client";

const VISITOR_WELCOME_MESSAGE =
  "您好，您正在通过 NexBot 联系管理员。您发送的文字、图片、文件和语音将由机器人转达给管理员，管理员的回复也会通过本机器人发送给您。";

async function relayMessagePayload(params: {
  client: TelegramApiClient;
  targetChatId: string;
  targetTopicId?: string | null;
  event: NormalizedInboundEvent;
  prefixHtml?: string;
}): Promise<{ ok: true } | { ok: false; errorCode?: number; description: string }> {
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
        ? { ok: true }
        : { ok: false, errorCode: res.errorCode, description: res.description };
    }

    if (media.kind === "document") {
      const res = await params.client.sendDocumentByFileId({
        chatId: params.targetChatId,
        topicId: params.targetTopicId,
        fileId: media.fileId,
        caption,
      });
      return res.ok
        ? { ok: true }
        : { ok: false, errorCode: res.errorCode, description: res.description };
    }

    if (media.kind === "voice") {
      const res = await params.client.sendVoiceByFileId({
        chatId: params.targetChatId,
        topicId: params.targetTopicId,
        fileId: media.fileId,
        caption,
      });
      return res.ok
        ? { ok: true }
        : { ok: false, errorCode: res.errorCode, description: res.description };
    }
  }

  const text = msg.text?.trim();
  if (!text) {
    return { ok: false, description: "暂不支持转发此类型消息，请发送文字、图片、文件或语音。" };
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
    ? { ok: true }
    : { ok: false, errorCode: res.errorCode, description: res.description };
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
      text: "管理员当前已关闭私人联络入口。",
      parseMode: null,
    });
    return { status: "ignored", purgeSensitiveText: true };
  }

  const existing = await getPrivateContactByVisitor(db, bot.id, actor.tgUserId);
  if (existing?.isBlocked) {
    // Blocked visitors are silently ignored without leaking any internal state
    return { status: "ignored", purgeSensitiveText: true };
  }

  const now = params.now ?? new Date();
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

  if (!minLimit.allowed || !hourLimit.allowed) {
    const waitSec = !minLimit.allowed
      ? minLimit.retryAfterSeconds
      : hourLimit.retryAfterSeconds;
    await client.sendMessage({
      chatId: chat.chatId,
      text: `发送过于频繁，请约 ${waitSec} 秒后再试。`,
      parseMode: null,
    });
    return { status: "ignored", purgeSensitiveText: true };
  }

  if (!installation.adminPrivateChatId) {
    await client.sendMessage({
      chatId: chat.chatId,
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
        text: VISITOR_WELCOME_MESSAGE,
        parseMode: null,
      });
    }

    // Create dedicated forum topic in admin private chat when supported
    const topicTitle = `联络 · ${displayName} (#${actor.tgUserId.slice(-4)})`;
    const topicRes = await client.createForumTopic({
      chatId: installation.adminPrivateChatId,
      name: topicTitle,
    });
    if (topicRes.ok && topicRes.result.message_thread_id) {
      adminTopicId = String(topicRes.result.message_thread_id);
      await upsertChatTarget({
        db,
        botId: bot.id,
        chatId: installation.adminPrivateChatId,
        topicId: adminTopicId,
        chatType: "private_topic",
        title: "管理员私聊",
        topicTitle,
      });
    }

    await upsertPrivateContact({
      db,
      botId: bot.id,
      visitorTgUserId: actor.tgUserId,
      visitorUsername: actor.tgUsername,
      visitorDisplayName: displayName,
      adminTopicId,
    });

    const userMeta = actor.tgUsername
      ? `${escapeTelegramHtml(displayName)} (@${escapeTelegramHtml(actor.tgUsername)})`
      : escapeTelegramHtml(displayName);
    await client.sendMessage({
      chatId: installation.adminPrivateChatId,
      topicId: adminTopicId,
      text: `📩 <b>新访客联络</b>\n访客：${userMeta}\nID：<code>${escapeTelegramHtml(actor.tgUserId)}</code>\n直接在此话题回复即可通过机器人转达给访客。`,
      parseMode: "HTML",
    });
  } else {
    await upsertPrivateContact({
      db,
      botId: bot.id,
      visitorTgUserId: actor.tgUserId,
      visitorUsername: actor.tgUsername,
      visitorDisplayName: displayName,
      adminTopicId,
    });
  }

  // If visitor only sent /start or /contact on first greeting without extra body, welcome is enough
  if (
    event.eventType === "command" &&
    (event.message?.command === "start" || event.message?.command === "contact") &&
    !event.message.commandArgs &&
    event.message.media.length === 0
  ) {
    return { status: "done", purgeSensitiveText: true };
  }

  const relayRes = await relayMessagePayload({
    client,
    targetChatId: installation.adminPrivateChatId,
    targetTopicId: adminTopicId,
    event,
    prefixHtml: adminTopicId
      ? undefined
      : `<b>[访客 ${escapeTelegramHtml(displayName)} #${escapeTelegramHtml(actor.tgUserId.slice(-4))}]</b>`,
  });

  if (!relayRes.ok) {
    await client.sendMessage({
      chatId: chat.chatId,
      text: "消息暂未能转达给管理员，请稍后重试或发送文字、图片、文件、语音。",
      parseMode: null,
    });
  }

  return { status: "done", purgeSensitiveText: true };
}

/**
 * Level 4: Admin reply inside a visitor's dedicated contact topic -> relay back to visitor.
 */
export async function handleAdminTopicToVisitorRelay(params: {
  db: D1Database;
  client: TelegramApiClient;
  installation: InstallationState;
  contact: PrivateContactRecord;
  event: NormalizedInboundEvent;
}): Promise<{ status: "done" | "ignored"; purgeSensitiveText: boolean }> {
  const { client, installation, contact, event } = params;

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

  const relayRes = await relayMessagePayload({
    client,
    targetChatId: contact.visitorTgUserId,
    event,
  });

  if (!relayRes.ok && installation.adminPrivateChatId) {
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
