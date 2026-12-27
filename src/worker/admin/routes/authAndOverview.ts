import { timingSafeEqualStrings } from "../../../domain/auth/crypto";
import { evaluateSchemaCompatibility } from "../../../domain/system/schema";
import { getActiveBot } from "../../db/bots";
import { checkAndIncrementRateLimit } from "../../db/contacts";
import { readInstallationState, readSystemSettings } from "../../db/installation";
import { resolveRuntimeConfig } from "../../env";
import type { NexBotHonoApp } from "../../http/app";
import { jsonErrorResponse, successEnvelope } from "../../http/errors";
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
} from "../auth";
import {
  computeStartOfDayIsoInTimezone,
  isHttpsRequest,
  resolveClientRateLimitKey,
} from "./shared";

export function registerAdminAuthAndOverviewRoutes(app: NexBotHonoApp): void {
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

}
