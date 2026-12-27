import { prepareAuditStatement } from "../../db/audit";
import { listBots } from "../../db/bots";
import { createAdminBindCode } from "../../db/contacts";
import { readInstallationState, readSystemSettings } from "../../db/installation";
import {
  manualTransitionDeliveryJob,
  type DeliveryJobRow,
  type DeliveryTargetRow,
} from "../../db/outbox";
import { isValidEmailAddress } from "../../email/client";
import { createGatewayTargetExecutor } from "../../gateway/dispatcher";
import type { NexBotHonoApp } from "../../http/app";
import { jsonErrorResponse, successEnvelope } from "../../http/errors";
import { runScheduledMaintenanceCycle } from "../../outbox/scheduler";
import { createDefaultInboundRouter } from "../../routing/inboundRouter";
import { requireAdminAuth } from "../auth";
import { migrateJobsToActiveBot } from "../botSwitch";
import type { AdminRouteOptions } from "./shared";

export function registerAdminJobsAndSettingsRoutes(
  app: NexBotHonoApp,
  options?: AdminRouteOptions,
): void {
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

}
