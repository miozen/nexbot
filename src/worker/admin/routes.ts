import {
  generateRandomHex,
  sha256Hex,
  timingSafeEqualStrings,
} from "../../domain/auth/crypto";
import { evaluateSchemaCompatibility } from "../../domain/system/schema";
import {
  getCatalogForService,
  matchCatalogTemplate,
} from "../../shared/appCatalog";
import type { BotRole, BotStatus } from "../../shared/api";
import { prepareAuditStatement } from "../db/audit";
import {
  getActiveBot,
  getBotById,
  listBots,
  registerBot,
  resolveBotCredentialsById,
  setBotStatus,
  updateBotConfiguration,
  updateBotIdentityMetadata,
} from "../db/bots";
import {
  checkAndIncrementRateLimit,
  createAdminBindCode,
  getPrivateContactByVisitor,
  setPrivateContactBlocked,
} from "../db/contacts";
import {
  readInstallationState,
  readSystemSettings,
} from "../db/installation";
import {
  getConversationById,
  linkMessageDeliveryJob,
  listConversations,
  listMessagesForConversation,
  recordMessage,
  setConversationRetentionDays,
  setMessagePinnedRetention,
} from "../db/messages";
import {
  createDeliveryJob,
  manualTransitionDeliveryJob,
  type DeliveryJobRow,
  type DeliveryTargetRow,
} from "../db/outbox";
import {
  createRoute,
  upsertChatTarget,
  validateRouteConfiguration,
  type ChatTargetType,
  type RouteAccessPolicy,
  type RouteDirection,
} from "../db/routes";
import {
  getServiceByKey,
  registerService,
  type ServiceKind,
} from "../db/services";
import {
  isValidAutoDeleteHours,
  trackMessagesIfConfigured,
} from "../db/trackedMessages";
import {
  isValidEmailAddress,
  sendCloudflareEmail,
  type EmailTransport,
} from "../email/client";
import { resolveRuntimeConfig } from "../env";
import {
  createGatewayTargetExecutor,
  type DispatchJobPayload,
} from "../gateway/dispatcher";
import { processDeliveryOutbox } from "../outbox/engine";
import {
  resolveNexBridgeMemosConfig,
  saveNexBridgeMemosConfig,
} from "../modules/nexbridge/config";
import { testMemosConnection } from "../modules/nexbridge/memos";
import type { NexBotHonoApp } from "../http/app";
import { jsonErrorResponse, successEnvelope } from "../http/errors";
import { runScheduledMaintenanceCycle } from "../outbox/scheduler";
import { createDefaultInboundRouter } from "../routing/inboundRouter";
import { TelegramApiClient, type TelegramTransport } from "../telegram/client";
import {
  buildClearSessionCookieHeader,
  buildSessionSetCookieHeader,
  createAdminSession,
  isOwnerInitialized,
  readOwnerPasswordRecord,
  requireAdminAuth,
  resolveAdminSessionFromRequest,
  revokeAdminSession,
  revokeAllAdminSessions,
  setOwnerPasswordInDb,
  validateNewPassword,
  verifyOwnerPassword,
} from "./auth";
import {
  executeGlobalBotSwitch,
  listBotSwitchLogs,
  migrateJobsToActiveBot,
  runBotSwitchPrecheck,
} from "./botSwitch";

function isHttpsRequest(req: Request): boolean {
  try {
    return new URL(req.url).protocol === "https:";
  } catch {
    return false;
  }
}

function resolveClientRateLimitKey(req: Request, scope: string): string {
  const cfIp = req.headers.get("CF-Connecting-IP")?.trim();
  const xff = req.headers.get("X-Forwarded-For")?.split(",")[0]?.trim();
  const ip = cfIp || xff || "unknown";
  return `auth:${scope}:${ip}`;
}

/**
 * Compute the UTC ISO timestamp corresponding to 00:00:00 of "today" in the given IANA timezone.
 * Safely falls back to UTC midnight if the timezone string is invalid.
 */
