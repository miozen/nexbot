import type { BotSummary } from "../../shared/api";
import { prepareAuditStatement } from "../db/audit";
import {
  getActiveBot,
  getBotById,
  resolveBotCredentialsById,
  updateBotIdentityMetadata,
} from "../db/bots";
import { readInstallationState } from "../db/installation";
import type { WorkerBindings } from "../env";
import { TelegramApiClient, type TelegramTransport } from "../telegram/client";

export interface SwitchPrecheckItem {
  key:
    | "bot_connectivity"
    | "private_topics"
    | "admin_dm_reachable"
    | "group_channel_permissions"
    | "unfinished_jobs";
  label: string;
  severity: "blocking" | "warning" | "info";
  passed: boolean;
  detail: string;
}

export interface AffectedPrivateTopicRoute {
  id: string;
  routeKey: string;
  serviceKey: string;
  targetTopicId: string;
}

export interface BotSwitchPrecheckResult {
  canSwitch: boolean;
  targetBot: BotSummary;
  currentBot: BotSummary | null;
  pendingJobsOnCurrentBot: number;
  unknownJobsOnCurrentBot: number;
  affectedPrivateTopicRoutes: AffectedPrivateTopicRoute[];
  checks: SwitchPrecheckItem[];
}

export interface BotSwitchLogRecord {
  id: string;
  fromBotId: string | null;
  toBotId: string;
  result: "succeeded" | "failed" | "rolled_back";
  note: string | null;
  createdAt: string;
}

/**
 * 5-item mandatory precheck before global manual bot switch (TELEGRAM-DESIGN §4.1, NB-D18).
 */
export async function runBotSwitchPrecheck(params: {
  db: D1Database;
  env: WorkerBindings;
  targetBotId: string;
  transport?: TelegramTransport;
}): Promise<
  | { ok: true; data: BotSwitchPrecheckResult }
  | { ok: false; code: "NOT_FOUND" | "CONFLICT"; message: string }
