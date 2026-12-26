import type { Message, Update } from "grammy/types";
import {
  sanitizeSensitiveMessage,
  timingSafeEqualStrings,
} from "../../domain/auth/crypto";
import type {
  ApiErrorCode,
  InboundEventType,
  NormalizedInboundEvent,
  NormalizedInboundMedia,
} from "../../shared/api";
import { resolveBotCredentialsByKey } from "../db/bots";
import {
  claimPendingInboundEvent,
  markInboundEventStatus,
  persistInboundEvent,
} from "../db/inbound";
import { checkDatabaseWriteGate } from "../db/installation";
import { trackMessagesIfConfigured } from "../db/trackedMessages";
import { resolveRuntimeConfig, type WorkerBindings } from "../env";

export type InboundEventProcessor = (
  event: NormalizedInboundEvent,
  eventId: string,
) => Promise<{ status: "done" | "ignored"; purgeSensitiveText?: boolean }>;

export type WebhookHandleResult =
  | {
      httpStatus: 200;
      ok: true;
      code: string;
      eventId?: string;
      duplicate?: boolean;
      message: string;
    }
  | {
      httpStatus: 400 | 401 | 404 | 503;
      ok: false;
      code: ApiErrorCode;
      message: string;
    };

function extractMediaFromMessage(msg: Message): NormalizedInboundMedia[] {
  const items: NormalizedInboundMedia[] = [];

  if ("photo" in msg && Array.isArray(msg.photo) && msg.photo.length > 0) {
    const largest = msg.photo[msg.photo.length - 1];
    if (largest) {
      items.push({
        kind: "photo",
        fileId: largest.file_id,
        fileUniqueId: largest.file_unique_id,
        mimeType: "image/jpeg",
        filename: null,
        fileSize: largest.file_size ?? null,
      });
    }
  }

  if ("document" in msg && msg.document) {
    items.push({
      kind: "document",
      fileId: msg.document.file_id,
      fileUniqueId: msg.document.file_unique_id,
      mimeType: msg.document.mime_type ?? null,
      filename: msg.document.file_name ?? null,
      fileSize: msg.document.file_size ?? null,
    });
  }

  if ("voice" in msg && msg.voice) {
    items.push({
      kind: "voice",
      fileId: msg.voice.file_id,
      fileUniqueId: msg.voice.file_unique_id,
      mimeType: msg.voice.mime_type ?? "audio/ogg",
      filename: null,
      fileSize: msg.voice.file_size ?? null,
    });
  }

  return items;
}

