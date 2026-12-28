import type { NormalizedInboundEvent } from "../../shared/api";
import {
  handleAdminTopicToVisitorRelay,
  handleVisitorToAdminContact,
} from "../contact/relay";
import { prepareAuditStatement } from "../db/audit";
import { resolveBotCredentialsById } from "../db/bots";
import {
  consumeCallbackToken,
  releaseCallbackToken,
  validateCallbackToken,
} from "../db/callbacks";
import {
  consumeAdminBindCode,
  getPrivateContactByAdminTopic,
  getPrivateContactByVisitor,
  lookupVisitorByAdminReplyMessage,
} from "../db/contacts";
import { readInstallationState } from "../db/installation";
import {
  buildTelegramChatConversationKey,
  recordMessage,
  upsertConversation,
} from "../db/messages";
import {
  evaluateRouteAccessPolicy,
  listEnabledInboundRoutes,
  listSubscribedRoutesForChat,
  matchExactCommandRoute,
  migrateGroupChatId,
  normalizeChatTargetType,
  selectBestChatTopicRoute,
  upsertChatTarget,
} from "../db/routes";
import { getServiceByKey } from "../db/services";
import { trackMessagesIfConfigured } from "../db/trackedMessages";
import type { WorkerBindings } from "../env";
import {
  dispatchInboundEventToService,
  type ServiceFetchFn,
} from "../gateway/dispatcher";
import { resolveBuiltinInboundHandler } from "../modules/registry";
import { TelegramApiClient, type TelegramTransport } from "../telegram/client";
import type { InboundEventProcessor } from "../telegram/webhook";

/**
 * Deterministic 8-level inbound routing processor (MESSAGE-ROUTING.md §1.1).
 * First matching rule wins; never double-dispatches or falls back from denied private routes.
 */