> {
  const targetBot = await getBotById(params.db, params.targetBotId);
  if (!targetBot) {
    return { ok: false, code: "NOT_FOUND", message: "目标机器人不存在。" };
  }
  if (targetBot.status === "disabled") {
    return {
      ok: false,
      code: "CONFLICT",
      message: "目标机器人已停用，请先启用为备用状态后再执行预检。",
    };
  }

  const [currentBot, creds, installRes] = await Promise.all([
    getActiveBot(params.db),
    resolveBotCredentialsById(params.db, params.env, targetBot.id),
    readInstallationState(params.db),
  ]);

  const checks: SwitchPrecheckItem[] = [];
  let hasTopicsEnabled = targetBot.hasTopicsEnabled;
  let tgBotId = targetBot.tgBotId;

  // 1. Connectivity + Webhook info (blocking)
  let client: TelegramApiClient | null = null;
  if (!creds) {
    checks.push({
      key: "bot_connectivity",
      label: "目标机器人连通性与 Webhook 核验",
      severity: "blocking",
      passed: false,
      detail: "无法解密机器人凭据，请检查 NEXBOT_CREDENTIALS_KEY 或重新保存凭据。",
    });
  } else {
    client = new TelegramApiClient({
      botToken: creds.botToken,
      baseUrl: params.env.TELEGRAM_API_BASE_URL,
      transport: params.transport,
    });
    const [meRes, whRes] = await Promise.all([
      client.getMe(),
      client.getWebhookInfo(),
    ]);

    if (!meRes.ok) {
      checks.push({
        key: "bot_connectivity",
        label: "目标机器人连通性与 Webhook 核验",
        severity: "blocking",
        passed: false,
        detail: `getMe() 失败：${meRes.description}`,
      });
    } else {
      tgBotId = String(meRes.result.id);
      hasTopicsEnabled = Boolean(meRes.result.has_topics_enabled);
      await updateBotIdentityMetadata({
        db: params.db,
        botId: targetBot.id,
        tgBotId,
        tgUsername: meRes.result.username ?? null,
        hasTopicsEnabled,
        webhookUrl: whRes.ok ? (whRes.result.url || null) : null,
        webhookVerifiedAt:
          whRes.ok && whRes.result.url ? new Date().toISOString() : null,
      });

      const expectedSuffix = `/telegram/webhook/${targetBot.botKey}`;
      const whUrl = whRes.ok ? (whRes.result.url ?? "") : "";
      const whOk =
        whRes.ok &&
        whUrl.length > 0 &&
        whUrl.includes(expectedSuffix);

      checks.push({
        key: "bot_connectivity",
        label: "目标机器人连通性与 Webhook 核验",
        severity: "blocking",
        passed: whOk,
        detail: whOk
          ? `已连通 @${meRes.result.username ?? tgBotId}，Webhook 已指向 ${expectedSuffix}`
          : whRes.ok
            ? `已连通 @${meRes.result.username ?? tgBotId}，但 Webhook 未注册或地址不匹配（当前：${whUrl || "空"}）`
            : `getWebhookInfo() 失败：${whRes.description}`,
      });
    }
  }

  // 2. Private topics support + affected admin private-topic routes list (UX-01 Defect #4)
  const adminChatId = installRes.installation?.adminPrivateChatId ?? null;
  const affectedRows = adminChatId
    ? await params.db
        .prepare(
          `SELECT id, route_key, service_key, target_topic_id
           FROM routes
           WHERE is_enabled = 1
             AND target_chat_id = ?
             AND target_topic_id IS NOT NULL
             AND target_topic_id <> ''
           ORDER BY priority ASC`,
        )
        .bind(adminChatId)
        .all<{
          id: string;
          route_key: string;
          service_key: string;
          target_topic_id: string;
        }>()
    : { results: [] };

  const affectedPrivateTopicRoutes: AffectedPrivateTopicRoute[] =
    affectedRows.results.map((r) => ({
      id: r.id,
      routeKey: r.route_key,
      serviceKey: r.service_key,
      targetTopicId: r.target_topic_id,
    }));

  const usesTopics = affectedPrivateTopicRoutes.length > 0;
  const affectedListText = affectedPrivateTopicRoutes
    .map((r) => r.routeKey)
    .join("、");
  checks.push({
    key: "private_topics",
    label: "私聊话题模式（Threaded Mode）与受影响用途",
    severity: usesTopics ? "warning" : "info",
    passed: hasTopicsEnabled || !usesTopics,
    detail: usesTopics
      ? `${hasTopicsEnabled ? "目标机器人已开启私聊话题。" : "目标机器人未开启私聊话题。"}以下绑定到管理员私聊话题的用途切换后将标记为「需重新选择位置」，不会静默误发：${affectedListText}`
      : hasTopicsEnabled
        ? "目标机器人已开启私聊话题模式（has_topics_enabled=true）。"
        : "目标机器人未开启私聊话题，当前无绑定管理员私聊话题的用途。",
  });

  // 3. Admin DM reachability (blocking if admin_private_chat_id is bound)
  if (!adminChatId) {
    checks.push({
      key: "admin_dm_reachable",
      label: "管理员私聊可达性",
      severity: "warning",
      passed: true,
      detail: "尚未绑定管理员私聊 ID（建议在「系统设置」完成 /bind 绑定）。",
    });
  } else if (!client) {
    checks.push({
      key: "admin_dm_reachable",
      label: "管理员私聊可达性",
      severity: "blocking",
      passed: false,
      detail: "无法初始化 Telegram 客户端校验管理员私聊。",
    });
  } else {
    const dmRes = await client.getChat(adminChatId);
    checks.push({
      key: "admin_dm_reachable",
      label: "管理员私聊可达性",
      severity: "blocking",
      passed: dmRes.ok,
      detail: dmRes.ok
        ? `目标机器人可访问管理员私聊（${adminChatId}）。`
        : `目标机器人尚未与管理员建立私聊（请先向新机器人发送 /start）：${dmRes.description}`,
    });
  }

  // 4. Core group & channel permissions (warning / confirmation)
  const groupRoutes = await params.db
    .prepare(
      `SELECT DISTINCT target_chat_id FROM routes
       WHERE is_enabled = 1
         AND target_chat_id IS NOT NULL
         AND target_chat_id LIKE '-%'
       LIMIT 10`,
    )
    .all<{ target_chat_id: string }>();

  if (groupRoutes.results.length === 0) {
    checks.push({
      key: "group_channel_permissions",
      label: "核心群组与频道权限核验",
      severity: "info",
      passed: true,
      detail: "当前无已启用的群组或频道路由需要额外核验。",
    });
  } else if (!client || !tgBotId) {
    checks.push({
      key: "group_channel_permissions",
      label: "核心群组与频道权限核验",
      severity: "warning",
      passed: false,
      detail: "缺少目标机器人 ID，暂无法逐群校验权限。",
    });
  } else {
    const failedChats: string[] = [];
    for (const row of groupRoutes.results) {
      const mRes = await client.getChatMember(row.target_chat_id, tgBotId);
      if (
        !mRes.ok ||
        mRes.result.status === "left" ||
        mRes.result.status === "kicked"
      ) {
        failedChats.push(row.target_chat_id);
      }
    }
    checks.push({
      key: "group_channel_permissions",
      label: "核心群组与频道权限核验",
      severity: "warning",
      passed: failedChats.length === 0,
      detail:
        failedChats.length === 0
          ? `已核验 ${groupRoutes.results.length} 个群组/频道，目标机器人均具备成员/管理员权限。`
          : `以下群组/频道目标机器人尚未加入或权限不足：${failedChats.join(", ")}`,
    });
  }

  // 5. Unfinished jobs reminder on current active bot (info)
  let pendingJobsOnCurrentBot = 0;
  let unknownJobsOnCurrentBot = 0;
  if (currentBot && currentBot.id !== targetBot.id) {
    const counts = await params.db
      .prepare(
        `SELECT
           SUM(CASE WHEN status IN ('pending', 'retry', 'leased') THEN 1 ELSE 0 END) AS pending_cnt,
           SUM(CASE WHEN status = 'unknown' THEN 1 ELSE 0 END) AS unknown_cnt
         FROM delivery_jobs
         WHERE bot_id = ?`,
      )
      .bind(currentBot.id)
      .first<{ pending_cnt: number | null; unknown_cnt: number | null }>();
    pendingJobsOnCurrentBot = counts?.pending_cnt ?? 0;
    unknownJobsOnCurrentBot = counts?.unknown_cnt ?? 0;
  }

  checks.push({
    key: "unfinished_jobs",
    label: "旧机器人未完成任务提醒",
    severity: "info",
    passed: true,
    detail: `旧机器人名下有 ${pendingJobsOnCurrentBot} 条待发/重试任务、${unknownJobsOnCurrentBot} 条 unknown 任务。切换后仅新任务走新机器人，旧任务保留原归属且严禁自动迁移。`,
  });

  const canSwitch = checks
    .filter((c) => c.severity === "blocking")
    .every((c) => c.passed);

  const refreshedTarget = (await getBotById(params.db, targetBot.id)) ?? targetBot;

  return {
    ok: true,
    data: {
      canSwitch,
      targetBot: refreshedTarget,
      currentBot,
      pendingJobsOnCurrentBot,
      unknownJobsOnCurrentBot,
      affectedPrivateTopicRoutes,
      checks,
    },
  };
}