export function normalizeTelegramUpdate(params: {
  botId: string;
  botKey: string;
  update: Update;
}): NormalizedInboundEvent {
  const { botId, botKey, update } = params;
  const occurredAt = new Date().toISOString();

  if (update.callback_query) {
    const q = update.callback_query;
    const msg = q.message;
    const chatId = msg ? String(msg.chat.id) : null;
    const topicId =
      msg && "message_thread_id" in msg && msg.message_thread_id
        ? String(msg.message_thread_id)
        : null;
    return {
      botId,
      botKey,
      updateId: update.update_id,
      eventType: "callback_query",
      occurredAt,
      chat: msg
        ? {
            chatId: String(msg.chat.id),
            chatType: msg.chat.type,
            title: "title" in msg.chat ? (msg.chat.title ?? null) : null,
            topicId,
          }
        : null,
      actor: {
        tgUserId: String(q.from.id),
        tgUsername: q.from.username ?? null,
        tgDisplayName: [q.from.first_name, q.from.last_name].filter(Boolean).join(" ").trim(),
        isBot: Boolean(q.from.is_bot),
      },
      message: null,
      callback: {
        callbackQueryId: q.id,
        data: q.data ?? "",
        messageId: msg ? String(msg.message_id) : null,
        chatId,
        topicId,
      },
    };
  }

  if (update.my_chat_member) {
    const m = update.my_chat_member;
    return {
      botId,
      botKey,
      updateId: update.update_id,
      eventType: "my_chat_member",
      occurredAt,
      chat: {
        chatId: String(m.chat.id),
        chatType: m.chat.type,
        title: "title" in m.chat ? (m.chat.title ?? null) : null,
        topicId: null,
      },
      actor: {
        tgUserId: String(m.from.id),
        tgUsername: m.from.username ?? null,
        tgDisplayName: [m.from.first_name, m.from.last_name].filter(Boolean).join(" ").trim(),
        isBot: Boolean(m.from.is_bot),
      },
      message: null,
      callback: null,
    };
  }

  if (update.chat_member) {
    const m = update.chat_member;
    const user = m.new_chat_member.user;
    return {
      botId,
      botKey,
      updateId: update.update_id,
      eventType: "chat_member",
      occurredAt,
      chat: {
        chatId: String(m.chat.id),
        chatType: m.chat.type,
        title: "title" in m.chat ? (m.chat.title ?? null) : null,
        topicId: null,
      },
      actor: {
        tgUserId: String(user.id),
        tgUsername: user.username ?? null,
        tgDisplayName: [user.first_name, user.last_name].filter(Boolean).join(" ").trim(),
        isBot: Boolean(user.is_bot),
      },
      message: null,
      callback: null,
    };
  }

  if (update.message) {
    const msg = update.message;
    const rawText =
      ("text" in msg && typeof msg.text === "string" ? msg.text : "") ||
      ("caption" in msg && typeof msg.caption === "string" ? msg.caption : "");
    const trimmed = rawText.trim();
    const isCommand = trimmed.startsWith("/");
    const commandToken = isCommand
      ? (trimmed.split(/\s+/)[0]?.split("@")[0]?.slice(1).toLowerCase() ?? null)
      : null;
    const commandArgs =
      isCommand && commandToken
        ? trimmed.slice(trimmed.split(/\s+/)[0]?.length ?? 0).trim()
        : "";
    const migrateToChatId =
      "migrate_to_chat_id" in msg && msg.migrate_to_chat_id
        ? String(msg.migrate_to_chat_id)
        : null;
    const migrateFromChatId =
      "migrate_from_chat_id" in msg && msg.migrate_from_chat_id
        ? String(msg.migrate_from_chat_id)
        : null;
    const mediaGroupId =
      "media_group_id" in msg && typeof msg.media_group_id === "string"
        ? msg.media_group_id
        : null;
    const topicId =
      "message_thread_id" in msg && msg.message_thread_id
        ? String(msg.message_thread_id)
        : null;
    const forumTopicCreatedName =
      "forum_topic_created" in msg &&
      msg.forum_topic_created &&
      typeof msg.forum_topic_created.name === "string"
        ? msg.forum_topic_created.name.trim()
        : null;
    const forumTopicEditedName =
      "forum_topic_edited" in msg &&
      msg.forum_topic_edited &&
      typeof msg.forum_topic_edited.name === "string"
        ? msg.forum_topic_edited.name.trim()
        : null;
    const hasForumTopicEvent =
      ("forum_topic_created" in msg && Boolean(msg.forum_topic_created)) ||
      ("forum_topic_edited" in msg && Boolean(msg.forum_topic_edited));
    const topicTitle = forumTopicCreatedName || forumTopicEditedName || null;
    const replyToMessageId =
      "reply_to_message" in msg &&
      msg.reply_to_message &&
      typeof msg.reply_to_message.message_id === "number"
        ? String(msg.reply_to_message.message_id)
        : null;

    let eventType: InboundEventType = "message";
    if (migrateToChatId || migrateFromChatId) {
      eventType = "group_migration";
    } else if (hasForumTopicEvent && !rawText && !mediaGroupId) {
      eventType = "forum_topic_event";
    } else if (mediaGroupId) {
      eventType = "media_group";
    } else if (isCommand) {
      eventType = "command";
    }

    return {
      botId,
      botKey,
      updateId: update.update_id,
      eventType,
      occurredAt,
      chat: {
        chatId: String(msg.chat.id),
        chatType: msg.chat.type,
        title: "title" in msg.chat ? (msg.chat.title ?? null) : null,
        topicId,
        topicTitle,
      },
      actor: msg.from
        ? {
            tgUserId: String(msg.from.id),
            tgUsername: msg.from.username ?? null,
            tgDisplayName: [msg.from.first_name, msg.from.last_name]
              .filter(Boolean)
              .join(" ")
              .trim(),
            isBot: Boolean(msg.from.is_bot),
          }
        : null,
      message: {
        messageId: String(msg.message_id),
        replyToMessageId,
        text: rawText,
        command: commandToken,
        commandArgs,
        mediaGroupId,
        media: extractMediaFromMessage(msg),
        migrateToChatId,
        migrateFromChatId,
      },
      callback: null,
    };
  }

  return {
    botId,
    botKey,
    updateId: update.update_id,
    eventType: "unknown",
    occurredAt,
    chat: null,
    actor: null,
    message: null,
    callback: null,
  };
}

