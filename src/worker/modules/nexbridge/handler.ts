import type { InlineKeyboardMarkup } from "grammy/types";
import type { BotSummary, NormalizedInboundEvent } from "../../../shared/api";
import {
  bindCallbackTokensToMessage,
  issueCallbackToken,
  type CallbackTokenRecord,
} from "../../db/callbacks";
import { createDeliveryJob, getDeliveryJobWithTargets } from "../../db/outbox";
import { getRouteByKey } from "../../db/routes";
import type { WorkerBindings } from "../../env";
import {
  buildInlineKeyboardMarkup,
  type ServiceFetchFn,
} from "../../gateway/dispatcher";
import type {
  TargetExecutionResult,
  TargetExecutor,
} from "../../outbox/engine";
import { processDeliveryOutbox } from "../../outbox/engine";
import type { TelegramApiClient, TelegramTransport } from "../../telegram/client";
import { dispatchRichTelegramMessage } from "../../telegram/media";
import { createMemosNoteWithAttachments } from "./memos";
import {
  getNexBridgeSession,
  getNexBridgeSyncJobByDeliveryId,
  recordNexBridgeSyncJob,
  setNexBridgeControlMessageId,
  toggleNexBridgeSessionTag,
  upsertNexBridgeSessionMessage,
} from "./store";
import {
  composeNexBridgeContent,
  formatNexBridgeSelectedTags,
  getNexBridgeTagByIndex,
  NEXBRIDGE_BUILTIN_TAGS,
} from "./tags";

export const NEXBRIDGE_SERVICE_KEY = "nexbridge_builtin";
export const NEXBRIDGE_ROUTE_PUBLIC_CHANNEL = "nexbridge.channel.public";
export const NEXBRIDGE_ROUTE_PRIVATE_CHANNEL = "nexbridge.channel.private";

const TAG_COLUMNS = 3;

async function buildNexBridgeControlKeyboard(params: {
  db: D1Database;
  botId: string;
  chatId: string;
  topicId: string | null;
  messageId: string | null;
  actorTgUserId: string;
  runtimeEpoch: number;
  sessionId: string;
  selectedTags: number[];
  mediaCount: number;
}): Promise<{
  text: string;
  replyMarkup: InlineKeyboardMarkup;
  issuedTokens: string[];
}> {
  const selectedSet = new Set(params.selectedTags);
  const issuedTokens: string[] = [];
  const rows: Array<Array<{ text: string; callbackData: string }>> = [];

  for (let offset = 0; offset < NEXBRIDGE_BUILTIN_TAGS.length; offset += TAG_COLUMNS) {
    const slice = NEXBRIDGE_BUILTIN_TAGS.slice(offset, offset + TAG_COLUMNS);
    const kbRow: Array<{ text: string; callbackData: string }> = [];
    for (const tag of slice) {
      const token = await issueCallbackToken({
        db: params.db,
        serviceKey: NEXBRIDGE_SERVICE_KEY,
        botId: params.botId,
        action: "nb_tag",
        payload: { sessionId: params.sessionId, tagIndex: tag.index },
        boundChatId: params.chatId,
        boundTopicId: params.topicId,
        boundMessageId: params.messageId,
        boundActorTgUserId: params.actorTgUserId,
        singleUse: false,
        runtimeEpoch: params.runtimeEpoch,
        expiresInSeconds: 24 * 3600,
      });
      issuedTokens.push(token);
      kbRow.push({
        text: selectedSet.has(tag.index) ? `✅ ${tag.name}` : `⬜ ${tag.name}`,
        callbackData: token,
      });
    }
    rows.push(kbRow);
  }

  const [pubToken, prvToken] = await Promise.all([
    issueCallbackToken({
      db: params.db,
      serviceKey: NEXBRIDGE_SERVICE_KEY,
      botId: params.botId,
      action: "nb_publish",
      payload: { sessionId: params.sessionId, visibility: "PUBLIC" },
      boundChatId: params.chatId,
      boundTopicId: params.topicId,
      boundMessageId: params.messageId,
      boundActorTgUserId: params.actorTgUserId,
      singleUse: true,
      runtimeEpoch: params.runtimeEpoch,
      expiresInSeconds: 24 * 3600,
    }),
    issueCallbackToken({
      db: params.db,
      serviceKey: NEXBRIDGE_SERVICE_KEY,
      botId: params.botId,
      action: "nb_publish",
      payload: { sessionId: params.sessionId, visibility: "PRIVATE" },
      boundChatId: params.chatId,
      boundTopicId: params.topicId,
      boundMessageId: params.messageId,
      boundActorTgUserId: params.actorTgUserId,
      singleUse: true,
      runtimeEpoch: params.runtimeEpoch,
      expiresInSeconds: 24 * 3600,
    }),
  ]);
  issuedTokens.push(pubToken, prvToken);

  rows.push([
    { text: "🌟 公开同步 (Public)", callbackData: pubToken },
    { text: "🔒 私有存档 (Private)", callbackData: prvToken },
  ]);

  const mediaLabel =
    params.mediaCount > 0 ? `（已收集 ${params.mediaCount} 张图片）` : "";
  const tagsLabel =
    params.selectedTags.length > 0
      ? formatNexBridgeSelectedTags(params.selectedTags)
      : "无";

  const text = `📦 资源已暂存${mediaLabel}\n已选标签：${tagsLabel}\n\n点击下方标签可多选或取消，选好后直接点击同步模式：`;
  const replyMarkup = buildInlineKeyboardMarkup(rows)!;
  return { text, replyMarkup, issuedTokens };
}

