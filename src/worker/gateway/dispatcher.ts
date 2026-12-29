import type { InlineKeyboardButton, InlineKeyboardMarkup } from "grammy/types";
import { signHmacSha256Hex } from "../../domain/auth/crypto";
import type { BotSummary, NormalizedInboundEvent } from "../../shared/api";
import { bindCallbackTokensToMessage } from "../db/callbacks";
import { createInboundMediaRef } from "../db/contacts";
import {
  getLogicalMessage,
  getLogicalMessageByPrimaryMessageId,
  updateLogicalMessagePinState,
  upsertLogicalMessage,
} from "../db/logicalMessages";
import { readSystemSettings } from "../db/installation";
import { loadMediaAssetWithBytes } from "../db/media";
import type { RouteRecord } from "../db/routes";
import {
  resolveServiceCallbackSecret,
  type ServiceRecord,
} from "../db/services";
import { sendCloudflareEmail, type EmailTransport } from "../email/client";
import type { WorkerBindings } from "../env";
import { resolveBuiltinTargetExecutor } from "../modules/registry";
import type { TargetExecutor } from "../outbox/engine";
import { dispatchRichTelegramMessage } from "../telegram/media";

export type ServiceFetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface SyncServiceResponse {
  ok: boolean;
  callbackAnswer?: {
    text?: string;
    showAlert?: boolean;
  };
  reply?: {
    mode?: "reply_or_edit" | "reply" | "edit";
    text?: string;
    parseMode?: "HTML" | "MarkdownV2" | null;
  };
  consumeToken?: boolean;
}

export interface StandardizedInboundPushPayload {
  protocolVersion: "1.0";
  eventId: string;
  eventType: NormalizedInboundEvent["eventType"];
  occurredAt: string;
  bot: {
    botId: string;
    botUsername: string | null;
  };
  route: {
    routeKey: string | null;
    chatType: string | null;
    chatId: string | null;
    topicId: string | null;
  };
  actor: {
    tgUserId: string;
    tgUsername: string | null;
    tgDisplayName: string;
    isAdmin: boolean;
  } | null;
  message: {
    messageId: string;
    logicalMessageKey: string | null;
    text: string;
    command: string | null;
    commandArgs: string;
    media: Array<{
      mediaRefId: string;
      kind: "photo" | "document" | "voice";
      mimeType: string | null;
      filename: string | null;
      fileSize: number | null;
    }>;
  } | null;
  callback: {
    callbackQueryId: string;
    token: string;
    action: string;
    payload: Record<string, unknown>;
  } | null;
}

const SYNC_CALLBACK_TIMEOUT_MS = 3000;

/**
 * Push a standardized, HMAC-SHA256 signed inbound event to a registered service
 * via Service Binding (preferred) or HTTP Webhook (API-CONTRACT §1.1 & §4).
 */
export async function dispatchInboundEventToService(params: {
  db: D1Database;
  env: WorkerBindings;
  service: ServiceRecord;
  bot: BotSummary;
  route: RouteRecord | null;
  event: NormalizedInboundEvent;
  eventId: string;
  isAdmin: boolean;
  callbackMeta?: {
    token: string;
    action: string;
    payload: Record<string, unknown>;
  } | null;
  serviceFetch?: ServiceFetchFn;
  timeoutMs?: number;
}): Promise<
  | { ok: true; timedOut: false; response: SyncServiceResponse | null }
  | { ok: false; timedOut: boolean; error: string }