export async function handleTelegramWebhookRequest(params: {
  botKey: string;
  request: Request;
  env: WorkerBindings;
  waitUntil?: (promise: Promise<unknown>) => void;
  processor?: InboundEventProcessor;
}): Promise<WebhookHandleResult> {
  const { botKey, request, env, waitUntil, processor } = params;

  if (!env.DB) {
    return {
      httpStatus: 503,
      ok: false,
      code: "MAINTENANCE_MODE",
      message: "数据库未绑定，Webhook 暂停接收。",
    };
  }

  const runtime = resolveRuntimeConfig(env);
  const [creds, gate] = await Promise.all([
    resolveBotCredentialsByKey(env.DB, env, botKey),
    checkDatabaseWriteGate(env.DB, runtime.expectedSchemaVersion),
  ]);

  if (!creds) {
    return {
      httpStatus: 404,
      ok: false,
      code: "BOT_NOT_CONFIGURED",
      message: "机器人未注册、凭据不可解或未配置有效 Webhook Secret。",
    };
  }

  if (creds.bot.status === "disabled") {
    return {
      httpStatus: 503,
      ok: false,
      code: "BOT_NOT_CONFIGURED",
      message: "该机器人已停用，拒绝接收 Webhook。",
    };
  }

  // Mandatory constant-time Webhook Secret check (never optional)
  const providedSecret = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (
    !providedSecret ||
    !(await timingSafeEqualStrings(providedSecret, creds.webhookSecret))
  ) {
    return {
      httpStatus: 401,
      ok: false,
      code: "UNAUTHORIZED",
      message: "Webhook Secret 校验失败。",
    };
  }

  if (!gate.compatibility.writable || !gate.installation) {
    return {
      httpStatus: 503,
      ok: false,
      code: "MAINTENANCE_MODE",
      message: "系统处于维护模式或数据库版本不兼容，Webhook 暂停写入。",
    };
  }

  let update: Update;
  try {
    update = (await request.json()) as Update;
  } catch {
    return {
      httpStatus: 400,
      ok: false,
      code: "BAD_INPUT",
      message: "无效的 Telegram Update JSON。",
    };
  }

  if (typeof update?.update_id !== "number" || !Number.isSafeInteger(update.update_id)) {
    return {
      httpStatus: 400,
      ok: false,
      code: "BAD_INPUT",
      message: "Telegram Update 缺少有效 update_id。",
    };
  }

  const normalized = normalizeTelegramUpdate({
    botId: creds.bot.id,
    botKey: creds.bot.botKey,
    update,
  });

  // Persist BEFORE returning HTTP 200 (SUP-02 / NB-D19): never rely on waitUntil for persistence
  const persisted = await persistInboundEvent(env.DB, normalized);
  if (!persisted.created) {
    return {
      httpStatus: 200,
      ok: true,
      code: "DUPLICATE_UPDATE",
      eventId: persisted.eventId,
      duplicate: true,
      message: "Duplicate update ignored",
    };
  }

  // Track received message for topic auto-delete if configured (failure is logged, never blocks)
  if (normalized.chat && normalized.message?.messageId) {
    await trackMessagesIfConfigured({
      db: env.DB,
      botId: creds.bot.id,
      chatId: normalized.chat.chatId,
      topicId: normalized.chat.topicId,
      messageIds: [normalized.message.messageId],
    });
  }

  if (processor) {
    const db = env.DB;
    const runAsync = async () => {
      const claimed = await claimPendingInboundEvent(db, persisted.eventId);
      if (!claimed) return;
      try {
        const res = await processor(claimed.payload, claimed.id);
        await markInboundEventStatus({
          db,
          eventId: claimed.id,
          status: res.status,
          purgeSensitiveText: res.purgeSensitiveText,
        });
      } catch (err) {
        await markInboundEventStatus({
          db,
          eventId: claimed.id,
          status: "failed",
          lastError: sanitizeSensitiveMessage(
            err instanceof Error ? err.message : "Inbound processing failed",
            [creds.botToken, creds.webhookSecret],
          ),
        });
      }
    };

    const task = runAsync();
    if (waitUntil) {
      waitUntil(task);
    } else {
      await task;
    }
  }

  return {
    httpStatus: 200,
    ok: true,
    code: "ACCEPTED",
    eventId: persisted.eventId,
    duplicate: false,
    message: "Inbound event persisted",
  };
}
