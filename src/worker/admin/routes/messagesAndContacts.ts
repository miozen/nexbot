import { prepareAuditStatement } from "../../db/audit";
import { getActiveBot } from "../../db/bots";
import {
  getPrivateContactByVisitor,
  setPrivateContactBlocked,
} from "../../db/contacts";
import { readInstallationState, readSystemSettings } from "../../db/installation";
import {
  getConversationById,
  linkMessageDeliveryJob,
  listConversations,
  listMessagesForConversation,
  recordMessage,
  setConversationRetentionDays,
  setMessagePinnedRetention,
} from "../../db/messages";
import { createDeliveryJob } from "../../db/outbox";
import { sendCloudflareEmail } from "../../email/client";
import {
  createGatewayTargetExecutor,
  type DispatchJobPayload,
} from "../../gateway/dispatcher";
import type { NexBotHonoApp } from "../../http/app";
import { jsonErrorResponse, successEnvelope } from "../../http/errors";
import { processDeliveryOutbox } from "../../outbox/engine";
import { requireAdminAuth } from "../auth";
import type { AdminRouteOptions } from "./shared";

export function registerAdminMessagesAndContactsRoutes(
  app: NexBotHonoApp,
  options?: AdminRouteOptions,
): void {
  // =========================================================================
  // 6. 私人联络 (/api/v1/contacts/*)
  // =========================================================================

  app.get("/api/v1/contacts", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c);
    if (!auth.ok) return auth.response;

    const [settings, rows] = await Promise.all([
      readSystemSettings(auth.db),
      auth.db
        .prepare(
          `SELECT id, bot_id, visitor_tg_user_id, visitor_username, visitor_display_name,
                  admin_topic_id, is_blocked, blocked_reason, last_active_at, created_at
           FROM private_contacts
           ORDER BY last_active_at DESC
           LIMIT 200`,
        )
        .all<Record<string, unknown>>(),
    ]);

    return c.json(
      successEnvelope(
        {
          settings: {
            contactEnabled: settings.contactEnabled,
            contactRateLimitPerMin: settings.contactRateLimitPerMin,
            contactRateLimitPerHour: settings.contactRateLimitPerHour,
          },
          contacts: rows.results,
        },
        requestId,
      ),
      200,
    );
  });

  app.patch("/api/v1/contacts/settings", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    let body: {
      contactEnabled?: boolean;
      contactRateLimitPerMin?: number;
      contactRateLimitPerHour?: number;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    const current = await readSystemSettings(auth.db);
    const nowIso = new Date().toISOString();
    await auth.db.batch([
      auth.db
        .prepare(
          `UPDATE system_settings
           SET contact_enabled = ?,
               contact_rate_limit_per_min = ?,
               contact_rate_limit_per_hour = ?,
               updated_at = ?
           WHERE id = 1`,
        )
        .bind(
          body.contactEnabled !== undefined
            ? body.contactEnabled
              ? 1
              : 0
            : current.contactEnabled
              ? 1
              : 0,
          Math.max(1, body.contactRateLimitPerMin ?? current.contactRateLimitPerMin),
          Math.max(1, body.contactRateLimitPerHour ?? current.contactRateLimitPerHour),
          nowIso,
        ),
      prepareAuditStatement(auth.db, {
        actor: "owner",
        action: "contact.settings.update",
        entityType: "system_settings",
        entityId: "1",
        summary: `更新私人联络配置（enabled=${body.contactEnabled ?? current.contactEnabled}）`,
        requestId,
        createdAt: nowIso,
      }),
    ]);

    return c.json(successEnvelope({ updated: true }, requestId), 200);
  });

  app.post("/api/v1/contacts/:id/block", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    let body: { blocked?: boolean; reason?: string };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    const row = await auth.db
      .prepare(`SELECT bot_id, visitor_tg_user_id FROM private_contacts WHERE id = ? LIMIT 1`)
      .bind(c.req.param("id"))
      .first<{ bot_id: string; visitor_tg_user_id: string }>();

    if (!row) {
      return jsonErrorResponse(c, 404, "NOT_FOUND", "访客联络记录不存在。", requestId);
    }

    await setPrivateContactBlocked({
      db: auth.db,
      botId: row.bot_id,
      visitorTgUserId: row.visitor_tg_user_id,
      blocked: Boolean(body.blocked),
      reason: body.reason,
      requestId,
    });
    return c.json(successEnvelope({ updated: true }, requestId), 200);
  });


  // =========================================================================
  // 10. Email 测试发送与 Web 消息中心 (/api/v1/settings/test-email, /api/v1/conversations/*, /api/v1/messages/*)
  // =========================================================================

  app.post("/api/v1/settings/test-email", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c);
    if (!auth.ok) return auth.response;

    let body: { emailFrom?: string; emailTo?: string };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      body = {};
    }

    const settings = await readSystemSettings(auth.db);
    const from = body.emailFrom?.trim() || settings.emailFrom.trim();
    const to = body.emailTo?.trim() || settings.emailTo.trim();
    if (!from || !to) {
      return jsonErrorResponse(
        c,
        400,
        "BAD_INPUT",
        "请先填写发件人邮箱和本人已验证的收件人邮箱。",
        requestId,
      );
    }

    const res = await sendCloudflareEmail({
      env: c.env,
      transport: options?.emailTransport,
      payload: {
        from,
        to,
        subject: "NexBot Email 发送渠道测试",
        text: `您好，这是一封来自 NexBot 的测试邮件。\n发送时间：${new Date().toISOString()}\n如您收到此邮件，说明 Cloudflare 原生 Email 渠道已配置成功。`,
      },
    });

    if (!res.ok) {
      return jsonErrorResponse(
        c,
        res.outcome === "unconfigured" ? 503 : 502,
        "BAD_INPUT",
        res.description,
        requestId,
      );
    }

    return c.json(
      successEnvelope({ ok: true, messageId: res.messageId }, requestId),
      200,
    );
  });

  app.get("/api/v1/conversations", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c);
    if (!auth.ok) return auth.response;

    const query = c.req.query("q") ?? "";
    const filterRaw = c.req.query("filter") ?? "all";
    const filter =
      filterRaw === "unreplied" ||
      filterRaw === "private" ||
      filterRaw === "group" ||
      filterRaw === "gateway"
        ? filterRaw
        : "all";

    const conversations = await listConversations({
      db: auth.db,
      query,
      filter,
      limit: 100,
    });

    return c.json(successEnvelope({ conversations }, requestId), 200);
  });

  app.get("/api/v1/conversations/:id/messages", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c);
    if (!auth.ok) return auth.response;

    const convId = c.req.param("id");
    const conversation = await getConversationById(auth.db, convId);
    if (!conversation) {
      return jsonErrorResponse(c, 404, "NOT_FOUND", "会话不存在。", requestId);
    }

    const query = c.req.query("q") ?? "";
    const messages = await listMessagesForConversation({
      db: auth.db,
      conversationId: convId,
      query,
      limit: 150,
    });

    return c.json(
      successEnvelope({ conversation, messages }, requestId),
      200,
    );
  });

  app.post("/api/v1/conversations/:id/reply", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    const convId = c.req.param("id");
    const conversation = await getConversationById(auth.db, convId);
    if (!conversation) {
      return jsonErrorResponse(c, 404, "NOT_FOUND", "会话不存在。", requestId);
    }

    let body: { text?: string };
    try {
      body = (await c.req.json()) as { text?: string };
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    const text = body.text?.trim() ?? "";
    if (!text) {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "回复内容不能为空。", requestId);
    }
    if (text.length > 4000) {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "单条消息长度不能超过 4000 字符。", requestId);
    }

    if (!conversation.externalChatId) {
      return jsonErrorResponse(
        c,
        422,
        "ROUTE_NOT_READY",
        "该会话缺少 Telegram 目标会话 ID，无法发送回复。",
        requestId,
      );
    }

    const [installRes, activeBot] = await Promise.all([
      readInstallationState(auth.db),
      getActiveBot(auth.db),
    ]);
    const targetBotId = conversation.botId ?? activeBot?.id ?? null;
    if (!targetBotId) {
      return jsonErrorResponse(
        c,
        503,
        "BOT_NOT_CONFIGURED",
        "当前未配置可用的机器人。",
        requestId,
        true,
      );
    }

    let syncAdminChatId: string | null = null;
    let syncAdminTopicId: string | null = null;
    let syncAdminPrefix: string | null = null;
    let targetTopicId = conversation.externalTopicId;

    if (conversation.channelType === "telegram_private" && conversation.peerUserId) {
      const contact = await getPrivateContactByVisitor(
        auth.db,
        targetBotId,
        conversation.peerUserId,
      );
      if (contact?.isBlocked) {
        return jsonErrorResponse(
          c,
          409,
          "CONFLICT",
          "该访客当前处于黑名单状态，请先解除拉黑后再回复。",
          requestId,
        );
      }
      if (contact) {
        targetTopicId = contact.visitorTopicId;
        if (installRes.installation?.adminPrivateChatId) {
          syncAdminChatId = installRes.installation.adminPrivateChatId;
          syncAdminTopicId = contact.adminTopicId;
          syncAdminPrefix = contact.adminTopicId
            ? "[Web 回复]"
            : `[Web 回复 → ${conversation.title}]`;
        }
      }
    }

    const nowIso = new Date().toISOString();
    const messageId = await recordMessage({
      db: auth.db,
      conversationId: conversation.id,
      direction: "outbound",
      sourceChannel: "web",
      senderType: "admin",
      senderId: installRes.installation?.adminTgUserId ?? "owner",
      senderName: "管理员 (Web)",
      bodyText: text,
      telegramChatId: conversation.externalChatId,
      telegramTopicId: targetTopicId,
      marksReplied: false, // Marked replied ONLY after actual delivery succeeds
      nowIso,
    });

    const jobPayload: DispatchJobPayload = {
      mode: "create",
      runtimeEpoch: installRes.installation?.runtimeEpoch ?? 1,
      targets: {
        primary: {
          targetKey: "primary",
          routeKey: "web.message_center",
          chatId: conversation.externalChatId,
          topicId: targetTopicId,
          text,
          parseMode: null,
          disableWebPagePreview: true,
        },
      },
      conversationMeta: {
        conversationId: conversation.id,
        markRepliedOnTargetKey:
          conversation.channelType === "telegram_private" ? "primary" : undefined,
        syncAdminChatId,
        syncAdminTopicId,
        syncAdminPrefix,
      },
    };

    const created = await createDeliveryJob({
      db: auth.db,
      serviceKey: "web_console",
      idempotencyKey: `web_reply:${messageId}`,
      botId: targetBotId,
      jobKind: "web_reply",
      messageId,
      payload: jobPayload as unknown as Record<string, unknown>,
      targets: [{ targetKey: "primary", targetType: "telegram_chat" }],
    });

    if (!created.ok) {
      return jsonErrorResponse(c, 409, "IDEMPOTENCY_CONFLICT", created.message, requestId);
    }

    await linkMessageDeliveryJob(auth.db, messageId, created.jobId);

    if (!installRes.installation?.automationPaused) {
      await processDeliveryOutbox({
        db: auth.db,
        env: c.env,
        executor: createGatewayTargetExecutor({
          db: auth.db,
          env: c.env,
          emailTransport: options?.emailTransport,
        }),
        transport: options?.transport,
        emailTransport: options?.emailTransport,
        limit: 5,
      });
    }

    const updatedMessages = await listMessagesForConversation({
      db: auth.db,
      conversationId: conversation.id,
      limit: 1,
    });

    return c.json(
      successEnvelope(
        {
          messageId,
          jobId: created.jobId,
          message: updatedMessages[0] ?? null,
        },
        requestId,
      ),
      200,
    );
  });

  app.patch("/api/v1/conversations/:id/retention", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    let body: { retentionDays?: number | null };
    try {
      body = (await c.req.json()) as { retentionDays?: number | null };
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    const raw = body.retentionDays;
    if (
      raw !== null &&
      (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 3650)
    ) {
      return jsonErrorResponse(
        c,
        400,
        "BAD_INPUT",
        "retentionDays 必须为 null（永久保留）或 1~3650 之间的整数天数。",
        requestId,
      );
    }

    const convId = c.req.param("id");
    const ok = await setConversationRetentionDays(auth.db, convId, raw);
    if (!ok) {
      return jsonErrorResponse(c, 404, "NOT_FOUND", "会话不存在。", requestId);
    }

    return c.json(
      successEnvelope({ id: convId, retentionDays: raw }, requestId),
      200,
    );
  });

  app.patch("/api/v1/messages/:id/retention", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    let body: { pinned?: boolean };
    try {
      body = (await c.req.json()) as { pinned?: boolean };
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }
    if (typeof body.pinned !== "boolean") {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "pinned 必须为布尔值。", requestId);
    }

    const ok = await setMessagePinnedRetention(
      auth.db,
      c.req.param("id"),
      body.pinned,
    );
    if (!ok) {
      return jsonErrorResponse(c, 404, "NOT_FOUND", "消息不存在。", requestId);
    }

    return c.json(
      successEnvelope({ id: c.req.param("id"), isPinnedRetention: body.pinned }, requestId),
      200,
    );
  });
}