> {
  const { db, env, service, bot, route, event, eventId } = params;

  // Register inbound media refs scoped to this service so it can download via `/api/gw/v1/media/inbound/:mediaRefId`
  const mediaRefs: Array<{
    mediaRefId: string;
    kind: "photo" | "document" | "voice";
    mimeType: string | null;
    filename: string | null;
    fileSize: number | null;
  }> = [];

  if (event.message && event.message.media.length > 0) {
    for (const item of event.message.media) {
      const mediaRefId = await createInboundMediaRef({
        db,
        eventId,
        botId: bot.id,
        serviceKey: service.serviceKey,
        fileId: item.fileId,
        fileUniqueId: item.fileUniqueId,
        kind: item.kind,
        mimeType: item.mimeType,
        filename: item.filename,
        fileSize: item.fileSize,
      });
      mediaRefs.push({
        mediaRefId,
        kind: item.kind,
        mimeType: item.mimeType,
        filename: item.filename,
        fileSize: item.fileSize,
      });
    }
  }

  let logicalMessageKey: string | null = null;
  const sourceChatId = event.chat?.chatId ?? event.callback?.chatId ?? null;
  const sourceMsgId = event.message?.messageId ?? event.callback?.messageId ?? null;
  if (sourceChatId && sourceMsgId) {
    const lmsg = await getLogicalMessageByPrimaryMessageId({
      db,
      botId: bot.id,
      chatId: sourceChatId,
      primaryMessageId: sourceMsgId,
    });
    logicalMessageKey = lmsg?.logicalMessageKey ?? null;
  }

  const pushPayload: StandardizedInboundPushPayload = {
    protocolVersion: "1.0",
    eventId,
    eventType: event.eventType,
    occurredAt: event.occurredAt,
    bot: {
      botId: bot.id,
      botUsername: bot.tgUsername,
    },
    route: {
      routeKey: route?.routeKey ?? null,
      chatType: event.chat?.chatType ?? null,
      chatId: sourceChatId,
      topicId: event.chat?.topicId ?? event.callback?.topicId ?? null,
    },
    actor: event.actor
      ? {
          tgUserId: event.actor.tgUserId,
          tgUsername: event.actor.tgUsername,
          tgDisplayName: event.actor.tgDisplayName,
          isAdmin: params.isAdmin,
        }
      : null,
    message: event.message
      ? {
          messageId: event.message.messageId,
          logicalMessageKey,
          text: event.message.text,
          command: event.message.command,
          commandArgs: event.message.commandArgs,
          media: mediaRefs,
        }
      : null,
    callback:
      event.callback && params.callbackMeta
        ? {
            callbackQueryId: event.callback.callbackQueryId,
            token: params.callbackMeta.token,
            action: params.callbackMeta.action,
            payload: params.callbackMeta.payload,
          }
        : null,
  };

  const bodyStr = JSON.stringify(pushPayload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const callbackSecret = await resolveServiceCallbackSecret(env, service);
  const signature = callbackSecret
    ? `sha256=${await signHmacSha256Hex(callbackSecret, `${timestamp}.${bodyStr}`)}`
    : "";

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-NexBot-Event-Id": eventId,
    "X-NexBot-Service": service.serviceKey,
    "X-NexBot-Timestamp": timestamp,
  };
  if (signature) {
    headers["X-NexBot-Signature"] = signature;
  }

  let targetUrl: string;
  let fetcher: ServiceFetchFn;

  if (service.kind === "service_binding" && service.bindingName) {
    const binding = (env as Record<string, unknown>)[service.bindingName] as
      | Fetcher
      | undefined;
    if (binding && typeof binding.fetch === "function") {
      targetUrl = "https://service.internal/api/v1/nexbot/inbound";
      fetcher = (input, init) => binding.fetch(input, init);
    } else if (params.serviceFetch) {
      targetUrl = `https://${service.bindingName}.internal/api/v1/nexbot/inbound`;
      fetcher = params.serviceFetch;
    } else {
      return {
        ok: false,
        timedOut: false,
        error: `Service Binding ${service.bindingName} 未绑定。`,
      };
    }
  } else if (service.endpointUrl) {
    const normalizedEndpoint = service.endpointUrl.trim().replace(/\/+$/, "");
    targetUrl = normalizedEndpoint.endsWith("/inbound")
      ? normalizedEndpoint
      : `${normalizedEndpoint}/inbound`;
    fetcher = params.serviceFetch ?? ((input, init) => fetch(input, init));
  } else {
    return {
      ok: false,
      timedOut: false,
      error: `服务 ${service.serviceKey} 未配置入站接收端点。`,
    };
  }

  const timeoutMs = params.timeoutMs ?? SYNC_CALLBACK_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort("service_timeout"), timeoutMs);

  try {
    const resp = await fetcher(targetUrl, {
      method: "POST",
      headers,
      body: bodyStr,
      signal: controller.signal,
    });

    if (!resp.ok) {
      return {
        ok: false,
        timedOut: false,
        error: `业务服务返回 HTTP ${resp.status}`,
      };
    }

    let parsed: SyncServiceResponse | null = null;
    try {
      parsed = (await resp.json()) as SyncServiceResponse;
    } catch {
      parsed = null;
    }

    return { ok: true, timedOut: false, response: parsed };
  } catch (err) {
    const aborted =
      controller.signal.aborted ||
      (err instanceof Error &&
        (err.name === "AbortError" || err.message.includes("timeout")));
    return {
      ok: false,
      timedOut: aborted,
      error: aborted
        ? "业务服务同步响应超时"
        : err instanceof Error
          ? err.message
          : "业务服务请求失败",
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface DispatchTargetPayload {
  targetKey: string;
  routeKey: string;
  chatId: string;
  topicId: string | null;
  text: string;
  parseMode: "HTML" | "MarkdownV2" | null;
  disableWebPagePreview?: boolean;
  photoMediaKeys?: string[];
  documentMediaKey?: string | null;
  voiceMediaKey?: string | null;
  replyMarkup?: InlineKeyboardMarkup;
  issuedTokens?: string[];
  replyToLogicalMessageKey?: string | null;
  pin?: boolean;
  unpinOnUpdate?: boolean;
  disableNotification?: boolean;
}

export interface EmailTargetPayload {
  targetKey: string;
  subject: string;
  text: string;
  to?: string | null;
}

export interface DispatchJobPayload {
  mode: "create" | "upsert" | "edit_only" | "pin";
  runtimeEpoch: number;
  targets: Record<string, DispatchTargetPayload>;
  emailTargets?: Record<string, EmailTargetPayload>;
  pinAction?: {
    logicalMessageKey: string;
    pinned: boolean;
    disableNotification: boolean;
  };
  conversationMeta?: {
    conversationId: string;
    markRepliedOnTargetKey?: string;
    syncAdminChatId?: string | null;
    syncAdminTopicId?: string | null;
    syncAdminPrefix?: string | null;
  };
}

export function buildInlineKeyboardMarkup(
  rows: Array<Array<{ text: string; callbackData: string }>>,
): InlineKeyboardMarkup | undefined {
  if (!rows || rows.length === 0) return undefined;
  const inline_keyboard: InlineKeyboardButton[][] = rows
    .filter((row) => row.length > 0)
    .map((row) =>
      row.map((btn) => ({
        text: btn.text,
        callback_data: btn.callbackData,
      })),
    );
  return inline_keyboard.length > 0 ? { inline_keyboard } : undefined;
}

/**
 * Default Outbox TargetExecutor for `/api/gw/v1/messages/dispatch` and `/api/gw/v1/messages/pin`.
 */
export function createGatewayTargetExecutor(params: {
  db: D1Database;
  env: WorkerBindings;
  serviceFetch?: ServiceFetchFn;
  emailTransport?: EmailTransport;
}): TargetExecutor {
  const { db, env, serviceFetch, emailTransport } = params;

  return async ({ job, target, client, payload, emailTransport: callEmailTransport }) => {
    const builtinExec = resolveBuiltinTargetExecutor({
      serviceKey: job.service_key,
      db,
      env,
      serviceFetch,
    });
    if (builtinExec) {
      return builtinExec({ job, target, client, payload, emailTransport: callEmailTransport ?? emailTransport });
    }

    const typed = payload as unknown as DispatchJobPayload;

    // Independent Email channel target (does not require a Telegram bot)
    if (target.target_type === "email") {
      const emailSpec = typed.emailTargets?.[target.target_key];
      if (!emailSpec) {
        return { status: "failed", detail: `缺少 Email 目标配置：${target.target_key}` };
      }
      const settings = await readSystemSettings(db);
      if (!settings.emailEnabled) {
        return { status: "failed", detail: "系统未启用 Email 发送渠道。" };
      }
      const toAddr = (emailSpec.to?.trim() || settings.emailTo.trim());
      if (!settings.emailFrom.trim() || !toAddr) {
        return { status: "failed", detail: "未配置发件人或收件人邮箱地址。" };
      }
      if (settings.emailTo.trim() && toAddr.toLowerCase() !== settings.emailTo.trim().toLowerCase()) {
        return { status: "failed", detail: "收件人邮箱仅限本人已验证的邮箱地址。" };
      }

      const emailRes = await sendCloudflareEmail({
        env,
        transport: callEmailTransport ?? emailTransport,
        payload: {
          from: settings.emailFrom,
          to: toAddr,
          subject: emailSpec.subject,
          text: emailSpec.text,
        },
      });
      if (!emailRes.ok) {
        return {
          status:
            emailRes.outcome === "retryable"
              ? "retry"
              : emailRes.outcome === "unknown"
                ? "unknown"
                : "failed",
          detail: emailRes.description,
        };
      }
      return {
        status: "sent",
        externalRef: { emailMessageId: emailRes.messageId, to: toAddr },
      };
    }

    if (!client || !job.bot_id) {
      return { status: "failed", detail: "归属机器人未配置、凭据不可解或已停用。" };
    }
    const botId = job.bot_id;

    // Case A: Pin / Unpin logical message
    if (job.job_kind === "pin" && typed.pinAction) {
      const lmsg = await getLogicalMessage({
        db,
        serviceKey: job.service_key,
        logicalMessageKey: typed.pinAction.logicalMessageKey,
        botId,
      });
      if (!lmsg) {
        return { status: "failed", detail: "逻辑消息映射不存在，无法置顶/取消置顶。" };
      }

      const pinRes = typed.pinAction.pinned
        ? await client.pinChatMessage({
            chatId: lmsg.chatId,
            messageId: lmsg.primaryMessageId,
            disableNotification: typed.pinAction.disableNotification,
          })
        : await client.unpinChatMessage({
            chatId: lmsg.chatId,
            messageId: lmsg.primaryMessageId,
          });

      if (!pinRes.ok) {
        return {
          status:
            pinRes.outcome === "retryable"
              ? "retry"
              : pinRes.outcome === "unknown"
                ? "unknown"
                : "failed",
          detail: pinRes.description,
          retryAfterSeconds: pinRes.retryAfterSeconds,
        };
      }

      await updateLogicalMessagePinState({
        db,
        serviceKey: job.service_key,
        logicalMessageKey: typed.pinAction.logicalMessageKey,
        botId,
        isPinned: typed.pinAction.pinned,
      });

      return {
        status: "sent",
        externalRef: { messageId: lmsg.primaryMessageId, pinned: typed.pinAction.pinned },
      };
    }

    const spec = typed.targets?.[target.target_key];
    if (!spec) {
      return { status: "failed", detail: `缺少目标配置：${target.target_key}` };
    }

    const logicalKey =
      target.target_key === "primary"
        ? job.logical_message_key
        : job.logical_message_key
          ? `${job.logical_message_key}:${target.target_key}`
          : null;

    // Check existing logical message for upsert / edit_only
    const existingLogical = logicalKey
      ? await getLogicalMessage({
          db,
          serviceKey: job.service_key,
          logicalMessageKey: logicalKey,
          botId,
        })
      : null;

    if (typed.mode === "edit_only" && !existingLogical) {
      return { status: "failed", detail: "edit_only 模式下未找到可编辑的逻辑消息映射。" };
    }

    if (
      existingLogical &&
      (typed.mode === "upsert" || typed.mode === "edit_only")
    ) {
      const editRes =
        existingLogical.renderMode === "photo"
          ? await client.editMessageCaption({
              chatId: existingLogical.chatId,
              messageId: existingLogical.primaryMessageId,
              caption: spec.text,
              parseMode: spec.parseMode,
              replyMarkup: spec.replyMarkup,
            })
          : await client.editMessageText({
              chatId: existingLogical.chatId,
              messageId: existingLogical.primaryMessageId,
              text: spec.text,
              parseMode: spec.parseMode,
              replyMarkup: spec.replyMarkup,
            });

      if (!editRes.ok) {
        return {
          status:
            editRes.outcome === "retryable"
              ? "retry"
              : editRes.outcome === "unknown"
                ? "unknown"
                : "failed",
          detail: editRes.description,
          retryAfterSeconds: editRes.retryAfterSeconds,
        };
      }

      if (spec.issuedTokens && spec.issuedTokens.length > 0) {
        await bindCallbackTokensToMessage({
          db,
          tokens: spec.issuedTokens,
          chatId: existingLogical.chatId,
          topicId: existingLogical.topicId,
          messageId: existingLogical.primaryMessageId,
        });
      }

      if (spec.unpinOnUpdate && existingLogical.isPinned) {
        await client.unpinChatMessage({
          chatId: existingLogical.chatId,
          messageId: existingLogical.primaryMessageId,
        });
        await updateLogicalMessagePinState({
          db,
          serviceKey: job.service_key,
          logicalMessageKey: existingLogical.logicalMessageKey,
          botId,
          isPinned: false,
        });
      }

      return {
        status: "sent",
        externalRef: {
          messageId: existingLogical.primaryMessageId,
          edited: true,
        },
      };
    }

    // Resolve optional replyToLogicalMessageKey
    let replyToMessageId: string | null = null;
    if (spec.replyToLogicalMessageKey) {
      const replyTarget = await getLogicalMessage({
        db,
        serviceKey: job.service_key,
        logicalMessageKey: spec.replyToLogicalMessageKey,
        botId,
      });
      replyToMessageId = replyTarget?.primaryMessageId ?? null;
    }

    // Document or Voice single-asset send
    if (spec.documentMediaKey) {
      const loaded = await loadMediaAssetWithBytes({
        db,
        serviceKey: job.service_key,
        mediaKey: spec.documentMediaKey,
        r2Bucket: env.MEDIA_BUCKET,
      });
      if (!loaded) {
        return { status: "failed", detail: `文档媒体不存在：${spec.documentMediaKey}` };
      }
      const docRes = await client.sendDocumentByBytes({
        chatId: spec.chatId,
        topicId: spec.topicId,
        bytes: loaded.bytes,
        contentType: loaded.asset.contentType,
        filename: loaded.asset.filename,
        caption: spec.text || undefined,
        replyToMessageId,
      });
      if (!docRes.ok) {
        return {
          status:
            docRes.outcome === "retryable"
              ? "retry"
              : docRes.outcome === "unknown"
                ? "unknown"
                : "failed",
          detail: docRes.description,
          retryAfterSeconds: docRes.retryAfterSeconds,
        };
      }
      const msgId = String(docRes.result.message_id);
      if (logicalKey) {
        await upsertLogicalMessage({
          db,
          serviceKey: job.service_key,
          logicalMessageKey: logicalKey,
          botId,
          chatId: spec.chatId,
          topicId: spec.topicId,
          primaryMessageId: msgId,
          chunkMessageIds: [msgId],
          mediaMessageId: msgId,
          renderMode: "document",
          isPinned: false,
          runtimeEpoch: typed.runtimeEpoch,
        });
      }
      return { status: "sent", externalRef: { messageId: msgId } };
    }

    if (spec.voiceMediaKey) {
      const loaded = await loadMediaAssetWithBytes({
        db,
        serviceKey: job.service_key,
        mediaKey: spec.voiceMediaKey,
        r2Bucket: env.MEDIA_BUCKET,
      });
      if (!loaded) {
        return { status: "failed", detail: `语音媒体不存在：${spec.voiceMediaKey}` };
      }
      const voiceRes = await client.sendVoiceByBytes({
        chatId: spec.chatId,
        topicId: spec.topicId,
        bytes: loaded.bytes,
        contentType: loaded.asset.contentType,
        filename: loaded.asset.filename,
        caption: spec.text || undefined,
        replyToMessageId,
      });
      if (!voiceRes.ok) {
        return {
          status:
            voiceRes.outcome === "retryable"
              ? "retry"
              : voiceRes.outcome === "unknown"
                ? "unknown"
                : "failed",
          detail: voiceRes.description,
          retryAfterSeconds: voiceRes.retryAfterSeconds,
        };
      }
      const msgId = String(voiceRes.result.message_id);
      return { status: "sent", externalRef: { messageId: msgId } };
    }

    // Standard rich text / photo / album dispatch
    const dispatchRes = await dispatchRichTelegramMessage({
      db,
      client,
      botId,
      serviceKey: job.service_key,
      chatId: spec.chatId,
      topicId: spec.topicId,
      text: spec.text,
      parseMode: spec.parseMode,
      replyMarkup: spec.replyMarkup,
      replyToMessageId,
      photoMediaKeys: spec.photoMediaKeys,
      r2Bucket: env.MEDIA_BUCKET,
    });

    if (!dispatchRes.ok) {
      return {
        status:
          dispatchRes.outcome === "retryable"
            ? "retry"
            : dispatchRes.outcome === "unknown"
              ? "unknown"
              : "failed",
        detail: dispatchRes.description,
        retryAfterSeconds: dispatchRes.retryAfterSeconds,
      };
    }

    if (spec.issuedTokens && spec.issuedTokens.length > 0) {
      await bindCallbackTokensToMessage({
        db,
        tokens: spec.issuedTokens,
        chatId: spec.chatId,
        topicId: spec.topicId,
        messageId: dispatchRes.primaryMessageId,
      });
    }

    let pinned = false;
    if (spec.pin) {
      const pRes = await client.pinChatMessage({
        chatId: spec.chatId,
        messageId: dispatchRes.primaryMessageId,
        disableNotification: spec.disableNotification ?? true,
      });
      pinned = pRes.ok;
    }

    if (logicalKey) {
      await upsertLogicalMessage({
        db,
        serviceKey: job.service_key,
        logicalMessageKey: logicalKey,
        botId,
        chatId: spec.chatId,
        topicId: spec.topicId,
        primaryMessageId: dispatchRes.primaryMessageId,
        chunkMessageIds: dispatchRes.chunkMessageIds,
        mediaMessageId: dispatchRes.mediaMessageId,
        renderMode: dispatchRes.renderMode,
        isPinned: pinned,
        runtimeEpoch: typed.runtimeEpoch,
      });
    }

    // Post-commit sync: record telegram_message_id on messages row, mark conversation replied,
    // and optionally mirror Web reply into admin Telegram topic for two-way consistency.
    const afterPersist = async () => {
      const nowIso = new Date().toISOString();
      if (job.message_id && target.target_key === "primary") {
        await db
          .prepare(
            `UPDATE messages
             SET telegram_message_id = ?, updated_at = ?
             WHERE id = ?`,
          )
          .bind(dispatchRes.primaryMessageId, nowIso, job.message_id)
          .run();
      }
      const meta = typed.conversationMeta;
      if (meta && meta.markRepliedOnTargetKey === target.target_key) {
        await db
          .prepare(
            `UPDATE conversations
             SET last_replied_at = ?, updated_at = ?
             WHERE id = ?`,
          )
          .bind(nowIso, nowIso, meta.conversationId)
          .run();

        if (meta.syncAdminChatId) {
          const mirrorText = meta.syncAdminPrefix
            ? `${meta.syncAdminPrefix}\n${spec.text}`
            : spec.text;
          await client.sendMessage({
            chatId: meta.syncAdminChatId,
            topicId: meta.syncAdminTopicId ?? null,
            text: mirrorText,
            parseMode: null,
          });
        }
      }
    };

    return {
      status: "sent",
      externalRef: {
        messageId: dispatchRes.primaryMessageId,
        chunkMessageIds: dispatchRes.chunkMessageIds,
        pinned,
      },
      afterPersist,
    };
  };
}