/**
 * Execute atomic global manual bot switch or rollback (NB-D18).
 */
export async function executeGlobalBotSwitch(params: {
  db: D1Database;
  env: WorkerBindings;
  targetBotId: string;
  isRollback?: boolean;
  note?: string;
  requestId: string;
  transport?: TelegramTransport;
}): Promise<
  | { ok: true; switchLogId: string; precheck: BotSwitchPrecheckResult }
  | {
      ok: false;
      code: "NOT_FOUND" | "CONFLICT" | "PRECHECK_FAILED";
      message: string;
      precheck?: BotSwitchPrecheckResult;
    }
> {
  const preRes = await runBotSwitchPrecheck({
    db: params.db,
    env: params.env,
    targetBotId: params.targetBotId,
    transport: params.transport,
  });

  if (!preRes.ok) {
    return preRes;
  }

  const precheck = preRes.data;
  const nowIso = new Date().toISOString();
  const logId = `sw_${crypto.randomUUID().slice(0, 12)}`;

  if (!precheck.canSwitch) {
    await params.db.batch([
      params.db
        .prepare(
          `INSERT INTO bot_switch_logs (id, from_bot_id, to_bot_id, precheck_json, result, note, created_at)
           VALUES (?, ?, ?, ?, 'failed', ?, ?)`,
        )
        .bind(
          logId,
          precheck.currentBot?.id ?? null,
          precheck.targetBot.id,
          JSON.stringify(precheck.checks),
          params.note ?? "阻断项预检未通过",
          nowIso,
        ),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "bot.switch.blocked",
        entityType: "bot",
        entityId: precheck.targetBot.id,
        summary: `手动切换至 ${precheck.targetBot.botKey} 被预检阻断`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
    ]);

    return {
      ok: false,
      code: "PRECHECK_FAILED",
      message: "目标机器人未通过阻断项预检，禁止切换。",
      precheck,
    };
  }

  const resultState = params.isRollback ? "rolled_back" : "succeeded";

  const switchStmts: D1PreparedStatement[] = [
    params.db
      .prepare(
        `UPDATE bots SET status = 'standby', updated_at = ? WHERE status = 'active' AND id <> ?`,
      )
      .bind(nowIso, precheck.targetBot.id),
    params.db
      .prepare(`UPDATE bots SET status = 'active', updated_at = ? WHERE id = ?`)
      .bind(nowIso, precheck.targetBot.id),
    params.db
      .prepare(
        `UPDATE installation SET active_bot_id = ?, updated_at = ? WHERE id = 1`,
      )
      .bind(precheck.targetBot.id, nowIso),
  ];

  // UX-01 Defect #4: Invalidate old-bot private-topic routes so they return ROUTE_NOT_READY instead of silently misrouting
  for (const affected of precheck.affectedPrivateTopicRoutes) {
    switchStmts.push(
      params.db
        .prepare(
          `UPDATE routes
           SET target_chat_id = NULL, target_topic_id = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .bind(nowIso, affected.id),
    );
  }

  switchStmts.push(
    params.db
      .prepare(
        `INSERT INTO bot_switch_logs (id, from_bot_id, to_bot_id, precheck_json, result, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        logId,
        precheck.currentBot?.id ?? null,
        precheck.targetBot.id,
        JSON.stringify(precheck.checks),
        resultState,
        params.note ?? null,
        nowIso,
      ),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: params.isRollback ? "bot.switch.rollback" : "bot.switch.execute",
      entityType: "bot",
      entityId: precheck.targetBot.id,
      summary: `${params.isRollback ? "回滚" : "手动切换"}主用机器人：${precheck.currentBot?.botKey ?? "none"} -> ${precheck.targetBot.botKey}${precheck.affectedPrivateTopicRoutes.length > 0 ? `（${precheck.affectedPrivateTopicRoutes.length} 条私聊话题去向已标记需重选）` : ""}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  );

  await params.db.batch(switchStmts);

  return { ok: true, switchLogId: logId, precheck };
}

/**
 * Manually migrate selected `pending` / `retry` jobs to the current active bot (NB-D18).
 * Strictly rejects `unknown` jobs to prevent duplicate sends!
 */
export async function migrateJobsToActiveBot(params: {
  db: D1Database;
  jobIds: string[];
  requestId: string;
}): Promise<
  | { ok: true; migratedCount: number; skippedUnknownIds: string[] }
  | { ok: false; code: "BOT_NOT_CONFIGURED" | "BAD_INPUT"; message: string }
> {
  const cleanIds = Array.from(
    new Set(params.jobIds.map((id) => id.trim()).filter(Boolean)),
  ).slice(0, 50);

  if (cleanIds.length === 0) {
    return { ok: false, code: "BAD_INPUT", message: "请至少选择 1 条任务。" };
  }

  const activeBot = await getActiveBot(params.db);
  if (!activeBot) {
    return { ok: false, code: "BOT_NOT_CONFIGURED", message: "当前无生效主机器人。" };
  }

  const nowIso = new Date().toISOString();
  let migratedCount = 0;
  const skippedUnknownIds: string[] = [];

  for (const jobId of cleanIds) {
    const row = await params.db
      .prepare(`SELECT id, status, bot_id FROM delivery_jobs WHERE id = ? LIMIT 1`)
      .bind(jobId)
      .first<{ id: string; status: string; bot_id: string }>();

    if (!row) continue;
    if (row.status === "unknown") {
      skippedUnknownIds.push(row.id);
      continue;
    }
    if (row.status !== "pending" && row.status !== "retry") {
      continue;
    }
    if (row.bot_id === activeBot.id) {
      continue;
    }

    await params.db.batch([
      params.db
        .prepare(
          `UPDATE delivery_jobs
           SET bot_id = ?,
               status = 'retry',
               next_attempt_at = ?,
               last_error = '管理员人工迁移至当前主用机器人',
               updated_at = ?
           WHERE id = ? AND status IN ('pending', 'retry')`,
        )
        .bind(activeBot.id, nowIso, nowIso, row.id),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "delivery_job.migrate_bot",
        entityType: "delivery_job",
        entityId: row.id,
        summary: `人工迁移任务 ${row.id}：${row.bot_id} -> ${activeBot.id}`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
    ]);
    migratedCount += 1;
  }

  return { ok: true, migratedCount, skippedUnknownIds };
}

export async function listBotSwitchLogs(
  db: D1Database,
  limit = 20,
): Promise<BotSwitchLogRecord[]> {
  const rows = await db
    .prepare(
      `SELECT id, from_bot_id, to_bot_id, result, note, created_at
       FROM bot_switch_logs
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .bind(Math.min(Math.max(limit, 1), 50))
    .all<{
      id: string;
      from_bot_id: string | null;
      to_bot_id: string;
      result: "succeeded" | "failed" | "rolled_back";
      note: string | null;
      created_at: string;
    }>();

  return rows.results.map((r) => ({
    id: r.id,
    fromBotId: r.from_bot_id,
    toBotId: r.to_bot_id,
    result: r.result,
    note: r.note,
    createdAt: r.created_at,
  }));
}
