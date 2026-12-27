import { generateRandomHex } from "../../../domain/auth/crypto";
import type { BotRole, BotStatus } from "../../../shared/api";
import { prepareAuditStatement } from "../../db/audit";
import {
  getActiveBot,
  getBotById,
  listBots,
  registerBot,
  resolveBotCredentialsById,
  setBotStatus,
  updateBotConfiguration,
  updateBotIdentityMetadata,
} from "../../db/bots";
import { readInstallationState } from "../../db/installation";
import { upsertChatTarget, type ChatTargetType } from "../../db/routes";
import { isValidAutoDeleteHours } from "../../db/trackedMessages";
import type { NexBotHonoApp } from "../../http/app";
import { jsonErrorResponse, successEnvelope } from "../../http/errors";
import { TelegramApiClient } from "../../telegram/client";
import { requireAdminAuth } from "../auth";
import {
  executeGlobalBotSwitch,
  listBotSwitchLogs,
  runBotSwitchPrecheck,
} from "../botSwitch";
import type { AdminRouteOptions } from "./shared";

export function registerAdminBotsAndChatsRoutes(
  app: NexBotHonoApp,
  options?: AdminRouteOptions,
): void {
  // =========================================================================
  // 2. 机器人与全局手动切换 (/api/v1/bots/*)
  // =========================================================================

  app.get("/api/v1/bots", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c);
    if (!auth.ok) return auth.response;

    const [bots, switchLogs] = await Promise.all([
      listBots(auth.db),
      listBotSwitchLogs(auth.db, 20),
    ]);
    return c.json(successEnvelope({ bots, switchLogs }, requestId), 200);
  });

  app.post("/api/v1/bots", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    let body: {
      botKey?: string;
      displayName?: string;
      role?: BotRole;
      botToken?: string;
      webhookSecret?: string;
      activate?: boolean;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    try {
      const role = body.role ?? "primary";
      let resolvedBotKey = body.botKey?.trim().toLowerCase() ?? "";
      if (!resolvedBotKey) {
        const existingBots = await listBots(auth.db);
        const usedKeys = new Set(existingBots.map((b) => b.botKey));
        if (role === "primary" && !usedKeys.has("main")) {
          resolvedBotKey = "main";
        } else if (role === "backup" && !usedKeys.has("backup")) {
          resolvedBotKey = "backup";
        } else {
          resolvedBotKey = `bot_${generateRandomHex(3)}`;
        }
      }
      const created = await registerBot({
        db: auth.db,
        env: c.env,
        botKey: resolvedBotKey,
        displayName: body.displayName ?? "",
        role,
        botToken: body.botToken ?? "",
        webhookSecret: body.webhookSecret,
        activate: Boolean(body.activate),
        requestId,
      });
      return c.json(successEnvelope({ bot: created }, requestId), 201);
    } catch (err) {
      return jsonErrorResponse(
        c,
        400,
        "BAD_INPUT",
        err instanceof Error ? err.message : "登记机器人失败。",
        requestId,
      );
    }
  });

  app.patch("/api/v1/bots/:botId", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    let body: {
      botKey?: string;
      displayName?: string;
      role?: BotRole;
      botToken?: string;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    try {
      const updated = await updateBotConfiguration({
        db: auth.db,
        env: c.env,
        botId: c.req.param("botId"),
        botKey: body.botKey,
        displayName: body.displayName,
        role: body.role,
        botToken: body.botToken,
        requestId,
      });
      return c.json(successEnvelope({ bot: updated }, requestId), 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "更新机器人失败。";
      const status = msg.includes("不存在") ? 404 : msg.includes("已被") ? 409 : 400;
      return jsonErrorResponse(
        c,
        status,
        status === 404 ? "NOT_FOUND" : status === 409 ? "CONFLICT" : "BAD_INPUT",
        msg,
        requestId,
      );
    }
  });

  app.post("/api/v1/bots/:botId/probe", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    const botId = c.req.param("botId");
    const creds = await resolveBotCredentialsById(auth.db, c.env, botId);
    if (!creds) {
      return jsonErrorResponse(c, 404, "NOT_FOUND", "机器人不存在或凭据不可解密。", requestId);
    }

    let body: { registerWebhook?: boolean; publicOrigin?: string } = {};
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      // optional body
    }

    const client = new TelegramApiClient({
      botToken: creds.botToken,
      baseUrl: c.env.TELEGRAM_API_BASE_URL,
      transport: options?.transport,
    });

    const meRes = await client.getMe();
    if (!meRes.ok) {
      return jsonErrorResponse(
        c,
        422,
        "TELEGRAM_API_ERROR",
        `getMe() 探测失败：${meRes.description}`,
        requestId,
      );
    }

    let webhookUrl: string | null = creds.bot.webhookUrl;
    let webhookVerifiedAt: string | null = creds.bot.webhookVerifiedAt;

    if (body.registerWebhook) {
      const origin =
        body.publicOrigin?.trim().replace(/\/+$/, "") ||
        new URL(c.req.url).origin;
      const targetWebhookUrl = `${origin}/telegram/webhook/${creds.bot.botKey}`;
      const setRes = await client.setWebhook({
        url: targetWebhookUrl,
        secretToken: creds.webhookSecret,
      });
      if (!setRes.ok) {
        return jsonErrorResponse(
          c,
          422,
          "TELEGRAM_API_ERROR",
          `setWebhook() 失败：${setRes.description}`,
          requestId,
        );
      }
      webhookUrl = targetWebhookUrl;
      webhookVerifiedAt = new Date().toISOString();
    }

    await updateBotIdentityMetadata({
      db: auth.db,
      botId,
      tgBotId: String(meRes.result.id),
      tgUsername: meRes.result.username ?? null,
      hasTopicsEnabled: Boolean(meRes.result.has_topics_enabled),
      webhookUrl,
      webhookVerifiedAt,
    });

    const updated = await getBotById(auth.db, botId);
    return c.json(
      successEnvelope(
        {
          bot: updated,
          hasTopicsEnabled: Boolean(meRes.result.has_topics_enabled),
          webhookRegistered: Boolean(body.registerWebhook),
        },
        requestId,
      ),
      200,
    );
  });

  app.post("/api/v1/bots/:botId/status", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    let body: { status?: BotStatus };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    if (body.status === "active") {
      return jsonErrorResponse(
        c,
        400,
        "BAD_INPUT",
        "激活主用机器人请使用「切换为主用」预检流程，不允许直接变更状态为 active。",
        requestId,
      );
    }

    if (body.status !== "standby" && body.status !== "disabled") {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的机器人状态。", requestId);
    }

    try {
      const updated = await setBotStatus({
        db: auth.db,
        botId: c.req.param("botId"),
        status: body.status,
        requestId,
      });
      return c.json(successEnvelope({ bot: updated }, requestId), 200);
    } catch (err) {
      return jsonErrorResponse(
        c,
        404,
        "NOT_FOUND",
        err instanceof Error ? err.message : "更新机器人状态失败。",
        requestId,
      );
    }
  });

  app.post("/api/v1/bots/:botId/switch/precheck", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c);
    if (!auth.ok) return auth.response;

    const res = await runBotSwitchPrecheck({
      db: auth.db,
      env: c.env,
      targetBotId: c.req.param("botId"),
      transport: options?.transport,
    });

    if (!res.ok) {
      return jsonErrorResponse(
        c,
        res.code === "NOT_FOUND" ? 404 : 409,
        res.code,
        res.message,
        requestId,
      );
    }
    return c.json(successEnvelope(res.data, requestId), 200);
  });

  app.post("/api/v1/bots/:botId/switch/execute", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    let body: { isRollback?: boolean; note?: string } = {};
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      // optional
    }

    const res = await executeGlobalBotSwitch({
      db: auth.db,
      env: c.env,
      targetBotId: c.req.param("botId"),
      isRollback: Boolean(body.isRollback),
      note: body.note,
      requestId,
      transport: options?.transport,
    });

    if (!res.ok) {
      const status =
        res.code === "NOT_FOUND" ? 404 : res.code === "CONFLICT" ? 409 : 422;
      return jsonErrorResponse(
        c,
        status,
        res.code === "PRECHECK_FAILED" ? "CONFLICT" : res.code,
        res.message,
        requestId,
      );
    }

    return c.json(
      successEnvelope(
        { switchLogId: res.switchLogId, precheck: res.precheck },
        requestId,
      ),
      200,
    );
  });

  // =========================================================================
  // 3. 会话与话题 (/api/v1/chats/*)
  // =========================================================================

  app.get("/api/v1/chats", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c);
    if (!auth.ok) return auth.response;

    const chatType = c.req.query("chatType")?.trim();
    const baseQuery = `SELECT
         ct.*,
         CASE WHEN pc.id IS NOT NULL THEN 'visitor_contact' ELSE 'business' END AS source,
         pc.visitor_display_name AS visitor_display_name
       FROM chat_targets ct
       LEFT JOIN private_contacts pc
         ON pc.bot_id = ct.bot_id
        AND ct.topic_id IS NOT NULL
        AND pc.admin_topic_id = ct.topic_id`;
    const rows = chatType
      ? await auth.db
          .prepare(`${baseQuery} WHERE ct.chat_type = ? ORDER BY ct.last_seen_at DESC LIMIT 200`)
          .bind(chatType)
          .all<Record<string, unknown>>()
      : await auth.db
          .prepare(`${baseQuery} ORDER BY ct.last_seen_at DESC LIMIT 200`)
          .all<Record<string, unknown>>();

    return c.json(successEnvelope({ chats: rows.results }, requestId), 200);
  });

  app.post("/api/v1/chats", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    let body: {
      botId?: string;
      chatId?: string;
      topicId?: string | null;
      chatType?: ChatTargetType;
      title?: string;
      topicTitle?: string;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    const activeBot = body.botId
      ? await getBotById(auth.db, body.botId)
      : await getActiveBot(auth.db);
    if (!activeBot) {
      return jsonErrorResponse(c, 503, "BOT_NOT_CONFIGURED", "未找到可用机器人。", requestId);
    }
    if (!body.chatId?.trim()) {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "chatId 必填。", requestId);
    }

    const saved = await upsertChatTarget({
      db: auth.db,
      botId: activeBot.id,
      chatId: body.chatId.trim(),
      topicId: body.topicId?.trim() || null,
      chatType: body.chatType ?? "channel",
      title: body.title ?? "",
      topicTitle: body.topicTitle ?? "",
    });
    return c.json(successEnvelope({ chat: saved }, requestId), 201);
  });

  app.post("/api/v1/chats/topics", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    let body: { name?: string };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    const name = body.name?.trim() ?? "";
    if (!name || name.length > 128) {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "话题名称须为 1–128 字符。", requestId);
    }

    const [installRes, activeBot] = await Promise.all([
      readInstallationState(auth.db),
      getActiveBot(auth.db),
    ]);
    if (!activeBot) {
      return jsonErrorResponse(c, 503, "BOT_NOT_CONFIGURED", "当前无生效主机器人。", requestId);
    }
    const adminChatId = installRes.installation?.adminPrivateChatId;
    if (!adminChatId) {
      return jsonErrorResponse(c, 422, "ROUTE_NOT_READY", "请先在「系统设置」绑定管理员私聊。", requestId);
    }

    const creds = await resolveBotCredentialsById(auth.db, c.env, activeBot.id);
    if (!creds) {
      return jsonErrorResponse(c, 503, "BOT_NOT_CONFIGURED", "主机器人凭据不可用。", requestId);
    }

    const client = new TelegramApiClient({
      botToken: creds.botToken,
      baseUrl: c.env.TELEGRAM_API_BASE_URL,
      transport: options?.transport,
    });
    const created = await client.createForumTopic({ chatId: adminChatId, name });
    if (!created.ok) {
      const desc = created.description || "";
      const isNotForum = /not a forum|topics?_not_enabled|forum/i.test(desc);
      return jsonErrorResponse(
        c,
        422,
        "TELEGRAM_API_ERROR",
        isNotForum
          ? "当前机器人尚未在 @BotFather 开启私聊话题模式（Threaded Mode）。请前往 Telegram @BotFather → /mybots → 选中机器人 → Bot Settings 开启 Threaded Mode，再回到「机器人」点击「连通探测」后重试。"
          : `创建私聊话题失败：${desc}`,
        requestId,
      );
    }

    const saved = await upsertChatTarget({
      db: auth.db,
      botId: activeBot.id,
      chatId: adminChatId,
      topicId: String(created.result.message_thread_id),
      chatType: "private_topic",
      title: "管理员私聊",
      topicTitle: created.result.name,
    });
    return c.json(successEnvelope({ chat: saved }, requestId), 201);
  });

  app.patch("/api/v1/chats/:id", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    const chatIdParam = c.req.param("id");
    const existing = await auth.db
      .prepare(
        `SELECT id, bot_id, chat_id, topic_id, chat_type, title, topic_title, auto_delete_hours
         FROM chat_targets WHERE id = ? LIMIT 1`,
      )
      .bind(chatIdParam)
      .first<{
        id: string;
        bot_id: string;
        chat_id: string;
        topic_id: string | null;
        chat_type: ChatTargetType;
        title: string;
        topic_title: string;
        auto_delete_hours: number | null;
      }>();

    if (!existing) {
      return jsonErrorResponse(c, 404, "NOT_FOUND", "收发位置不存在。", requestId);
    }

    let body: {
      chatId?: string;
      topicId?: string | null;
      chatType?: ChatTargetType;
      title?: string;
      topicTitle?: string;
      autoDeleteHours?: number | null;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    const nextChatId =
      body.chatId !== undefined ? body.chatId.trim() : existing.chat_id;
    if (!nextChatId) {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "会话编号（Chat ID）不能为空。", requestId);
    }
    const nextTopicId =
      body.topicId !== undefined
        ? body.topicId?.trim() || null
        : existing.topic_id;
    const nextTopicKey = nextTopicId ?? "";
    const allowedTypes: ChatTargetType[] = [
      "private",
      "private_topic",
      "group",
      "supergroup",
      "channel",
    ];
    const nextChatType: ChatTargetType =
      body.chatType && allowedTypes.includes(body.chatType)
        ? body.chatType
        : existing.chat_type;
    const nextTitle =
      body.title !== undefined ? body.title.trim().slice(0, 128) : existing.title;
    const nextTopicTitle =
      body.topicTitle !== undefined
        ? body.topicTitle.trim().slice(0, 128)
        : existing.topic_title;

    let nextAutoDeleteHours = existing.auto_delete_hours ?? null;
    if (body.autoDeleteHours !== undefined) {
      if (!isValidAutoDeleteHours(body.autoDeleteHours)) {
        return jsonErrorResponse(
          c,
          400,
          "BAD_INPUT",
          "自动清理仅支持永久（null）或 6、24、47 小时。",
          requestId,
        );
      }
      if (body.autoDeleteHours !== null && existing.topic_id) {
        const isVisitorTopic = await auth.db
          .prepare(
            `SELECT 1 AS hit FROM private_contacts
             WHERE bot_id = ? AND admin_topic_id = ? LIMIT 1`,
          )
          .bind(existing.bot_id, existing.topic_id)
          .first<{ hit: number }>();
        if (isVisitorTopic) {
          return jsonErrorResponse(
            c,
            400,
            "BAD_INPUT",
            "访客私信话题不支持设置自动清理。",
            requestId,
          );
        }
      }
      nextAutoDeleteHours = body.autoDeleteHours;
    }

    const coordsChanged =
      nextChatId !== existing.chat_id || nextTopicId !== existing.topic_id;
    if (coordsChanged) {
      const dup = await auth.db
        .prepare(
          `SELECT id FROM chat_targets
           WHERE bot_id = ? AND chat_id = ? AND topic_key = ? AND id <> ? LIMIT 1`,
        )
        .bind(existing.bot_id, nextChatId, nextTopicKey, chatIdParam)
        .first<{ id: string }>();
      if (dup) {
        return jsonErrorResponse(
          c,
          409,
          "CONFLICT",
          "已存在相同会话编号与话题编号的收发位置。",
          requestId,
        );
      }
    }

    // Two-way topic rename (Admin -> Telegram): call editForumTopic BEFORE updating DB
    if (
      nextTopicId &&
      nextTopicTitle &&
      nextTopicTitle !== existing.topic_title
    ) {
      const creds = await resolveBotCredentialsById(
        auth.db,
        c.env,
        existing.bot_id,
      );
      if (!creds) {
        return jsonErrorResponse(
          c,
          503,
          "BOT_NOT_CONFIGURED",
          "所属机器人凭据不可用，无法同步修改 Telegram 话题名称。",
          requestId,
        );
      }
      const client = new TelegramApiClient({
        botToken: creds.botToken,
        baseUrl: c.env.TELEGRAM_API_BASE_URL,
        transport: options?.transport,
      });
      const renameRes = await client.editForumTopic({
        chatId: nextChatId,
        topicId: nextTopicId,
        name: nextTopicTitle,
      });
      if (!renameRes.ok) {
        return jsonErrorResponse(
          c,
          422,
          "TELEGRAM_API_ERROR",
          `同步修改 Telegram 话题名称失败：${renameRes.description}`,
          requestId,
        );
      }
    }

    const nowIso = new Date().toISOString();
    const stmts: D1PreparedStatement[] = [
      auth.db
        .prepare(
          `UPDATE chat_targets
           SET chat_id = ?,
               topic_id = ?,
               topic_key = ?,
               chat_type = ?,
               title = ?,
               topic_title = ?,
               auto_delete_hours = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .bind(
          nextChatId,
          nextTopicId,
          nextTopicKey,
          nextChatType,
          nextTitle,
          nextTopicTitle,
          nextAutoDeleteHours,
          nowIso,
          chatIdParam,
        ),
    ];

    // If auto_delete_hours is switched back to permanent (null), clear pending tracked deletions
    if (body.autoDeleteHours === null) {
      stmts.push(
        auth.db
          .prepare(
            `DELETE FROM tracked_messages
             WHERE bot_id = ? AND chat_id = ? AND topic_key = ?`,
          )
          .bind(existing.bot_id, nextChatId, nextTopicKey),
      );
    }

    // Keep bound routes in sync when chatId/topicId is edited
    if (coordsChanged) {
      if (existing.topic_id) {
        stmts.push(
          auth.db
            .prepare(
              `UPDATE routes
               SET target_chat_id = ?, target_topic_id = ?, updated_at = ?
               WHERE target_chat_id = ? AND target_topic_id = ?`,
            )
            .bind(nextChatId, nextTopicId, nowIso, existing.chat_id, existing.topic_id),
        );
      } else {
        stmts.push(
          auth.db
            .prepare(
              `UPDATE routes
               SET target_chat_id = ?, target_topic_id = ?, updated_at = ?
               WHERE target_chat_id = ? AND target_topic_id IS NULL`,
            )
            .bind(nextChatId, nextTopicId, nowIso, existing.chat_id),
        );
      }
    }

    stmts.push(
      prepareAuditStatement(auth.db, {
        actor: "owner",
        action: "chat.update",
        entityType: "chat_target",
        entityId: chatIdParam,
        summary: `更新收发位置：${nextTopicTitle || nextTitle || nextChatId}`,
        requestId,
        createdAt: nowIso,
      }),
    );

    await auth.db.batch(stmts);

    return c.json(
      successEnvelope(
        {
          updated: true,
          chatId: nextChatId,
          topicId: nextTopicId,
          chatType: nextChatType,
          title: nextTitle,
          topicTitle: nextTopicTitle,
          autoDeleteHours: nextAutoDeleteHours,
        },
        requestId,
      ),
      200,
    );
  });

  app.delete("/api/v1/chats/:id", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    const chatIdParam = c.req.param("id");
    const chatRow = await auth.db
      .prepare(`SELECT id, chat_id, topic_id FROM chat_targets WHERE id = ? LIMIT 1`)
      .bind(chatIdParam)
      .first<{ id: string; chat_id: string; topic_id: string | null }>();

    if (!chatRow) {
      return jsonErrorResponse(c, 404, "NOT_FOUND", "收发位置不存在。", requestId);
    }

    // UX-01 Defect #5: Block deleting a chat target still referenced by any route
    const refs = chatRow.topic_id
      ? await auth.db
          .prepare(
            `SELECT id, route_key, service_key FROM routes
             WHERE target_chat_id = ? AND target_topic_id = ?`,
          )
          .bind(chatRow.chat_id, chatRow.topic_id)
          .all<{ id: string; route_key: string; service_key: string }>()
      : await auth.db
          .prepare(
            `SELECT id, route_key, service_key FROM routes
             WHERE target_chat_id = ?`,
          )
          .bind(chatRow.chat_id)
          .all<{ id: string; route_key: string; service_key: string }>();

    if (refs.results.length > 0) {
      const refList = refs.results.map((r) => r.route_key).join("、");
      return c.json(
        {
          ok: false,
          error: {
            code: "CONFLICT",
            message: `该收发位置正被以下消息去向引用，请先解绑后再删除：${refList}`,
            retryable: false,
            requestId,
            referencingRoutes: refs.results.map((r) => ({
              id: r.id,
              routeKey: r.route_key,
              serviceKey: r.service_key,
            })),
          },
        },
        409,
      );
    }

    await auth.db
      .prepare(`DELETE FROM chat_targets WHERE id = ?`)
      .bind(chatIdParam)
      .run();
    return c.json(successEnvelope({ deleted: true }, requestId), 200);
  });

}
