import { getActiveBot, resolveBotCredentialsById } from "../../db/bots";
import { getDeliveryJobWithTargets } from "../../db/outbox";
import { getRouteByKey } from "../../db/routes";
import { checkServiceScope } from "../../db/services";
import { TelegramApiClient } from "../../telegram/client";
import type { NexBotHonoApp } from "../app";
import { jsonErrorResponse, successEnvelope } from "../errors";
import { authenticateGateway, type GatewayRouteOptions } from "./auth";

export function registerGatewayQueryRoutes(
  app: NexBotHonoApp,
  options?: GatewayRouteOptions,
): void {
  // 3. GET /api/gw/v1/jobs/:jobId
  app.get("/api/gw/v1/jobs/:jobId", async (c) => {
    const requestId = c.get("requestId");
    const auth = await authenticateGateway(c);
    if (!auth.ok) return auth.response;

    const loaded = await getDeliveryJobWithTargets(auth.db, c.req.param("jobId"));
    if (!loaded || loaded.job.service_key !== auth.service.serviceKey) {
      return jsonErrorResponse(c, 404, "NOT_FOUND", "通信任务不存在。", requestId);
    }

    return c.json(
      successEnvelope(
        {
          jobId: loaded.job.id,
          botId: loaded.job.bot_id,
          jobKind: loaded.job.job_kind,
          logicalMessageKey: loaded.job.logical_message_key,
          status: loaded.job.status,
          attempts: loaded.job.attempts,
          maxAttempts: loaded.job.max_attempts,
          lastError: loaded.job.last_error,
          createdAt: loaded.job.created_at,
          updatedAt: loaded.job.updated_at,
          completedAt: loaded.job.completed_at,
          targets: loaded.targets.map((t) => ({
            targetKey: t.target_key,
            targetType: t.target_type,
            status: t.status,
            attempts: t.attempts,
            lastError: t.last_error,
            updatedAt: t.updated_at,
          })),
        },
        requestId,
      ),
      200,
    );
  });

  // 4. GET /api/gw/v1/targets/lookup-member?tgUserId=...&routeKey=...
  app.get("/api/gw/v1/targets/lookup-member", async (c) => {
    const requestId = c.get("requestId");
    const auth = await authenticateGateway(c);
    if (!auth.ok) return auth.response;

    const tgUserId = c.req.query("tgUserId")?.trim() ?? "";
    const routeKey = c.req.query("routeKey")?.trim() ?? "";
    if (!tgUserId || !routeKey) {
      return jsonErrorResponse(
        c,
        400,
        "BAD_INPUT",
        "查询参数 tgUserId 与 routeKey 均为必填。",
        requestId,
      );
    }

    const scopeCheck = checkServiceScope(auth.service, { routeKey });
    if (!scopeCheck.ok) {
      return jsonErrorResponse(c, 403, "FORBIDDEN_SCOPE", scopeCheck.reason, requestId);
    }

    const route = await getRouteByKey(auth.db, routeKey);
    if (!route || !route.isEnabled || !route.targetChatId) {
      return jsonErrorResponse(
        c,
        422,
        "ROUTE_NOT_READY",
        `逻辑路由 ${routeKey} 未就绪。`,
        requestId,
      );
    }

    const activeBot = await getActiveBot(auth.db);
    if (!activeBot) {
      return jsonErrorResponse(
        c,
        503,
        "BOT_NOT_CONFIGURED",
        "当前未配置主用机器人。",
        requestId,
        true,
      );
    }

    const creds = await resolveBotCredentialsById(auth.db, c.env, activeBot.id);
    if (!creds) {
      return jsonErrorResponse(
        c,
        503,
        "BOT_NOT_CONFIGURED",
        "主用机器人凭据不可用。",
        requestId,
        true,
      );
    }

    const client = new TelegramApiClient({
      botToken: creds.botToken,
      baseUrl: c.env.TELEGRAM_API_BASE_URL,
      transport: options?.transport,
    });
    const memberRes = await client.getChatMember(route.targetChatId, tgUserId);
    if (!memberRes.ok) {
      return jsonErrorResponse(
        c,
        memberRes.outcome === "retryable" ? 503 : 422,
        "TELEGRAM_API_ERROR",
        memberRes.description,
        requestId,
        memberRes.outcome === "retryable",
      );
    }

    return c.json(
      successEnvelope(
        {
          routeKey,
          chatId: route.targetChatId,
          status: memberRes.result.status,
          user: {
            id: String(memberRes.result.user.id),
            username: memberRes.result.user.username ?? null,
            firstName: memberRes.result.user.first_name,
            lastName: memberRes.result.user.last_name ?? null,
            isBot: Boolean(memberRes.result.user.is_bot),
          },
        },
        requestId,
      ),
      200,
    );
  });
}