/**
 * Built-in NexBridge inbound handler (messages, media groups, and opaque callback tokens).
 * Authorization is already strictly enforced by `inboundRouter` before this is invoked.
 */
export async function handleNexBridgeInbound(params: {
  db: D1Database;
  env: WorkerBindings;
  bot: BotSummary;
  client: TelegramApiClient;
  runtimeEpoch: number;
  event: NormalizedInboundEvent;
  callbackToken?: CallbackTokenRecord | null;
  transport?: TelegramTransport;
  serviceFetch?: ServiceFetchFn;
}): Promise<{ status: "done" | "ignored" }> {
  const { db, env, bot, client, runtimeEpoch, event, callbackToken } = params;

  // Case 1: Callback query (tag toggle or PUBLIC/PRIVATE publish)
  if (event.eventType === "callback_query" && event.callback && callbackToken) {
    const sessionId = String(callbackToken.payload.sessionId ?? "");
    const chatId = event.callback.chatId;
    const messageId = event.callback.messageId;
    const topicId = event.callback.topicId;
    const actorId = event.actor?.tgUserId ?? "";

    if (!sessionId || !chatId || !messageId) {
      await client.answerCallbackQuery({
        callbackQueryId: event.callback.callbackQueryId,
        text: "会话已失效。",
      });
      return { status: "ignored" };
    }

    if (callbackToken.action === "nb_tag") {
      const tagIndex = Number(callbackToken.payload.tagIndex);
      const toggleRes = await toggleNexBridgeSessionTag({
        db,
        sessionId,
        tagIndex,
      });
      if (!toggleRes.ok || !toggleRes.session) {
        await client.answerCallbackQuery({
          callbackQueryId: event.callback.callbackQueryId,
          text: "会话不存在或已过期。",
        });
        return { status: "ignored" };
      }

      const tag = getNexBridgeTagByIndex(tagIndex);
      await client.answerCallbackQuery({
        callbackQueryId: event.callback.callbackQueryId,
        text: toggleRes.added
          ? `已选择 ${tag?.hashtag ?? ""}`
          : `已取消 ${tag?.hashtag ?? ""}`,
      });

      const kb = await buildNexBridgeControlKeyboard({
        db,
        botId: bot.id,
        chatId,
        topicId,
        messageId,
        actorTgUserId: actorId,
        runtimeEpoch,
        sessionId,
        selectedTags: toggleRes.session.selectedTags,
        mediaCount: toggleRes.session.mediaCount,
      });

      await client.editMessageText({
        chatId,
        messageId,
        text: kb.text,
        parseMode: null,
        replyMarkup: kb.replyMarkup,
      });
      return { status: "done" };
    }

    if (callbackToken.action === "nb_publish") {
      const visibility: "PUBLIC" | "PRIVATE" =
        callbackToken.payload.visibility === "PUBLIC" ? "PUBLIC" : "PRIVATE";
      const session = await getNexBridgeSession(db, sessionId);
      if (!session) {
        await client.answerCallbackQuery({
          callbackQueryId: event.callback.callbackQueryId,
          text: "会话不存在或已过期。",
        });
        return { status: "ignored" };
      }

      await client.answerCallbackQuery({
        callbackQueryId: event.callback.callbackQueryId,
        text: "同步任务已受理",
      });

      const createdJob = await createDeliveryJob({
        db,
        serviceKey: NEXBRIDGE_SERVICE_KEY,
        idempotencyKey: `nb_sync:${session.sessionId}:${visibility}`,
        botId: bot.id,
        jobKind: "multi_target",
        payload: {
          module: "nexbridge",
          sessionId: session.sessionId,
          visibility,
          selectedTags: session.selectedTags,
          resultChatId: chatId,
          resultTopicId: topicId,
          resultMessageId: messageId,
        },
        targets: [
          { targetKey: "memos", targetType: "memos" },
          { targetKey: "tg_channel", targetType: "telegram_channel" },
        ],
      });

      if (!createdJob.ok) {
        await client.editMessageText({
          chatId,
          messageId,
          text: `❌ 无法创建同步任务：${createdJob.message}`,
          parseMode: null,
        });
        return { status: "done" };
      }

      await recordNexBridgeSyncJob({
        db,
        sessionId: session.sessionId,
        deliveryJobId: createdJob.jobId,
        visibility,
        selectedTags: session.selectedTags,
        resultChatId: chatId,
        resultTopicId: topicId,
        resultMessageId: messageId,
      });

      const tagsText =
        session.selectedTags.length > 0
          ? formatNexBridgeSelectedTags(session.selectedTags)
          : "无";

      await client.editMessageText({
        chatId,
        messageId,
        text: `⏳ 已进入同步队列\n模式：${visibility}\n标签：${tagsText}\n任务：${createdJob.jobId.slice(0, 12)}`,
        parseMode: null,
      });

      // Dispatch immediately through unified D1 Outbox engine
      await processDeliveryOutbox({
        db,
        env,
        executor: createNexBridgeTargetExecutor({
          db,
          env,
          serviceFetch: params.serviceFetch,
        }),
        transport: params.transport,
        limit: 5,
      });

      return { status: "done" };
    }

    return { status: "ignored" };
  }

  // Case 2: Inbound text / photo / media_group staged into nb_sync_sessions
  if (!event.message || !event.chat || !event.actor) {
    return { status: "ignored" };
  }

  const text = event.message.text ?? "";
  const firstPhoto = event.message.media.find((m) => m.kind === "photo") ?? null;
  if (!text.trim() && !firstPhoto) {
    return { status: "ignored" };
  }

  const isMediaGroup = Boolean(event.message.mediaGroupId);
  const sessionId = isMediaGroup
    ? `${bot.id}:${event.chat.chatId}:${event.chat.topicId ?? ""}:${event.message.mediaGroupId}`
    : `${bot.id}:${event.chat.chatId}:${event.chat.topicId ?? ""}:single_${event.message.messageId}`;
  const settleToken = isMediaGroup ? crypto.randomUUID().slice(0, 12) : null;

  const session = await upsertNexBridgeSessionMessage({
    db,
    sessionId,
    botId: bot.id,
    chatId: event.chat.chatId,
    topicId: event.chat.topicId,
    actorTgUserId: event.actor.tgUserId,
    messageId: event.message.messageId,
    text,
    photoFileId: firstPhoto?.fileId ?? null,
    mediaSettleToken: settleToken,
  });

  const kb = await buildNexBridgeControlKeyboard({
    db,
    botId: bot.id,
    chatId: event.chat.chatId,
    topicId: event.chat.topicId,
    messageId: session.controlMessageId,
    actorTgUserId: event.actor.tgUserId,
    runtimeEpoch,
    sessionId: session.sessionId,
    selectedTags: session.selectedTags,
    mediaCount: session.mediaCount,
  });

  if (!session.controlMessageId) {
    const sent = await client.sendMessage({
      chatId: event.chat.chatId,
      topicId: event.chat.topicId,
      text: kb.text,
      parseMode: null,
      replyMarkup: kb.replyMarkup,
    });
    if (sent.ok) {
      const ctrlId = String(sent.result.message_id);
      await Promise.all([
        setNexBridgeControlMessageId(db, session.sessionId, ctrlId),
        bindCallbackTokensToMessage({
          db,
          tokens: kb.issuedTokens,
          chatId: event.chat.chatId,
          topicId: event.chat.topicId,
          messageId: ctrlId,
        }),
      ]);
    }
  } else {
    await client.editMessageText({
      chatId: event.chat.chatId,
      messageId: session.controlMessageId,
      text: kb.text,
      parseMode: null,
      replyMarkup: kb.replyMarkup,
    });
  }

  return { status: "done" };
}

