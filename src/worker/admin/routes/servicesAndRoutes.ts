import { generateRandomHex, sha256Hex } from "../../../domain/auth/crypto";
import {
  getCatalogForService,
  matchCatalogTemplate,
} from "../../../shared/appCatalog";
import { prepareAuditStatement } from "../../db/audit";
import { getActiveBot, resolveBotCredentialsById } from "../../db/bots";
import { readInstallationState } from "../../db/installation";
import {
  createRoute,
  validateRouteConfiguration,
  type RouteAccessPolicy,
  type RouteDirection,
} from "../../db/routes";
import {
  getServiceByKey,
  registerService,
  type ServiceKind,
} from "../../db/services";
import { trackMessagesIfConfigured } from "../../db/trackedMessages";
import type { NexBotHonoApp } from "../../http/app";
import { jsonErrorResponse, successEnvelope } from "../../http/errors";
import { TelegramApiClient } from "../../telegram/client";
import { requireAdminAuth } from "../auth";
import type { AdminRouteOptions } from "./shared";

export function registerAdminServicesAndRoutes(
  app: NexBotHonoApp,
  options?: AdminRouteOptions,
): void {
  // =========================================================================
  // 4. 服务接入 (/api/v1/services/*)
  // =========================================================================

  app.get("/api/v1/services", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c);
    if (!auth.ok) return auth.response;

    const [rows, routeRows] = await Promise.all([
      auth.db
        .prepare(
          `SELECT id, service_key, display_name, kind, binding_name, endpoint_url,
                  allowed_actions_json, allowed_route_keys_json, is_enabled, created_at, updated_at
           FROM services ORDER BY created_at ASC`,
        )
        .all<{
          id: string;
          service_key: string;
          display_name: string;
          kind: ServiceKind;
          binding_name: string | null;
          endpoint_url: string | null;
          allowed_actions_json: string;
          allowed_route_keys_json: string;
          is_enabled: number;
          created_at: string;
          updated_at: string;
        }>(),
      auth.db
        .prepare(
          `SELECT service_key, route_key, target_chat_id, is_enabled FROM routes`,
        )
        .all<{
          service_key: string;
          route_key: string;
          target_chat_id: string | null;
          is_enabled: number;
        }>(),
    ]);

    const routesByService = new Map<
      string,
      Array<{ route_key: string; target_chat_id: string | null; is_enabled: number }>
    >();
    for (const rt of routeRows.results) {
      const list = routesByService.get(rt.service_key) ?? [];
      list.push(rt);
      routesByService.set(rt.service_key, list);
    }

    return c.json(
      successEnvelope(
        {
          services: rows.results.map((r) => {
            const svcRoutes = routesByService.get(r.service_key) ?? [];
            const catalog = getCatalogForService(r.service_key);
            const requiredSlots = catalog.filter((t) => t.required && !t.repeatable);
            const missingRequired = requiredSlots.filter(
              (slot) =>
                !svcRoutes.some(
                  (rt) =>
                    rt.route_key === slot.routeKey &&
                    rt.is_enabled === 1 &&
                    Boolean(rt.target_chat_id),
                ),
            ).length;
            const boundCount = svcRoutes.filter(
              (rt) => rt.is_enabled === 1 && Boolean(rt.target_chat_id),
            ).length;
            const status =
              r.is_enabled !== 1
                ? "disabled"
                : missingRequired > 0 || (requiredSlots.length === 0 && boundCount === 0)
                  ? "incomplete"
                  : "ready";

            return {
              id: r.id,
              serviceKey: r.service_key,
              displayName: r.display_name,
              kind: r.kind,
              bindingName: r.binding_name,
              endpointUrl: r.endpoint_url,
              allowedActions: JSON.parse(r.allowed_actions_json) as string[],
              allowedRouteKeys: JSON.parse(r.allowed_route_keys_json) as string[],
              isEnabled: r.is_enabled === 1,
              bindingSummary: {
                boundCount,
                requiredCount: requiredSlots.length,
                missingRequired,
                status,
              },
              createdAt: r.created_at,
              updatedAt: r.updated_at,
            };
          }),
        },
        requestId,
      ),
      200,
    );
  });

  app.post("/api/v1/services", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    let body: {
      serviceKey?: string;
      displayName?: string;
      kind?: ServiceKind;
      bindingName?: string | null;
      endpointUrl?: string | null;
      allowedActions?: string[];
      allowedRouteKeys?: string[];
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    try {
      const resolvedServiceKey =
        body.serviceKey?.trim().toLowerCase() || `app_${generateRandomHex(4)}`;
      const created = await registerService({
        db: auth.db,
        env: c.env,
        serviceKey: resolvedServiceKey,
        displayName: body.displayName ?? "",
        kind: body.kind ?? "http",
        bindingName: body.bindingName ?? null,
        endpointUrl: body.endpointUrl ?? null,
        allowedActions: body.allowedActions ?? [
          "send",
          "edit",
          "pin",
          "media_read",
          "media_write",
          "callback_handle",
        ],
        allowedRouteKeys: body.allowedRouteKeys ?? ["*"],
        requestId,
      });

      return c.json(
        successEnvelope(
          {
            service: {
              id: created.service.id,
              serviceKey: created.service.serviceKey,
              displayName: created.service.displayName,
              kind: created.service.kind,
              bindingName: created.service.bindingName,
              endpointUrl: created.service.endpointUrl,
              allowedActions: created.service.allowedActions,
              allowedRouteKeys: created.service.allowedRouteKeys,
              isEnabled: created.service.isEnabled,
            },
            // Plaintext secrets returned ONCE upon creation
            apiToken: created.apiToken,
            callbackSecret: created.callbackSecret,
          },
          requestId,
        ),
        201,
      );
    } catch (err) {
      return jsonErrorResponse(
        c,
        400,
        "BAD_INPUT",
        err instanceof Error ? err.message : "登记服务失败。",
        requestId,
      );
    }
  });

  app.patch("/api/v1/services/:serviceKey", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    const existing = await getServiceByKey(auth.db, c.req.param("serviceKey"));
    if (!existing) {
      return jsonErrorResponse(c, 404, "NOT_FOUND", "服务不存在。", requestId);
    }

    let body: {
      displayName?: string;
      endpointUrl?: string | null;
      bindingName?: string | null;
      allowedActions?: string[];
      allowedRouteKeys?: string[];
      isEnabled?: boolean;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    const nowIso = new Date().toISOString();
    await auth.db.batch([
      auth.db
        .prepare(
          `UPDATE services
           SET display_name = ?,
               endpoint_url = ?,
               binding_name = ?,
               allowed_actions_json = ?,
               allowed_route_keys_json = ?,
               is_enabled = ?,
               updated_at = ?
           WHERE service_key = ?`,
        )
        .bind(
          body.displayName?.trim() || existing.displayName,
          body.endpointUrl !== undefined ? body.endpointUrl : existing.endpointUrl,
          body.bindingName !== undefined ? body.bindingName : existing.bindingName,
          JSON.stringify(body.allowedActions ?? existing.allowedActions),
          JSON.stringify(body.allowedRouteKeys ?? existing.allowedRouteKeys),
          body.isEnabled !== undefined ? (body.isEnabled ? 1 : 0) : existing.isEnabled ? 1 : 0,
          nowIso,
          existing.serviceKey,
        ),
      prepareAuditStatement(auth.db, {
        actor: "owner",
        action: "service.update",
        entityType: "service",
        entityId: existing.id,
        summary: `更新服务 ${existing.serviceKey} 配置`,
        requestId,
        createdAt: nowIso,
      }),
    ]);

    return c.json(successEnvelope({ updated: true }, requestId), 200);
  });

  app.post("/api/v1/services/:serviceKey/rotate-token", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    const existing = await getServiceByKey(auth.db, c.req.param("serviceKey"));
    if (!existing) {
      return jsonErrorResponse(c, 404, "NOT_FOUND", "服务不存在。", requestId);
    }

    const newToken = `nxb_svc_${generateRandomHex(24)}`;
    const hash = await sha256Hex(newToken);
    const nowIso = new Date().toISOString();

    await auth.db.batch([
      auth.db
        .prepare(`UPDATE services SET api_token_hash = ?, updated_at = ? WHERE service_key = ?`)
        .bind(hash, nowIso, existing.serviceKey),
      prepareAuditStatement(auth.db, {
        actor: "owner",
        action: "service.rotate_token",
        entityType: "service",
        entityId: existing.id,
        summary: `轮换服务 ${existing.serviceKey} 接入令牌`,
        requestId,
        createdAt: nowIso,
      }),
    ]);

    return c.json(successEnvelope({ apiToken: newToken }, requestId), 200);
  });

  app.delete("/api/v1/services/:serviceKey", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    const existing = await getServiceByKey(auth.db, c.req.param("serviceKey"));
    if (!existing) {
      return jsonErrorResponse(c, 404, "NOT_FOUND", "应用不存在。", requestId);
    }

    if (existing.kind === "builtin") {
      return jsonErrorResponse(
        c,
        400,
        "BAD_INPUT",
        "内置模块不允许删除，仅支持停用。",
        requestId,
      );
    }

    const routeCountRow = await auth.db
      .prepare(`SELECT COUNT(*) AS cnt FROM routes WHERE service_key = ?`)
      .bind(existing.serviceKey)
      .first<{ cnt: number }>();
    const removedRoutesCount = routeCountRow?.cnt ?? 0;
    const nowIso = new Date().toISOString();

    await auth.db.batch([
      auth.db
        .prepare(`DELETE FROM routes WHERE service_key = ?`)
        .bind(existing.serviceKey),
      auth.db
        .prepare(`DELETE FROM callback_tokens WHERE service_key = ?`)
        .bind(existing.serviceKey),
      auth.db
        .prepare(`DELETE FROM services WHERE service_key = ?`)
        .bind(existing.serviceKey),
      prepareAuditStatement(auth.db, {
        actor: "owner",
        action: "service.delete",
        entityType: "service",
        entityId: existing.id,
        summary: `删除应用 ${existing.displayName}（${existing.serviceKey}），同步清理 ${removedRoutesCount} 条消息去向及旧按钮令牌`,
        requestId,
        createdAt: nowIso,
      }),
    ]);

    return c.json(
      successEnvelope(
        {
          deleted: true,
          serviceKey: existing.serviceKey,
          removedRoutesCount,
        },
        requestId,
      ),
      200,
    );
  });

  // =========================================================================
  // 4.5 应用用途绑定 (/api/v1/apps/:serviceKey/bindings*)
  // =========================================================================

  app.get("/api/v1/apps/:serviceKey/bindings", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c);
    if (!auth.ok) return auth.response;

    const serviceKey = c.req.param("serviceKey");
    const svc = await getServiceByKey(auth.db, serviceKey);
    if (!svc) {
      return jsonErrorResponse(c, 404, "NOT_FOUND", "应用不存在。", requestId);
    }

    const rows = await auth.db
      .prepare(
        `SELECT * FROM routes WHERE service_key = ? ORDER BY priority ASC, created_at ASC`,
      )
      .bind(serviceKey)
      .all<{
        id: string;
        route_key: string;
        service_key: string;
        direction: RouteDirection;
        target_chat_id: string | null;
        target_topic_id: string | null;
        command_patterns_json: string;
        access_policy: RouteAccessPolicy;
        allowlist_tg_ids_json: string;
        priority: number;
        is_enabled: number;
        created_at: string;
        updated_at: string;
      }>();

    const templates = getCatalogForService(serviceKey);
    const hasCallbackChannel =
      svc.kind === "builtin" ||
      Boolean(svc.endpointUrl?.trim()) ||
      Boolean(svc.bindingName?.trim());

    const bindings = rows.results.map((r) => {
      const tpl = matchCatalogTemplate(serviceKey, r.route_key);
      const hasLocation = Boolean(r.target_chat_id);
      const callbackReady = tpl?.requiresCallbackEndpoint ? hasCallbackChannel : true;
      return {
        id: r.id,
        routeKey: r.route_key,
        serviceKey: r.service_key,
        direction: r.direction,
        targetChatId: r.target_chat_id,
        targetTopicId: r.target_topic_id,
        commandPatterns: JSON.parse(r.command_patterns_json) as string[],
        accessPolicy: r.access_policy,
        allowlistTgIds: JSON.parse(r.allowlist_tg_ids_json) as string[],
        priority: r.priority,
        isEnabled: r.is_enabled === 1,
        matchedTemplateKey: tpl?.routeKey ?? null,
        isCustom: !tpl,
        ready: r.is_enabled === 1 && hasLocation && callbackReady,
        callbackMissing: Boolean(tpl?.requiresCallbackEndpoint && !hasCallbackChannel),
      };
    });

    const requiredSlots = templates.filter((t) => t.required && !t.repeatable);
    const missingRequired = requiredSlots.filter(
      (slot) => !bindings.some((b) => b.routeKey === slot.routeKey && b.ready),
    ).length;

    return c.json(
      successEnvelope(
        {
          service: {
            serviceKey: svc.serviceKey,
            displayName: svc.displayName,
            kind: svc.kind,
            endpointUrl: svc.endpointUrl,
            bindingName: svc.bindingName,
            isEnabled: svc.isEnabled,
            allowedRouteKeys: svc.allowedRouteKeys,
            hasCallbackChannel,
          },
          templates,
          bindings,
          summary: {
            boundCount: bindings.filter((b) => b.ready).length,
            requiredCount: requiredSlots.length,
            missingRequired,
            status: !svc.isEnabled
              ? "disabled"
              : missingRequired > 0
                ? "incomplete"
                : "ready",
          },
        },
        requestId,
      ),
      200,
    );
  });

  app.put("/api/v1/apps/:serviceKey/bindings/:routeKey", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    const serviceKey = c.req.param("serviceKey");
    const routeKey = decodeURIComponent(c.req.param("routeKey")).trim();
    const svc = await getServiceByKey(auth.db, serviceKey);
    if (!svc) {
      return jsonErrorResponse(c, 404, "NOT_FOUND", "应用不存在。", requestId);
    }

    let body: {
      targetChatId?: string | null;
      targetTopicId?: string | null;
      direction?: RouteDirection;
      accessPolicy?: RouteAccessPolicy;
      commandPatterns?: string[];
      allowlistTgIds?: string[];
      priority?: number;
      isEnabled?: boolean;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    const existingRoute = await auth.db
      .prepare(`SELECT * FROM routes WHERE route_key = ? LIMIT 1`)
      .bind(routeKey)
      .first<Record<string, unknown>>();

    if (existingRoute && String(existingRoute.service_key) !== serviceKey) {
      return jsonErrorResponse(
        c,
        409,
        "CONFLICT",
        `用途标识 ${routeKey} 已被其他应用（${String(existingRoute.service_key)}）绑定，不能重复占用。`,
        requestId,
      );
    }

    const tpl = matchCatalogTemplate(serviceKey, routeKey);
    const nextDirection: RouteDirection =
      body.direction ??
      (existingRoute?.direction as RouteDirection | undefined) ??
      tpl?.direction ??
      "outbound";
    const nextPolicy: RouteAccessPolicy =
      body.accessPolicy ??
      (existingRoute?.access_policy as RouteAccessPolicy | undefined) ??
      tpl?.defaultAccessPolicy ??
      "admin_only";
    const nextTargetChatId =
      body.targetChatId !== undefined
        ? body.targetChatId?.trim() || null
        : ((existingRoute?.target_chat_id as string | null | undefined) ?? null);
    const nextTargetTopicId =
      body.targetTopicId !== undefined
        ? body.targetTopicId?.trim() || null
        : ((existingRoute?.target_topic_id as string | null | undefined) ?? null);
    const nextCommands =
      body.commandPatterns !== undefined
        ? body.commandPatterns
            .map((p) => p.trim().toLowerCase().replace(/^\//, ""))
            .filter(Boolean)
        : existingRoute
          ? (JSON.parse(String(existingRoute.command_patterns_json ?? "[]")) as string[])
          : (tpl?.defaultCommands ?? []);
    const nextAllowlist =
      body.allowlistTgIds !== undefined
        ? body.allowlistTgIds.map((x) => x.trim()).filter(Boolean)
        : existingRoute
          ? (JSON.parse(String(existingRoute.allowlist_tg_ids_json ?? "[]")) as string[])
          : [];
    const nextPriority =
      body.priority ?? (existingRoute ? Number(existingRoute.priority) : 100);
    const nextEnabled =
      body.isEnabled !== undefined
        ? body.isEnabled
        : existingRoute
          ? Number(existingRoute.is_enabled) === 1
          : true;

    const validation = await validateRouteConfiguration({
      db: auth.db,
      serviceKey,
      direction: nextDirection,
      targetChatId: nextTargetChatId,
      commandPatterns: nextCommands,
    });
    if (!validation.ok) {
      return jsonErrorResponse(c, 400, "BAD_INPUT", validation.message, requestId);
    }

    const nowIso = new Date().toISOString();
    let routeId: string;
    if (existingRoute) {
      routeId = String(existingRoute.id);
      await auth.db
        .prepare(
          `UPDATE routes
           SET direction = ?,
               target_chat_id = ?,
               target_topic_id = ?,
               command_patterns_json = ?,
               access_policy = ?,
               allowlist_tg_ids_json = ?,
               priority = ?,
               is_enabled = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .bind(
          nextDirection,
          nextTargetChatId,
          nextTargetTopicId,
          JSON.stringify(nextCommands),
          nextPolicy,
          JSON.stringify(nextAllowlist),
          nextPriority,
          nextEnabled ? 1 : 0,
          nowIso,
          routeId,
        )
        .run();
    } else {
      const created = await createRoute({
        db: auth.db,
        routeKey,
        serviceKey,
        direction: nextDirection,
        targetChatId: nextTargetChatId,
        targetTopicId: nextTargetTopicId,
        commandPatterns: nextCommands,
        accessPolicy: nextPolicy,
        allowlistTgIds: nextAllowlist,
        priority: nextPriority,
        requestId,
      });
      routeId = created.id;
    }

    // Automatically add routeKey to service.allowedRouteKeys if not covered
    const isCovered = svc.allowedRouteKeys.some((pattern) => {
      if (pattern === "*" || pattern === routeKey) return true;
      if (pattern.endsWith("*")) {
        return routeKey.startsWith(pattern.slice(0, -1));
      }
      return false;
    });
    let addedToAllowedRouteKeys = false;
    if (!isCovered) {
      const nextAllowed = [...svc.allowedRouteKeys, routeKey];
      await auth.db
        .prepare(
          `UPDATE services SET allowed_route_keys_json = ?, updated_at = ? WHERE service_key = ?`,
        )
        .bind(JSON.stringify(nextAllowed), nowIso, serviceKey)
        .run();
      addedToAllowedRouteKeys = true;
    }

    return c.json(
      successEnvelope(
        {
          id: routeId,
          routeKey,
          serviceKey,
          addedToAllowedRouteKeys,
        },
        requestId,
      ),
      200,
    );
  });

  app.delete("/api/v1/apps/:serviceKey/bindings/:routeKey", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    const serviceKey = c.req.param("serviceKey");
    const routeKey = decodeURIComponent(c.req.param("routeKey")).trim();

    const existing = await auth.db
      .prepare(`SELECT id FROM routes WHERE service_key = ? AND route_key = ? LIMIT 1`)
      .bind(serviceKey, routeKey)
      .first<{ id: string }>();

    if (!existing) {
      return jsonErrorResponse(c, 404, "NOT_FOUND", "该用途绑定不存在。", requestId);
    }

    await auth.db.prepare(`DELETE FROM routes WHERE id = ?`).bind(existing.id).run();
    return c.json(successEnvelope({ deleted: true, routeKey }, requestId), 200);
  });

  app.post("/api/v1/apps/:serviceKey/bindings/:routeKey/test", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    const serviceKey = c.req.param("serviceKey");
    const routeKey = decodeURIComponent(c.req.param("routeKey")).trim();

    const [svc, route] = await Promise.all([
      getServiceByKey(auth.db, serviceKey),
      auth.db
        .prepare(`SELECT * FROM routes WHERE service_key = ? AND route_key = ? LIMIT 1`)
        .bind(serviceKey, routeKey)
        .first<{
          id: string;
          direction: RouteDirection;
          target_chat_id: string | null;
          target_topic_id: string | null;
        }>(),
    ]);

    if (!svc) {
      return jsonErrorResponse(c, 404, "NOT_FOUND", "应用不存在。", requestId);
    }
    if (!route) {
      return jsonErrorResponse(c, 404, "NOT_FOUND", "请先保存该用途绑定后再测试。", requestId);
    }

    if (route.direction === "inbound") {
      const lastEvent = route.target_chat_id
        ? await auth.db
            .prepare(
              `SELECT created_at FROM inbound_events
               WHERE chat_id = ?
               ORDER BY created_at DESC LIMIT 1`,
            )
            .bind(route.target_chat_id)
            .first<{ created_at: string }>()
        : null;
      return c.json(
        successEnvelope(
          {
            mode: "inbound_check",
            lastReceivedAt: lastEvent?.created_at ?? null,
            message: lastEvent?.created_at
              ? `该位置最近一次收到消息时间：${lastEvent.created_at.slice(0, 19).replace("T", " ")} UTC。可在对应位置发一条测试消息验证。`
              : "该用途为接收类，暂未收到历史消息。请直接在已绑定的 Telegram 位置发一条消息测试。",
          },
          requestId,
        ),
        200,
      );
    }

    if (!route.target_chat_id) {
      return jsonErrorResponse(
        c,
        422,
        "ROUTE_NOT_READY",
        "该用途尚未绑定收发位置，请先选择位置并保存。",
        requestId,
      );
    }

    const activeBot = await getActiveBot(auth.db);
    if (!activeBot) {
      return jsonErrorResponse(c, 503, "BOT_NOT_CONFIGURED", "当前无主用机器人。", requestId);
    }
    const creds = await resolveBotCredentialsById(auth.db, c.env, activeBot.id);
    if (!creds) {
      return jsonErrorResponse(c, 503, "BOT_NOT_CONFIGURED", "主用机器人凭据不可用。", requestId);
    }

    const client = new TelegramApiClient({
      botToken: creds.botToken,
      baseUrl: c.env.TELEGRAM_API_BASE_URL,
      transport: options?.transport,
      onMessagesSent: async ({ chatId, topicId, messageIds }) => {
        await trackMessagesIfConfigured({
          db: auth.db,
          botId: activeBot.id,
          chatId,
          topicId,
          messageIds,
        });
      },
    });
    const sendRes = await client.sendMessage({
      chatId: route.target_chat_id,
      topicId: route.target_topic_id,
      text: `✅ NexBot 连通测试\n应用：${svc.displayName}\n用途：${routeKey}`,
      parseMode: null,
    });

    if (!sendRes.ok) {
      return jsonErrorResponse(
        c,
        422,
        "TELEGRAM_API_ERROR",
        `测试消息发送失败：${sendRes.description}`,
        requestId,
      );
    }

    return c.json(
      successEnvelope(
        {
          mode: "outbound_sent",
          messageId: String(sendRes.result.message_id),
          message: "测试消息已成功发送到目标位置。",
        },
        requestId,
      ),
      200,
    );
  });

  // =========================================================================
  // 5. 消息路由 (/api/v1/routes/*)
  // =========================================================================

  app.get("/api/v1/routes", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c);
    if (!auth.ok) return auth.response;

    const rows = await auth.db
      .prepare(`SELECT * FROM routes ORDER BY priority ASC, created_at ASC`)
      .all<{
        id: string;
        route_key: string;
        service_key: string;
        direction: RouteDirection;
        target_chat_id: string | null;
        target_topic_id: string | null;
        command_patterns_json: string;
        access_policy: RouteAccessPolicy;
        allowlist_tg_ids_json: string;
        priority: number;
        is_enabled: number;
        created_at: string;
        updated_at: string;
      }>();

    return c.json(
      successEnvelope(
        {
          routes: rows.results.map((r) => ({
            id: r.id,
            routeKey: r.route_key,
            serviceKey: r.service_key,
            direction: r.direction,
            targetChatId: r.target_chat_id,
            targetTopicId: r.target_topic_id,
            commandPatterns: JSON.parse(r.command_patterns_json) as string[],
            accessPolicy: r.access_policy,
            allowlistTgIds: JSON.parse(r.allowlist_tg_ids_json) as string[],
            priority: r.priority,
            isEnabled: r.is_enabled === 1,
            createdAt: r.created_at,
            updatedAt: r.updated_at,
          })),
        },
        requestId,
      ),
      200,
    );
  });

  app.post("/api/v1/routes", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    let body: {
      routeKey?: string;
      serviceKey?: string;
      direction?: RouteDirection;
      targetChatId?: string | null;
      targetTopicId?: string | null;
      commandPatterns?: string[];
      accessPolicy?: RouteAccessPolicy;
      allowlistTgIds?: string[];
      priority?: number;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    try {
      const created = await createRoute({
        db: auth.db,
        routeKey: body.routeKey ?? "",
        serviceKey: body.serviceKey ?? "",
        direction: body.direction ?? "bidirectional",
        targetChatId: body.targetChatId ?? null,
        targetTopicId: body.targetTopicId ?? null,
        commandPatterns: body.commandPatterns ?? [],
        accessPolicy: body.accessPolicy ?? "admin_only",
        allowlistTgIds: body.allowlistTgIds ?? [],
        priority: body.priority ?? 100,
        requestId,
      });
      return c.json(successEnvelope({ route: created }, requestId), 201);
    } catch (err) {
      return jsonErrorResponse(
        c,
        400,
        "BAD_INPUT",
        err instanceof Error ? err.message : "创建消息路由失败。",
        requestId,
      );
    }
  });

  app.patch("/api/v1/routes/:id", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    let body: {
      direction?: RouteDirection;
      targetChatId?: string | null;
      targetTopicId?: string | null;
      commandPatterns?: string[];
      accessPolicy?: RouteAccessPolicy;
      allowlistTgIds?: string[];
      priority?: number;
      isEnabled?: boolean;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    const id = c.req.param("id");
    const existing = await auth.db
      .prepare(`SELECT * FROM routes WHERE id = ? LIMIT 1`)
      .bind(id)
      .first<Record<string, unknown>>();
    if (!existing) {
      return jsonErrorResponse(c, 404, "NOT_FOUND", "消息去向不存在。", requestId);
    }

    const nextDirection: RouteDirection =
      body.direction === "inbound" ||
      body.direction === "outbound" ||
      body.direction === "bidirectional"
        ? body.direction
        : (existing.direction as RouteDirection);
    const nextTargetChatId =
      body.targetChatId !== undefined
        ? (body.targetChatId?.trim() || null)
        : (existing.target_chat_id as string | null);
    const nextTargetTopicId =
      body.targetTopicId !== undefined
        ? (body.targetTopicId?.trim() || null)
        : (existing.target_topic_id as string | null);
    const nextCommands = body.commandPatterns
      ? body.commandPatterns
          .map((p) => p.trim().toLowerCase().replace(/^\//, ""))
          .filter(Boolean)
      : (JSON.parse(String(existing.command_patterns_json ?? "[]")) as string[]);

    const validation = await validateRouteConfiguration({
      db: auth.db,
      serviceKey: String(existing.service_key),
      direction: nextDirection,
      targetChatId: nextTargetChatId,
      commandPatterns: nextCommands,
    });
    if (!validation.ok) {
      return jsonErrorResponse(c, 400, "BAD_INPUT", validation.message, requestId);
    }

    const nowIso = new Date().toISOString();
    await auth.db
      .prepare(
        `UPDATE routes
         SET direction = ?,
             target_chat_id = ?,
             target_topic_id = ?,
             command_patterns_json = ?,
             access_policy = ?,
             allowlist_tg_ids_json = ?,
             priority = ?,
             is_enabled = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        nextDirection,
        nextTargetChatId,
        nextTargetTopicId,
        JSON.stringify(nextCommands),
        body.accessPolicy ?? (existing.access_policy as string),
        body.allowlistTgIds
          ? JSON.stringify(body.allowlistTgIds)
          : (existing.allowlist_tg_ids_json as string),
        body.priority ?? (existing.priority as number),
        body.isEnabled !== undefined
          ? body.isEnabled
            ? 1
            : 0
          : (existing.is_enabled as number),
        nowIso,
        id,
      )
      .run();

    return c.json(successEnvelope({ updated: true }, requestId), 200);
  });

  app.delete("/api/v1/routes/:id", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    await auth.db
      .prepare(`DELETE FROM routes WHERE id = ?`)
      .bind(c.req.param("id"))
      .run();
    return c.json(successEnvelope({ deleted: true }, requestId), 200);
  });


  // =========================================================================
  // 7. 消息模板 (/api/v1/templates/*)
  // =========================================================================

  app.get("/api/v1/templates", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c);
    if (!auth.ok) return auth.response;

    const rows = await auth.db
      .prepare(`SELECT * FROM message_templates ORDER BY updated_at DESC`)
      .all<Record<string, unknown>>();
    return c.json(successEnvelope({ templates: rows.results }, requestId), 200);
  });

  app.post("/api/v1/templates", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    let body: {
      templateKey?: string;
      serviceKey?: string | null;
      title?: string;
      bodyTemplate?: string;
      parseMode?: string;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    const key = body.templateKey?.trim() || `tpl_${generateRandomHex(4)}`;
    const title = body.title?.trim() ?? "";
    const content = body.bodyTemplate ?? "";
    if (!title || !content.trim()) {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "模板标题和正文均不能为空。", requestId);
    }

    const id = `tpl_${crypto.randomUUID().slice(0, 12)}`;
    const nowIso = new Date().toISOString();
    await auth.db
      .prepare(
        `INSERT INTO message_templates (id, template_key, service_key, title, body_template, parse_mode, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(template_key) DO UPDATE SET
           service_key = excluded.service_key,
           title = excluded.title,
           body_template = excluded.body_template,
           parse_mode = excluded.parse_mode,
           updated_at = excluded.updated_at`,
      )
      .bind(
        id,
        key,
        body.serviceKey?.trim() || null,
        title,
        content,
        body.parseMode === "MarkdownV2" ? "MarkdownV2" : "HTML",
        nowIso,
      )
      .run();

    return c.json(successEnvelope({ saved: true, templateKey: key }, requestId), 200);
  });

  app.delete("/api/v1/templates/:id", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    await auth.db
      .prepare(`DELETE FROM message_templates WHERE id = ?`)
      .bind(c.req.param("id"))
      .run();
    return c.json(successEnvelope({ deleted: true }, requestId), 200);
  });

  app.post("/api/v1/templates/test-send", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    let body: { text?: string; parseMode?: "HTML" | "MarkdownV2" | null };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }
    if (!body.text?.trim()) {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "试发正文不能为空。", requestId);
    }

    const [installRes, activeBot] = await Promise.all([
      readInstallationState(auth.db),
      getActiveBot(auth.db),
    ]);
    if (!activeBot) {
      return jsonErrorResponse(c, 503, "BOT_NOT_CONFIGURED", "当前无生效主机器人。", requestId);
    }
    if (!installRes.installation?.adminPrivateChatId) {
      return jsonErrorResponse(c, 422, "ROUTE_NOT_READY", "请先绑定管理员私聊。", requestId);
    }

    const creds = await resolveBotCredentialsById(auth.db, c.env, activeBot.id);
    if (!creds) {
      return jsonErrorResponse(c, 503, "BOT_NOT_CONFIGURED", "主机器人凭据不可用。", requestId);
    }

    const client = new TelegramApiClient({
      botToken: creds.botToken,
      baseUrl: c.env.TELEGRAM_API_BASE_URL,
      transport: options?.transport,
      onMessagesSent: async ({ chatId, topicId, messageIds }) => {
        await trackMessagesIfConfigured({
          db: auth.db,
          botId: activeBot.id,
          chatId,
          topicId,
          messageIds,
        });
      },
    });
    const sendRes = await client.sendMessage({
      chatId: installRes.installation.adminPrivateChatId,
      text: body.text,
      parseMode: body.parseMode === undefined ? "HTML" : body.parseMode,
    });
    if (!sendRes.ok) {
      return jsonErrorResponse(c, 422, "TELEGRAM_API_ERROR", sendRes.description, requestId);
    }

    return c.json(
      successEnvelope({ messageId: String(sendRes.result.message_id) }, requestId),
      200,
    );
  });

}