function computeStartOfDayIsoInTimezone(
  timezone: string,
  now: Date = new Date(),
): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(now);
    const get = (type: string) =>
      Number.parseInt(parts.find((p) => p.type === type)?.value ?? "0", 10);
    const localAsUtcMs = Date.UTC(
      get("year"),
      get("month") - 1,
      get("day"),
      get("hour"),
      get("minute"),
      get("second"),
    );
    const offsetMs = localAsUtcMs - Math.floor(now.getTime() / 1000) * 1000;
    const localMidnightAsUtcMs = Date.UTC(
      get("year"),
      get("month") - 1,
      get("day"),
      0,
      0,
      0,
    );
    return new Date(localMidnightAsUtcMs - offsetMs).toISOString();
  } catch {
    return `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
  }
}

export function registerAdminRoutes(
  app: NexBotHonoApp,
  options?: { transport?: TelegramTransport; emailTransport?: EmailTransport },
): void {
  // =========================================================================
  // AUTHENTICATION (/api/v1/auth/*)
  // =========================================================================

  app.get("/api/v1/auth/status", async (c) => {
    const requestId = c.get("requestId");
    const db = c.env?.DB;
    const runtime = resolveRuntimeConfig(c.env);
    const installRes = await readInstallationState(db);

    if (installRes.status !== "connected" || !installRes.installation || !db) {
      const schemaState =
        installRes.status === "error" && installRes.reason === "missing_schema"
          ? "uninitialized"
          : "unknown";
      return c.json(
        successEnvelope(
          {
            database: installRes.status,
            schema: schemaState,
            schemaVersion: null,
            expectedSchemaVersion: runtime.expectedSchemaVersion,
            initialized: false,
            authenticated: false,
            csrfToken: null,
            maintenanceMode: false,
            automationPaused: false,
            activeBotId: null,
            activeBotName: null,
            activeBotUsername: null,
            adminTgUserId: null,
            adminPrivateChatId: null,
            theme: "system",
          },
          requestId,
        ),
        200,
      );
    }

    const compat = evaluateSchemaCompatibility(
      installRes.installation,
      runtime.expectedSchemaVersion,
    );
    const [pwdRec, session, settings, activeBot] = await Promise.all([
      readOwnerPasswordRecord(db),
      resolveAdminSessionFromRequest(db, c.req.raw),
      readSystemSettings(db),
      getActiveBot(db),
    ]);

    return c.json(
      successEnvelope(
        {
          database: "connected",
          schema: compat.status,
          schemaVersion: compat.actualVersion,
          expectedSchemaVersion: compat.expectedVersion,
          initialized: isOwnerInitialized(pwdRec),
          authenticated: Boolean(session),
          csrfToken: session?.csrfToken ?? null,
          maintenanceMode: installRes.installation.maintenanceMode,
          automationPaused: installRes.installation.automationPaused,
          activeBotId: installRes.installation.activeBotId,
          activeBotName: activeBot?.displayName ?? null,
          activeBotUsername: activeBot?.tgUsername ?? null,
          adminTgUserId: session ? installRes.installation.adminTgUserId : null,
          adminPrivateChatId: session
            ? installRes.installation.adminPrivateChatId
            : null,
          theme: settings.theme,
        },
        requestId,
      ),
      200,
    );
  });

  app.post("/api/v1/auth/setup", async (c) => {
    const requestId = c.get("requestId");
    const db = c.env?.DB;
    if (!db) {
      return jsonErrorResponse(c, 503, "MAINTENANCE_MODE", "数据库未绑定。", requestId);
    }
    const pwdRec = await readOwnerPasswordRecord(db);
    if (isOwnerInitialized(pwdRec)) {
      return jsonErrorResponse(c, 409, "CONFLICT", "管理员密码已初始化，请直接登录。", requestId);
    }

    const expectedSecret = c.env.ADMIN_BOOTSTRAP_SECRET?.trim() ?? "";
    if (expectedSecret.length < 16) {
      return jsonErrorResponse(
        c,
        503,
        "MAINTENANCE_MODE",
        "服务端未配置有效的 ADMIN_BOOTSTRAP_SECRET（至少 16 位）。",
        requestId,
      );
    }

    let body: { bootstrapSecret?: string; password?: string; rememberMe?: boolean };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    const provided = body.bootstrapSecret?.trim() ?? "";
    if (!provided || !(await timingSafeEqualStrings(provided, expectedSecret))) {
      return jsonErrorResponse(c, 401, "UNAUTHORIZED", "初始化密钥校验失败。", requestId);
    }

    const pwdErr = validateNewPassword(body.password ?? "");
    if (pwdErr) {
      return jsonErrorResponse(c, 400, "BAD_INPUT", pwdErr, requestId);
    }

    await setOwnerPasswordInDb({
      db,
      password: body.password!,
      action: "auth.setup",
      summary: "首次初始化单管理员登录密码",
      requestId,
    });

    const created = await createAdminSession({
      db,
      rememberMe: Boolean(body.rememberMe),
    });
    c.header(
      "Set-Cookie",
      buildSessionSetCookieHeader({
        rawToken: created.rawToken,
        maxAgeSeconds: created.maxAgeSeconds,
        isSecure: isHttpsRequest(c.req.raw),
      }),
    );

    return c.json(
      successEnvelope(
        {
          authenticated: true,
          csrfToken: created.session.csrfToken,
          expiresAt: created.session.expiresAt,
        },
        requestId,
      ),
      200,
    );
  });

  app.post("/api/v1/auth/login", async (c) => {
    const requestId = c.get("requestId");
    const db = c.env?.DB;
    if (!db) {
      return jsonErrorResponse(c, 503, "MAINTENANCE_MODE", "数据库未绑定。", requestId);
    }

    const rateKey = resolveClientRateLimitKey(c.req.raw, "login");
    const [minRate, hourRate] = await Promise.all([
      checkAndIncrementRateLimit({
        db,
        bucketKey: `${rateKey}:min`,
        limit: 10,
        windowSeconds: 60,
      }),
      checkAndIncrementRateLimit({
        db,
        bucketKey: `${rateKey}:hour`,
        limit: 50,
        windowSeconds: 3600,
      }),
    ]);
    if (!minRate.allowed || !hourRate.allowed) {
      const waitSec = !minRate.allowed
        ? minRate.retryAfterSeconds
        : hourRate.retryAfterSeconds;
      return jsonErrorResponse(
        c,
        429,
        "RATE_LIMITED",
        `登录尝试过于频繁，请约 ${waitSec} 秒后再试。`,
        requestId,
        true,
      );
    }

    const pwdRec = await readOwnerPasswordRecord(db);
    if (!isOwnerInitialized(pwdRec) || !pwdRec) {
      return jsonErrorResponse(c, 409, "CONFLICT", "系统尚未初始化管理员密码。", requestId);
    }

    let body: { password?: string; rememberMe?: boolean };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    const ok = await verifyOwnerPassword(body.password ?? "", pwdRec);
    if (!ok) {
      return jsonErrorResponse(c, 401, "UNAUTHORIZED", "密码错误。", requestId);
    }

    const created = await createAdminSession({
      db,
      rememberMe: Boolean(body.rememberMe),
    });
    c.header(
      "Set-Cookie",
      buildSessionSetCookieHeader({
        rawToken: created.rawToken,
        maxAgeSeconds: created.maxAgeSeconds,
        isSecure: isHttpsRequest(c.req.raw),
      }),
    );

    return c.json(
      successEnvelope(
        {
          authenticated: true,
          csrfToken: created.session.csrfToken,
          expiresAt: created.session.expiresAt,
        },
        requestId,
      ),
      200,
    );
  });

  app.post("/api/v1/auth/recover", async (c) => {
    const requestId = c.get("requestId");
    const db = c.env?.DB;
    if (!db) {
      return jsonErrorResponse(c, 503, "MAINTENANCE_MODE", "数据库未绑定。", requestId);
    }

    const rateKey = resolveClientRateLimitKey(c.req.raw, "recover");
    const [minRate, hourRate] = await Promise.all([
      checkAndIncrementRateLimit({
        db,
        bucketKey: `${rateKey}:min`,
        limit: 5,
        windowSeconds: 60,
      }),
      checkAndIncrementRateLimit({
        db,
        bucketKey: `${rateKey}:hour`,
        limit: 20,
        windowSeconds: 3600,
      }),
    ]);
    if (!minRate.allowed || !hourRate.allowed) {
      const waitSec = !minRate.allowed
        ? minRate.retryAfterSeconds
        : hourRate.retryAfterSeconds;
      return jsonErrorResponse(
        c,
        429,
        "RATE_LIMITED",
        `恢复请求过于频繁，请约 ${waitSec} 秒后再试。`,
        requestId,
        true,
      );
    }

    const expectedRecovery = c.env.ADMIN_RECOVERY_SECRET?.trim() ?? "";
    if (expectedRecovery.length < 16) {
      return jsonErrorResponse(
        c,
        503,
        "MAINTENANCE_MODE",
        "未配置部署侧一次性恢复凭据（ADMIN_RECOVERY_SECRET）。",
        requestId,
      );
    }

    const expiresAt = c.env.ADMIN_RECOVERY_EXPIRES_AT?.trim();
    if (expiresAt) {
      const expiresMs = new Date(expiresAt).getTime();
      if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
        return jsonErrorResponse(
          c,
          401,
          "UNAUTHORIZED",
          "恢复凭据已过期或过期时间配置无效。",
          requestId,
        );
      }
    }

    let body: { recoverySecret?: string; newPassword?: string };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    const provided = body.recoverySecret?.trim() ?? "";
    if (!provided || !(await timingSafeEqualStrings(provided, expectedRecovery))) {
      return jsonErrorResponse(c, 401, "UNAUTHORIZED", "恢复凭据校验失败。", requestId);
    }

    const pwdErr = validateNewPassword(body.newPassword ?? "");
    if (pwdErr) {
      return jsonErrorResponse(c, 400, "BAD_INPUT", pwdErr, requestId);
    }

    await setOwnerPasswordInDb({
      db,
      password: body.newPassword!,
      action: "auth.recover",
      summary: "通过部署侧恢复凭据重置管理员密码并注销全部会话",
      requestId,
    });
    await revokeAllAdminSessions(db);

    const created = await createAdminSession({ db, rememberMe: false });
    c.header(
      "Set-Cookie",
      buildSessionSetCookieHeader({
        rawToken: created.rawToken,
        maxAgeSeconds: created.maxAgeSeconds,
        isSecure: isHttpsRequest(c.req.raw),
      }),
    );

    return c.json(
      successEnvelope(
        {
          authenticated: true,
          csrfToken: created.session.csrfToken,
          expiresAt: created.session.expiresAt,
        },
        requestId,
      ),
      200,
    );
  });

  app.post("/api/v1/auth/logout", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c);
    if (!auth.ok) return auth.response;

    await revokeAdminSession(auth.db, auth.session.sessionId);
    c.header(
      "Set-Cookie",
      buildClearSessionCookieHeader(isHttpsRequest(c.req.raw)),
    );
    return c.json(successEnvelope({ loggedOut: true }, requestId), 200);
  });

  app.post("/api/v1/auth/password", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, {
      requireWritable: true,
      bypassMaintenance: true,
    });
    if (!auth.ok) return auth.response;

    let body: {
      currentPassword?: string;
      newPassword?: string;
      revokeAllSessions?: boolean;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    const pwdRec = await readOwnerPasswordRecord(auth.db);
    if (!pwdRec || !(await verifyOwnerPassword(body.currentPassword ?? "", pwdRec))) {
      return jsonErrorResponse(c, 401, "UNAUTHORIZED", "当前密码不正确。", requestId);
    }

    const pwdErr = validateNewPassword(body.newPassword ?? "");
    if (pwdErr) {
      return jsonErrorResponse(c, 400, "BAD_INPUT", pwdErr, requestId);
    }

    await setOwnerPasswordInDb({
      db: auth.db,
      password: body.newPassword!,
      action: "auth.password_change",
      summary: "管理员修改后台登录密码",
      requestId,
    });

    if (body.revokeAllSessions) {
      await revokeAllAdminSessions(auth.db, auth.session.sessionId);
    }

    return c.json(successEnvelope({ updated: true }, requestId), 200);
  });

  // =========================================================================
  // 1. 概览 (GET /api/v1/overview)
  // =========================================================================

  app.get("/api/v1/overview", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c);
    if (!auth.ok) return auth.response;

    const settings = await readSystemSettings(auth.db);
    const todayStartIso = computeStartOfDayIsoInTimezone(settings.timezone);
    const [
      activeBot,
      installRes,
      inboundToday,
      jobCounts,
      lastCron,
      recentAudits,
      businessChatsCnt,
      enabledRoutesCnt,
      unrepliedCnt,
      totalMessagesCnt,
    ] = await Promise.all([
      getActiveBot(auth.db),
      readInstallationState(auth.db),
      auth.db
        .prepare(`SELECT COUNT(*) AS cnt FROM inbound_events WHERE created_at >= ?`)
        .bind(todayStartIso)
        .first<{ cnt: number }>(),
      auth.db
        .prepare(
          `SELECT
             SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS today_total,
             SUM(CASE WHEN status = 'unknown' THEN 1 ELSE 0 END) AS unknown_cnt,
             SUM(CASE WHEN status = 'dead' THEN 1 ELSE 0 END) AS dead_cnt,
             SUM(CASE WHEN status IN ('pending', 'retry', 'leased') THEN 1 ELSE 0 END) AS in_flight_cnt
           FROM delivery_jobs`,
        )
        .bind(todayStartIso)
        .first<{
          today_total: number | null;
          unknown_cnt: number | null;
          dead_cnt: number | null;
          in_flight_cnt: number | null;
        }>(),
      auth.db
        .prepare(
          `SELECT id, run_kind, status, started_at, finished_at, jobs_sent, jobs_unknown, jobs_dead, error_summary
           FROM job_runs ORDER BY started_at DESC LIMIT 1`,
        )
        .first<Record<string, unknown>>(),
      auth.db
        .prepare(
          `SELECT id, actor, action, entity_type, entity_id, summary, created_at
           FROM audit_events ORDER BY created_at DESC LIMIT 10`,
        )
        .all<Record<string, unknown>>(),
      auth.db
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM chat_targets ct
           LEFT JOIN private_contacts pc
             ON pc.bot_id = ct.bot_id
            AND ct.topic_id IS NOT NULL
            AND pc.admin_topic_id = ct.topic_id
           WHERE pc.id IS NULL`,
        )
        .first<{ cnt: number }>(),
      auth.db
        .prepare(`SELECT COUNT(*) AS cnt FROM routes WHERE is_enabled = 1`)
        .first<{ cnt: number }>(),
      auth.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM conversations
           WHERE channel_type = 'telegram_private'
             AND last_inbound_at IS NOT NULL
             AND (last_replied_at IS NULL OR last_replied_at < last_inbound_at)`,
        )
        .first<{ cnt: number }>(),
      auth.db
        .prepare(`SELECT COUNT(*) AS cnt FROM messages`)
        .first<{ cnt: number }>(),
    ]);

    return c.json(
      successEnvelope(
        {
          activeBot,
          flags: {
            maintenanceMode: installRes.installation?.maintenanceMode ?? false,
            automationPaused: installRes.installation?.automationPaused ?? false,
            contactEnabled: settings.contactEnabled,
            adminBound: Boolean(installRes.installation?.adminTgUserId),
            emailEnabled: settings.emailEnabled,
            emailBindingAvailable: Boolean(c.env.SEND_EMAIL),
            unrepliedRemindEnabled: settings.unrepliedRemindEnabled,
          },
          setup: {
            hasActiveBot: Boolean(activeBot),
            webhookVerified: Boolean(activeBot?.webhookUrl),
            adminBound: Boolean(installRes.installation?.adminTgUserId),
            businessChatCount: businessChatsCnt?.cnt ?? 0,
            enabledRouteCount: enabledRoutesCnt?.cnt ?? 0,
          },
          kpi: {
            inboundToday: inboundToday?.cnt ?? 0,
            outboundToday: jobCounts?.today_total ?? 0,
            unknownJobs: jobCounts?.unknown_cnt ?? 0,
            deadJobs: jobCounts?.dead_cnt ?? 0,
            inFlightJobs: jobCounts?.in_flight_cnt ?? 0,
            unrepliedConversations: unrepliedCnt?.cnt ?? 0,
            totalMessages: totalMessagesCnt?.cnt ?? 0,
          },
          lastCron: lastCron ?? null,
          recentAudits: recentAudits.results,
        },
        requestId,
      ),
      200,
    );
  });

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
      parseMode: body.parseMode ?? "HTML",
    });
    if (!sendRes.ok) {
      return jsonErrorResponse(c, 422, "TELEGRAM_API_ERROR", sendRes.description, requestId);
    }

    return c.json(
      successEnvelope({ messageId: String(sendRes.result.message_id) }, requestId),
      200,
    );
  });

  // =========================================================================
  // 8. 任务记录 (/api/v1/jobs/*)
  // =========================================================================

  app.get("/api/v1/jobs", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c);
    if (!auth.ok) return auth.response;

    const status = c.req.query("status")?.trim();
    const serviceKey = c.req.query("serviceKey")?.trim();
    const botId = c.req.query("botId")?.trim();

    const conditions: string[] = [];
    const binds: unknown[] = [];
    if (status && status !== "all") {
      conditions.push("status = ?");
      binds.push(status);
    }
    if (serviceKey) {
      conditions.push("service_key = ?");
      binds.push(serviceKey);
    }
    if (botId) {
      conditions.push("bot_id = ?");
      binds.push(botId);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const [jobsRes, runsRes, botList, svcRows] = await Promise.all([
      auth.db
        .prepare(`SELECT * FROM delivery_jobs ${where} ORDER BY created_at DESC LIMIT 80`)
        .bind(...binds)
        .all<DeliveryJobRow>(),
      auth.db
        .prepare(`SELECT * FROM job_runs ORDER BY started_at DESC LIMIT 20`)
        .all<Record<string, unknown>>(),
      listBots(auth.db),
      auth.db
        .prepare(`SELECT service_key, display_name FROM services`)
        .all<{ service_key: string; display_name: string }>(),
    ]);

    const botNameMap = new Map(
      botList.map((b) => [
        b.id,
        b.tgUsername ? `${b.displayName} (@${b.tgUsername})` : b.displayName,
      ]),
    );
    const serviceNameMap = new Map(
      svcRows.results.map((s) => [s.service_key, s.display_name]),
    );
    serviceNameMap.set("nexbot_contact", "访客私信");
    serviceNameMap.set("nexbot_admin", "系统管理");

    const jobIds = jobsRes.results.map((j) => j.id);
    const targetsByJob = new Map<string, DeliveryTargetRow[]>();
    if (jobIds.length > 0) {
      const placeholders = jobIds.map(() => "?").join(", ");
      const targetRows = await auth.db
        .prepare(
          `SELECT * FROM delivery_targets WHERE job_id IN (${placeholders}) ORDER BY target_key ASC`,
        )
        .bind(...jobIds)
        .all<DeliveryTargetRow>();
      for (const t of targetRows.results) {
        const list = targetsByJob.get(t.job_id) ?? [];
        list.push(t);
        targetsByJob.set(t.job_id, list);
      }
    }

    return c.json(
      successEnvelope(
        {
          jobs: jobsRes.results.map((j) => ({
            id: j.id,
            serviceKey: j.service_key,
            serviceDisplayName: serviceNameMap.get(j.service_key) ?? j.service_key,
            botId: j.bot_id,
            botDisplayName: j.bot_id ? (botNameMap.get(j.bot_id) ?? j.bot_id) : "非 Telegram 渠道",
            jobKind: j.job_kind,
            logicalMessageKey: j.logical_message_key,
            status: j.status,
            attempts: j.attempts,
            maxAttempts: j.max_attempts,
            nextAttemptAt: j.next_attempt_at,
            lastError: j.last_error,
            createdAt: j.created_at,
            completedAt: j.completed_at,
            targets: (targetsByJob.get(j.id) ?? []).map((t) => ({
              id: t.id,
              targetKey: t.target_key,
              targetType: t.target_type,
              status: t.status,
              attempts: t.attempts,
              lastError: t.last_error,
            })),
          })),
          jobRuns: runsRes.results,
        },
        requestId,
      ),
      200,
    );
  });

  app.post("/api/v1/jobs/:jobId/resolve", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    let body: { nextStatus?: "retry" | "sent" | "cancelled"; note?: string };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    if (
      body.nextStatus !== "retry" &&
      body.nextStatus !== "sent" &&
      body.nextStatus !== "cancelled"
    ) {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "nextStatus 仅支持 retry / sent / cancelled。", requestId);
    }

    const res = await manualTransitionDeliveryJob({
      db: auth.db,
      jobId: c.req.param("jobId"),
      nextStatus: body.nextStatus,
      note: body.note,
      requestId,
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
    return c.json(successEnvelope({ resolved: true }, requestId), 200);
  });

  app.post("/api/v1/jobs/migrate-bot", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    let body: { jobIds?: string[] };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    const res = await migrateJobsToActiveBot({
      db: auth.db,
      jobIds: body.jobIds ?? [],
      requestId,
    });
    if (!res.ok) {
      return jsonErrorResponse(
        c,
        res.code === "BOT_NOT_CONFIGURED" ? 503 : 400,
        res.code,
        res.message,
        requestId,
      );
    }
    return c.json(successEnvelope(res, requestId), 200);
  });

  app.post("/api/v1/jobs/run-now", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    const cycleRes = await runScheduledMaintenanceCycle({
      db: auth.db,
      env: c.env,
      runKind: "manual_outbox",
      inboundProcessor: createDefaultInboundRouter({
        env: c.env,
        transport: options?.transport,
      }),
      targetExecutor: createGatewayTargetExecutor({ db: auth.db, env: c.env }),
      transport: options?.transport,
    });

    return c.json(successEnvelope(cycleRes, requestId), 200);
  });

  // =========================================================================
  // 9. 系统设置 (/api/v1/settings/*)
  // =========================================================================

  app.get("/api/v1/settings", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c);
    if (!auth.ok) return auth.response;

    const [installRes, settings, audits] = await Promise.all([
      readInstallationState(auth.db),
      readSystemSettings(auth.db),
      auth.db
        .prepare(
          `SELECT id, actor, action, entity_type, entity_id, summary, created_at
           FROM audit_events ORDER BY created_at DESC LIMIT 30`,
        )
        .all<Record<string, unknown>>(),
    ]);

    return c.json(
      successEnvelope(
        {
          installation: installRes.installation,
          settings,
          emailBindingAvailable: Boolean(c.env.SEND_EMAIL),
          audits: audits.results,
        },
        requestId,
      ),
      200,
    );
  });

  app.patch("/api/v1/settings", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, {
      requireWritable: true,
      bypassMaintenance: true,
    });
    if (!auth.ok) return auth.response;

    let body: {
      timezone?: string;
      theme?: "system" | "light" | "dark";
      inboundRetentionDays?: number;
      ephemeralMediaRetentionHours?: number;
      jobRetentionDays?: number;
      messageRetentionDays?: number;
      emailEnabled?: boolean;
      emailFrom?: string;
      emailTo?: string;
      failureAlertEmailEnabled?: boolean;
      unrepliedRemindEnabled?: boolean;
      unrepliedRemindMinutes?: number;
      maintenanceMode?: boolean;
      automationPaused?: boolean;
      adminTgUserId?: string | null;
      adminPrivateChatId?: string | null;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    const [currentSettings, installRes] = await Promise.all([
      readSystemSettings(auth.db),
      readInstallationState(auth.db),
    ]);
    const inst = installRes.installation;
    const nowIso = new Date().toISOString();

    const nextEmailFrom =
      body.emailFrom !== undefined ? body.emailFrom.trim() : currentSettings.emailFrom;
    const nextEmailTo =
      body.emailTo !== undefined ? body.emailTo.trim() : currentSettings.emailTo;
    if (nextEmailFrom && !isValidEmailAddress(nextEmailFrom)) {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "发件人邮箱格式无效。", requestId);
    }
    if (nextEmailTo && !isValidEmailAddress(nextEmailTo)) {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "收件人邮箱格式无效。", requestId);
    }

    const stmts: D1PreparedStatement[] = [
      auth.db
        .prepare(
          `UPDATE system_settings
           SET timezone = ?,
               theme = ?,
               inbound_retention_days = ?,
               ephemeral_media_retention_hours = ?,
               job_retention_days = ?,
               message_retention_days = ?,
               email_enabled = ?,
               email_from = ?,
               email_to = ?,
               failure_alert_email_enabled = ?,
               unreplied_remind_enabled = ?,
               unreplied_remind_minutes = ?,
               updated_at = ?
           WHERE id = 1`,
        )
        .bind(
          body.timezone?.trim() || currentSettings.timezone,
          body.theme ?? currentSettings.theme,
          Math.max(1, body.inboundRetentionDays ?? currentSettings.inboundRetentionDays),
          Math.max(
            1,
            body.ephemeralMediaRetentionHours ??
              currentSettings.ephemeralMediaRetentionHours,
          ),
          Math.max(1, body.jobRetentionDays ?? currentSettings.jobRetentionDays),
          Math.max(1, body.messageRetentionDays ?? currentSettings.messageRetentionDays),
          (body.emailEnabled ?? currentSettings.emailEnabled) ? 1 : 0,
          nextEmailFrom,
          nextEmailTo,
          (body.failureAlertEmailEnabled ?? currentSettings.failureAlertEmailEnabled) ? 1 : 0,
          (body.unrepliedRemindEnabled ?? currentSettings.unrepliedRemindEnabled) ? 1 : 0,
          Math.max(1, body.unrepliedRemindMinutes ?? currentSettings.unrepliedRemindMinutes),
          nowIso,
        ),
      auth.db
        .prepare(
          `UPDATE installation
           SET maintenance_mode = ?,
               automation_paused = ?,
               admin_tg_user_id = ?,
               admin_private_chat_id = ?,
               updated_at = ?
           WHERE id = 1`,
        )
        .bind(
          body.maintenanceMode !== undefined
            ? body.maintenanceMode
              ? 1
              : 0
            : inst?.maintenanceMode
              ? 1
              : 0,
          body.automationPaused !== undefined
            ? body.automationPaused
              ? 1
              : 0
            : inst?.automationPaused
              ? 1
              : 0,
          body.adminTgUserId !== undefined
            ? body.adminTgUserId?.trim() || null
            : (inst?.adminTgUserId ?? null),
          body.adminPrivateChatId !== undefined
            ? body.adminPrivateChatId?.trim() || null
            : (inst?.adminPrivateChatId ?? null),
          nowIso,
        ),
      prepareAuditStatement(auth.db, {
        actor: "owner",
        action: "system.settings.update",
        entityType: "system_settings",
        entityId: "1",
        summary: "更新系统设置与运行开关",
        requestId,
        createdAt: nowIso,
      }),
    ];

    await auth.db.batch(stmts);
    return c.json(successEnvelope({ updated: true }, requestId), 200);
  });

  app.post("/api/v1/settings/bind-code", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    const code = await createAdminBindCode({
      db: auth.db,
      ttlMinutes: 10,
      requestId,
    });
    return c.json(successEnvelope(code, requestId), 200);
  });

  app.post("/api/v1/settings/export-config", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c);
    if (!auth.ok) return auth.response;

    // Strictly excludes bot_secrets, admin_sessions, and ephemeral media!
    const [settings, bots, services, routes, templates] = await Promise.all([
      readSystemSettings(auth.db),
      listBots(auth.db),
      auth.db
        .prepare(
          `SELECT service_key, display_name, kind, binding_name, endpoint_url,
                  allowed_actions_json, allowed_route_keys_json, is_enabled
           FROM services`,
        )
        .all<Record<string, unknown>>(),
      auth.db.prepare(`SELECT * FROM routes`).all<Record<string, unknown>>(),
      auth.db
        .prepare(`SELECT template_key, service_key, title, body_template, parse_mode FROM message_templates`)
        .all<Record<string, unknown>>(),
    ]);

    return c.json(
      successEnvelope(
        {
          exportedAt: new Date().toISOString(),
          note: "不含任何机器人密钥、服务令牌或会话凭据",
          settings,
          bots: bots.map((b) => ({
            botKey: b.botKey,
            displayName: b.displayName,
            role: b.role,
            status: b.status,
            tgUsername: b.tgUsername,
          })),
          services: services.results,
          routes: routes.results,
          templates: templates.results,
        },
        requestId,
      ),
      200,
    );
  });

  // =========================================================================
  // 10. 内置模块配置：NexBridge Memos (/api/v1/modules/nexbridge/*)
  // =========================================================================

  app.get("/api/v1/modules/nexbridge/config", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c);
    if (!auth.ok) return auth.response;

    const cfg = await resolveNexBridgeMemosConfig(auth.db, c.env);
    return c.json(
      successEnvelope(
        {
          memosBaseUrl: cfg.baseUrl ?? "",
          memosTokenConfigured: Boolean(cfg.token),
          memosTokenHint: cfg.tokenHint,
          source: cfg.source,
          warning: cfg.warning,
          updatedAt: cfg.updatedAt,
        },
        requestId,
      ),
      200,
    );
  });

  app.put("/api/v1/modules/nexbridge/config", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "请求体须为有效 JSON。", requestId);
    }

    try {
      const cfg = await saveNexBridgeMemosConfig({
        db: auth.db,
        env: c.env,
        memosBaseUrl:
          typeof body.memosBaseUrl === "string" ? body.memosBaseUrl : undefined,
        memosToken:
          typeof body.memosToken === "string" ? body.memosToken : undefined,
        clearToken: body.clearToken === true,
        requestId,
      });

      return c.json(
        successEnvelope(
          {
            memosBaseUrl: cfg.baseUrl ?? "",
            memosTokenConfigured: Boolean(cfg.token),
            memosTokenHint: cfg.tokenHint,
            source: cfg.source,
            warning: cfg.warning,
            updatedAt: cfg.updatedAt,
          },
          requestId,
        ),
        200,
      );
    } catch (err) {
      return jsonErrorResponse(
        c,
        400,
        "BAD_INPUT",
        err instanceof Error ? err.message : "保存 Memos 配置失败。",
        requestId,
      );
    }
  });

  app.post("/api/v1/modules/nexbridge/test-memos", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c);
    if (!auth.ok) return auth.response;

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }

    const saved = await resolveNexBridgeMemosConfig(auth.db, c.env);
    const baseUrl =
      typeof body.memosBaseUrl === "string" && body.memosBaseUrl.trim()
        ? body.memosBaseUrl.trim()
        : (saved.baseUrl ?? "");
    const token =
      typeof body.memosToken === "string" && body.memosToken.trim()
        ? body.memosToken.trim()
        : (saved.token ?? "");

    const res = await testMemosConnection({
      baseUrl,
      token,
    });
    if (!res.ok) {
      return jsonErrorResponse(c, 502, "BAD_INPUT", res.message, requestId);
    }
    return c.json(successEnvelope({ ok: true, message: res.message }, requestId), 200);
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