async function refreshNexBridgeResultMessage(params: {
  db: D1Database;
  client: TelegramApiClient;
  deliveryJobId: string;
}): Promise<void> {
  const [loaded, nbJob] = await Promise.all([
    getDeliveryJobWithTargets(params.db, params.deliveryJobId),
    getNexBridgeSyncJobByDeliveryId(params.db, params.deliveryJobId),
  ]);
  if (!loaded || !nbJob) return;

  const memosTarget = loaded.targets.find((t) => t.target_key === "memos");
  const channelTarget = loaded.targets.find((t) => t.target_key === "tg_channel");

  const fmt = (label: string, status: string | undefined, err: string | null | undefined) => {
    if (status === "sent") return `${label}：成功`;
    if (status === "retry" || status === "pending") return `${label}：等待重试`;
    if (status === "unknown") return `${label}：结果未知（请人工核对）`;
    return `${label}：失败（${err || "未知错误"}）`;
  };

  const allSent =
    memosTarget?.status === "sent" && channelTarget?.status === "sent";
  const icon = allSent ? "✅" : "⚠️";
  const tagsText =
    nbJob.selectedTags.length > 0
      ? formatNexBridgeSelectedTags(nbJob.selectedTags)
      : "无";

  const text = `${icon} 同步结果\n\n${fmt("Memos", memosTarget?.status, memosTarget?.last_error)}\n${fmt("TG频道", channelTarget?.status, channelTarget?.last_error)}\n标签：${tagsText}\n任务：${params.deliveryJobId.slice(0, 12)}`;

  await params.client.editMessageText({
    chatId: nbJob.resultChatId,
    messageId: nbJob.resultMessageId,
    text,
    parseMode: null,
  });
}