export function createDefaultInboundRouter(params: {
  env: WorkerBindings;
  transport?: TelegramTransport;
  serviceFetch?: ServiceFetchFn;
  syncTimeoutMs?: number;
}): InboundEventProcessor {
  const { env, transport, serviceFetch, syncTimeoutMs } = params;

  return async (
    event: NormalizedInboundEvent,
    eventId: string,
  ): Promise<{ status: "done" | "ignored"; purgeSensitiveText?: boolean }> => {
    const db = env.DB;
    if (!db) {
      return { status: "ignored" };
    }

    // Anti-loop protection: ignore messages originating from bots themselves (MESSAGE-ROUTING §1.3)
    if (event.actor?.isBot) {
      return { status: "ignored" };
    }

    const [creds, installRes] = await Promise.all([
      resolveBotCredentialsById(db, env, event.botId),
      readInstallationState(db),
    ]);
    if (!creds || installRes.status !== "connected" || !installRes.installation) {
      return { status: "ignored" };
    }

    const installation = installRes.installation;
    const client = new TelegramApiClient({
      botToken: creds.botToken,
      baseUrl: env.TELEGRAM_API_BASE_URL,
      transport,
      onMessagesSent: async ({ chatId, topicId, messageIds }) => {
        await trackMessagesIfConfigured({
          db,
          botId: creds.bot.id,
          chatId,
          topicId,
          messageIds,
        });
      },
    });

    const isAdmin =
      Boolean(installation.adminTgUserId) &&
      event.actor?.tgUserId === installation.adminTgUserId;

    // ------------------------------------------------------------------
    // Level 1: System lifecycle events (my_chat_member, chat_member, group_migration, forum_topic_event)
    // ------------------------------------------------------------------
    if (
      event.eventType === "my_chat_member" ||
      event.eventType === "chat_member" ||
      event.eventType === "group_migration" ||
      event.eventType === "forum_topic_event"
    ) {
      if (event.eventType === "group_migration" && event.message) {
        const oldChatId = event.message.migrateFromChatId ?? event.chat?.chatId ?? null;
        const newChatId = event.message.migrateToChatId ?? event.chat?.chatId ?? null;
        if (oldChatId && newChatId && oldChatId !== newChatId) {
          await migrateGroupChatId({
            db,
            botId: event.botId,
            oldChatId,
            newChatId,
            requestId: eventId,
          });
        }
      } else if (event.chat) {
        await upsertChatTarget({
          db,
          botId: event.botId,
          chatId: event.chat.chatId,
          topicId: event.chat.topicId,
          chatType: normalizeChatTargetType(
            event.chat.chatType,
            Boolean(event.chat.topicId),
          ),
          title: event.chat.title,
          topicTitle: event.chat.topicTitle ?? null,
        });
      }

      if (event.eventType === "forum_topic_event") {
        return { status: "done" };
      }

      if (event.chat?.chatId) {
        const subscribed = await listSubscribedRoutesForChat(db, event.chat.chatId);
        const notifiedServices = new Set<string>();
        for (const route of subscribed) {
          if (notifiedServices.has(route.serviceKey)) continue;
          const svc = await getServiceByKey(db, route.serviceKey);
          if (!svc || !svc.isEnabled) continue;
          notifiedServices.add(route.serviceKey);
          await dispatchInboundEventToService({
            db,
            env,
            service: svc,
            bot: creds.bot,
            route,
            event,
            eventId,
            isAdmin,
            serviceFetch,
            timeoutMs: syncTimeoutMs,
          });
        }
      }

      return { status: "done" };
    }

    // ------------------------------------------------------------------
    // Level 2: Admin bind command (/bind <code>, private chat ONLY)
    // ------------------------------------------------------------------
    if (
      event.eventType === "command" &&
      event.message?.command === "bind"
    ) {
      if (event.chat?.chatType !== "private" || !event.actor) {
        if (event.chat) {
          await db
            .batch([
              prepareAuditStatement(db, {
                actor: event.actor ? `tg:${event.actor.tgUserId}` : "unknown",
                action: "admin.bind.rejected",
                entityType: "installation",
                entityId: "1",
                summary: "非私聊环境尝试执行 /bind，已拦截",
                requestId: eventId,
              }),
            ]);
        }
        return { status: "ignored", purgeSensitiveText: true };
      }

      const bindRes = await consumeAdminBindCode({
        db,
        code: event.message.commandArgs,
        tgUserId: event.actor.tgUserId,
        tgUsername: event.actor.tgUsername,
        privateChatId: event.chat.chatId,
        requestId: eventId,
      });

      await client.sendMessage({
        chatId: event.chat.chatId,
        topicId: event.chat.topicId,
        text: bindRes.ok
          ? "✅ 管理员身份绑定成功。"
          : `❌ ${bindRes.reason}`,
        parseMode: null,
      });

      return { status: "done", purgeSensitiveText: true };
    }

    // ------------------------------------------------------------------
    // Level 3: Callback query (strict opaque callback_tokens verification)
    // ------------------------------------------------------------------
    if (event.eventType === "callback_query" && event.callback) {
      const validation = await validateCallbackToken({
        db,
        token: event.callback.data,
        botId: creds.bot.id,
        botStatus: creds.bot.status,
        currentRuntimeEpoch: installation.runtimeEpoch,
        chatId: event.callback.chatId,
        topicId: event.callback.topicId,
        messageId: event.callback.messageId,
        actorTgUserId: event.actor?.tgUserId ?? null,
      });

      if (!validation.ok) {
        await client.answerCallbackQuery({
          callbackQueryId: event.callback.callbackQueryId,
          text: validation.userMessage,
          showAlert: false,
        });
        await db.batch([
          prepareAuditStatement(db, {
            actor: event.actor ? `tg:${event.actor.tgUserId}` : "unknown",
            action: "callback.rejected",
            entityType: "callback_token",
            entityId: event.callback.data.slice(0, 48) || "empty",
            summary: `拒绝非法回调 (${validation.code})`,
            requestId: eventId,
          }),
        ]);
        return { status: "ignored" };
      }

      const tokenRec = validation.record;
      const service = await getServiceByKey(db, tokenRec.serviceKey);
      if (!service || !service.isEnabled) {
        await client.answerCallbackQuery({
          callbackQueryId: event.callback.callbackQueryId,
          text: "对应业务服务未启用，暂无法处理。",
          showAlert: false,
        });
        return { status: "ignored" };
      }

      if (tokenRec.singleUse) {
        const consumed = await consumeCallbackToken(db, tokenRec.token);
        if (!consumed) {
          await client.answerCallbackQuery({
            callbackQueryId: event.callback.callbackQueryId,
            text: "该操作已处理，无需重复点击。",
            showAlert: false,
          });
          return { status: "ignored" };
        }
      }

      if (service.kind === "builtin") {
        const builtinHandler = resolveBuiltinInboundHandler(service.serviceKey);
        if (!builtinHandler) {
          await client.answerCallbackQuery({
            callbackQueryId: event.callback.callbackQueryId,
            text: "内置模块处理程序未注册。",
            showAlert: false,
          });
          return { status: "ignored" };
        }
        return builtinHandler({
          db,
          env,
          bot: creds.bot,
          client,
          runtimeEpoch: installation.runtimeEpoch,
          event,
          callbackToken: tokenRec,
          transport,
          serviceFetch,
        });
      }

      const pushRes = await dispatchInboundEventToService({
        db,
        env,
        service,
        bot: creds.bot,
        route: null,
        event,
        eventId,
        isAdmin,
        callbackMeta: {
          token: tokenRec.token,
          action: tokenRec.action,
          payload: tokenRec.payload,
        },
        serviceFetch,
        timeoutMs: syncTimeoutMs,
      });

      if (!pushRes.ok) {
        // UX-01 Defect #6: Release single-use token on delivery failure/timeout so user can retry
        if (tokenRec.singleUse) {
          await releaseCallbackToken(db, tokenRec.token);
        }
        await client.answerCallbackQuery({
          callbackQueryId: event.callback.callbackQueryId,
          text: "提交未确认，请再点一次。",
          showAlert: false,
        });
        return { status: "done" };
      }

      const syncResp = pushRes.response;
      if (syncResp?.consumeToken && !tokenRec.singleUse) {
        await consumeCallbackToken(db, tokenRec.token);
      }

      await client.answerCallbackQuery({
        callbackQueryId: event.callback.callbackQueryId,
        text: syncResp?.callbackAnswer?.text ?? "已受理",
        showAlert: Boolean(syncResp?.callbackAnswer?.showAlert),
      });

      if (syncResp?.reply?.text && event.callback.chatId) {
        const mode = syncResp.reply.mode ?? "reply_or_edit";
        if (
          (mode === "edit" || mode === "reply_or_edit") &&
          event.callback.messageId
        ) {
          await client.editMessageText({
            chatId: event.callback.chatId,
            messageId: event.callback.messageId,
            text: syncResp.reply.text,
            parseMode:
              syncResp.reply.parseMode === undefined
                ? "HTML"
                : syncResp.reply.parseMode,
          });
        } else {
          await client.sendMessage({
            chatId: event.callback.chatId,
            topicId: event.callback.topicId,
            text: syncResp.reply.text,
            parseMode:
              syncResp.reply.parseMode === undefined
                ? "HTML"
                : syncResp.reply.parseMode,
          });
        }
      }

      return { status: "done" };
    }

    // Record discovered chat/topic target passively
    if (event.chat) {
      await upsertChatTarget({
        db,
        botId: event.botId,
        chatId: event.chat.chatId,
        topicId: event.chat.topicId,
        chatType: normalizeChatTargetType(
          event.chat.chatType,
          Boolean(event.chat.topicId),
        ),
        title: event.chat.title,
      });
    }

    // ------------------------------------------------------------------
    // Level 4: Admin reply inside dedicated private contact topic OR reply-to-message in no-topic DM
    // ------------------------------------------------------------------
    if (isAdmin && event.chat?.chatType === "private") {
      let contact = event.chat.topicId
        ? await getPrivateContactByAdminTopic(db, creds.bot.id, event.chat.topicId)
        : null;

      if (!contact && !event.chat.topicId && event.message?.replyToMessageId) {
        const visitorId = await lookupVisitorByAdminReplyMessage(
          db,
          creds.bot.id,
          event.message.replyToMessageId,
        );
        if (visitorId) {
          contact = await getPrivateContactByVisitor(db, creds.bot.id, visitorId);
        }
      }

      if (contact) {
        return handleAdminTopicToVisitorRelay({
          db,
          client,
          installation,
          contact,
          event,
        });
      }
    }

    // Persist non-private-contact inbound chat/topic/group messages into unified Message Center
    if (
      event.chat &&
      event.message &&
      !(event.chat.chatType === "private" && !isAdmin) &&
      (event.message.text.trim().length > 0 || event.message.media.length > 0)
    ) {
      const channelType = event.chat.topicId
        ? "telegram_topic"
        : event.chat.chatType === "channel"
          ? "telegram_channel"
          : "telegram_group";
      const convTitle =
        event.chat.topicTitle ||
        event.chat.title ||
        (event.chat.chatType === "private"
          ? event.chat.topicId
            ? `管理员话题 #${event.chat.topicId}`
            : "管理员私聊"
          : `会话 ${event.chat.chatId}`);
      const convId = await upsertConversation({
        db,
        botId: creds.bot.id,
        channelType,
        conversationKey: buildTelegramChatConversationKey(
          creds.bot.id,
          event.chat.chatId,
          event.chat.topicId,
        ),
        externalChatId: event.chat.chatId,
        externalTopicId: event.chat.topicId,
        title: convTitle,
        subtitle: event.chat.topicId
          ? `Telegram · 话题 #${event.chat.topicId}`
          : `Telegram · ${event.chat.chatType}`,
      });
      await recordMessage({
        db,
        conversationId: convId,
        direction: "inbound",
        sourceChannel: "telegram",
        senderType: isAdmin ? "admin" : "visitor",
        senderId: event.actor?.tgUserId ?? null,
        senderName: event.actor?.tgDisplayName || (isAdmin ? "管理员" : "成员"),
        bodyText: event.message.text,
        mediaMeta: event.message.media.map((m) => ({
          kind: m.kind,
          filename: m.filename,
          mimeType: m.mimeType,
        })),
        telegramChatId: event.chat.chatId,
        telegramTopicId: event.chat.topicId,
        telegramMessageId: event.message.messageId,
        inboundEventId: eventId,
        marksUnrepliedInbound: false,
      });
    }

    // ------------------------------------------------------------------
    // Level 5: Exact (chat_id, topic_id) route match (command-aware, strict access_policy, NEVER falls through on deny)
    // ------------------------------------------------------------------
    const inboundRoutes = await listEnabledInboundRoutes(db);
    if (event.chat) {
      const exactRoute = selectBestChatTopicRoute({
        routes: inboundRoutes,
        chatId: event.chat.chatId,
        topicId: event.chat.topicId,
        command: event.eventType === "command" ? (event.message?.command ?? null) : null,
      });

      if (exactRoute) {
        const access = evaluateRouteAccessPolicy({
          route: exactRoute,
          actorTgUserId: event.actor?.tgUserId ?? null,
          chatId: event.chat.chatId,
          chatType: event.chat.chatType,
          installation,
        });

        if (!access.allowed) {
          await db.batch([
            prepareAuditStatement(db, {
              actor: event.actor ? `tg:${event.actor.tgUserId}` : "unknown",
              action: "route.access_denied",
              entityType: "route",
              entityId: exactRoute.routeKey,
              summary: `未授权访问路由 ${exactRoute.routeKey}：${access.reason}`,
              requestId: eventId,
            }),
          ]);
          return { status: "ignored", purgeSensitiveText: true };
        }

        const svc = await getServiceByKey(db, exactRoute.serviceKey);
        if (!svc || !svc.isEnabled) {
          return { status: "ignored" };
        }

        if (svc.kind === "builtin") {
          const builtinHandler = resolveBuiltinInboundHandler(svc.serviceKey);
          if (!builtinHandler) return { status: "ignored" };
          return builtinHandler({
            db,
            env,
            bot: creds.bot,
            client,
            runtimeEpoch: installation.runtimeEpoch,
            event,
            transport,
            serviceFetch,
          });
        }

        const pushRes = await dispatchInboundEventToService({
          db,
          env,
          service: svc,
          bot: creds.bot,
          route: exactRoute,
          event,
          eventId,
          isAdmin,
          serviceFetch,
          timeoutMs: syncTimeoutMs,
        });

        if (!pushRes.ok) {
          throw new Error(pushRes.error);
        }

        if (pushRes.response?.reply?.text) {
          await client.sendMessage({
            chatId: event.chat.chatId,
            topicId: event.chat.topicId,
            text: pushRes.response.reply.text,
            parseMode:
              pushRes.response.reply.parseMode === undefined
                ? "HTML"
                : pushRes.response.reply.parseMode,
          });
        }

        return { status: "done" };
      }
    }

    // ------------------------------------------------------------------
    // Level 6: Exact command route match
    // ------------------------------------------------------------------
    if (event.eventType === "command" && event.message?.command) {
      const cmdRoute = matchExactCommandRoute(
        inboundRoutes,
        event.message.command,
        event.chat?.chatId ?? null,
      );

      if (cmdRoute) {
        const access = evaluateRouteAccessPolicy({
          route: cmdRoute,
          actorTgUserId: event.actor?.tgUserId ?? null,
          chatId: event.chat?.chatId ?? null,
          chatType: event.chat?.chatType ?? null,
          installation,
        });

        if (!access.allowed) {
          await db.batch([
            prepareAuditStatement(db, {
              actor: event.actor ? `tg:${event.actor.tgUserId}` : "unknown",
              action: "command.access_denied",
              entityType: "route",
              entityId: cmdRoute.routeKey,
              summary: `未授权执行命令 /${event.message.command}：${access.reason}`,
              requestId: eventId,
            }),
          ]);
          return { status: "ignored", purgeSensitiveText: true };
        }

        const svc = await getServiceByKey(db, cmdRoute.serviceKey);
        if (!svc || !svc.isEnabled) {
          return { status: "ignored" };
        }

        if (svc.kind === "builtin") {
          const builtinHandler = resolveBuiltinInboundHandler(svc.serviceKey);
          if (!builtinHandler) return { status: "ignored" };
          return builtinHandler({
            db,
            env,
            bot: creds.bot,
            client,
            runtimeEpoch: installation.runtimeEpoch,
            event,
            transport,
            serviceFetch,
          });
        }

        const pushRes = await dispatchInboundEventToService({
          db,
          env,
          service: svc,
          bot: creds.bot,
          route: cmdRoute,
          event,
          eventId,
          isAdmin,
          serviceFetch,
          timeoutMs: syncTimeoutMs,
        });

        if (!pushRes.ok) {
          throw new Error(pushRes.error);
        }

        if (pushRes.response?.reply?.text && event.chat) {
          await client.sendMessage({
            chatId: event.chat.chatId,
            topicId: event.chat.topicId,
            text: pushRes.response.reply.text,
            parseMode:
              pushRes.response.reply.parseMode === undefined
                ? "HTML"
                : pushRes.response.reply.parseMode,
          });
        }

        return { status: "done" };
      }
    }

    // ------------------------------------------------------------------
    // Level 7: Non-admin private chat fallback -> Private Contact (NB-D17)
    // ------------------------------------------------------------------
    if (event.chat?.chatType === "private" && !isAdmin) {
      return handleVisitorToAdminContact({
        db,
        bot: creds.bot,
        client,
        installation,
        event,
      });
    }

    // ------------------------------------------------------------------
    // Level 8: Unmatched default behavior
    // ------------------------------------------------------------------
    if (isAdmin && event.chat?.chatType === "private") {
      await client.sendMessage({
        chatId: event.chat.chatId,
        topicId: event.chat.topicId,
        text: "NexBot 网关在线：当前话题未绑定具体业务路由，请在对应业务话题或管理后台操作。",
        parseMode: null,
      });
      return { status: "done" };
    }

    return { status: "ignored" };
  };
}