/**
 * TargetExecutor dedicated to NexBridge multi-target Outbox jobs (Memos + TG Channel).
 */
export function createNexBridgeTargetExecutor(params: {
  db: D1Database;
  env: WorkerBindings;
  serviceFetch?: ServiceFetchFn;
}): TargetExecutor {
  const { db, env, serviceFetch } = params;

  return async ({ job, target, client, payload }): Promise<TargetExecutionResult> => {
    const sessionId = String(payload.sessionId ?? "");
    const visibility: "PUBLIC" | "PRIVATE" =
      payload.visibility === "PUBLIC" ? "PUBLIC" : "PRIVATE";
    const selectedTags = Array.isArray(payload.selectedTags)
      ? payload.selectedTags.map((x) => Number(x))
      : [];

    const session = await getNexBridgeSession(db, sessionId);
    if (!session) {
      return { status: "failed", detail: `NexBridge 会话不存在：${sessionId}` };
    }

    const finalContent = composeNexBridgeContent(session.content, selectedTags);

    let result: TargetExecutionResult;

    if (target.target_type === "memos") {
      const memosRes = await createMemosNoteWithAttachments({
        env,
        client,
        content: finalContent,
        visibility,
        fileIds: session.fileIds,
        serviceFetch,
      });
      result = memosRes.ok
        ? { status: "sent", externalRef: { memoName: memosRes.memoName } }
        : { status: memosRes.status, detail: memosRes.detail };
    } else if (target.target_type === "telegram_channel") {
      const channelRouteKey =
        visibility === "PUBLIC"
          ? NEXBRIDGE_ROUTE_PUBLIC_CHANNEL
          : NEXBRIDGE_ROUTE_PRIVATE_CHANNEL;
      const route = await getRouteByKey(db, channelRouteKey);
      if (!route || !route.isEnabled || !route.targetChatId) {
        result = {
          status: "failed",
          detail: `未配置频道逻辑路由 ${channelRouteKey}。`,
        };
      } else {
        let existingMediaMessageId: string | null = null;
        try {
          const parsedRef = JSON.parse(target.external_ref_json) as {
            channelMediaMessageId?: string;
          };
          existingMediaMessageId = parsedRef.channelMediaMessageId ?? null;
        } catch {
          // ignore malformed external_ref_json
        }

        let persistedMediaId = existingMediaMessageId;
        const dispatchRes = await dispatchRichTelegramMessage({
          db,
          client,
          botId: job.bot_id,
          serviceKey: NEXBRIDGE_SERVICE_KEY,
          chatId: route.targetChatId,
          topicId: route.targetTopicId,
          text: finalContent,
          parseMode: null,
          photoFileIds: session.fileIds,
          existingMediaMessageId,
          onMediaSent: async (mid) => {
            persistedMediaId = mid;
            await db
              .prepare(
                `UPDATE delivery_targets SET external_ref_json = ?, updated_at = ? WHERE id = ?`,
              )
              .bind(
                JSON.stringify({ channelMediaMessageId: mid }),
                new Date().toISOString(),
                target.id,
              )
              .run();
          },
          r2Bucket: env.MEDIA_BUCKET,
        });

        result = dispatchRes.ok
          ? {
              status: "sent",
              externalRef: {
                primaryMessageId: dispatchRes.primaryMessageId,
                channelMediaMessageId:
                  dispatchRes.mediaMessageId ?? persistedMediaId,
              },
            }
          : {
              status:
                dispatchRes.outcome === "retryable"
                  ? "retry"
                  : dispatchRes.outcome === "unknown"
                    ? "unknown"
                    : "failed",
              detail: dispatchRes.description,
              retryAfterSeconds: dispatchRes.retryAfterSeconds,
              externalRef: persistedMediaId
                ? { channelMediaMessageId: persistedMediaId }
                : undefined,
            };
      }
    } else {
      result = { status: "skipped" };
    }

    // Best-effort result message update on the last target or immediately after failure
    queueMicrotask(() => {
      void refreshNexBridgeResultMessage({ db, client, deliveryJobId: job.id });
    });

    return result;
  };
}
