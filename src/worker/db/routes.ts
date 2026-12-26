import type { InstallationState } from "../../domain/system/schema";
import { prepareAuditStatement } from "./audit";

export type ChatTargetType =
  | "private"
  | "private_topic"
  | "group"
  | "supergroup"
  | "channel";

export type RouteDirection = "inbound" | "outbound" | "bidirectional";
export type RouteAccessPolicy =
  | "admin_only"
  | "bound_group"
  | "allowlist"
  | "public_contact";

export interface ChatTargetRecord {
  id: string;
  botId: string;
  chatId: string;
  topicId: string | null;
  topicKey: string;
  chatType: ChatTargetType;
  title: string;
  topicTitle: string;
  botCanSend: boolean;
  botCanPin: boolean;
  isActive: boolean;
  autoDeleteHours: number | null;
  lastSeenAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface RouteRecord {
  id: string;
  routeKey: string;
  serviceKey: string;
  direction: RouteDirection;
  targetChatId: string | null;
  targetTopicId: string | null;
  commandPatterns: string[];
  accessPolicy: RouteAccessPolicy;
  allowlistTgIds: string[];
  priority: number;
  isEnabled: boolean;
  createdAt: string;
  updatedAt: string;
}

interface ChatTargetRow {
  id: string;
  bot_id: string;
  chat_id: string;
  topic_id: string | null;
  topic_key: string;
  chat_type: ChatTargetType;
  title: string;
  topic_title: string;
  bot_can_send: number;
  bot_can_pin: number;
  is_active: number;
  auto_delete_hours?: number | null;
  last_seen_at: string;
  created_at: string;
  updated_at: string;
}

interface RouteRow {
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
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
    }
  } catch {
    // ignore
  }
  return [];
}

function mapChatTargetRow(row: ChatTargetRow): ChatTargetRecord {
  return {
    id: row.id,
    botId: row.bot_id,
    chatId: row.chat_id,
    topicId: row.topic_id,
    topicKey: row.topic_key,
    chatType: row.chat_type,
    title: row.title,
    topicTitle: row.topic_title,
    botCanSend: row.bot_can_send === 1,
    botCanPin: row.bot_can_pin === 1,
    isActive: row.is_active === 1,
    autoDeleteHours: row.auto_delete_hours ?? null,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRouteRow(row: RouteRow): RouteRecord {
  return {
    id: row.id,
    routeKey: row.route_key,
    serviceKey: row.service_key,
    direction: row.direction,
    targetChatId: row.target_chat_id,
    targetTopicId: row.target_topic_id,
    commandPatterns: parseJsonStringArray(row.command_patterns_json),
    accessPolicy: row.access_policy,
    allowlistTgIds: parseJsonStringArray(row.allowlist_tg_ids_json),
    priority: row.priority,
    isEnabled: row.is_enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function normalizeChatTargetType(
  rawType: string,
  hasTopicId: boolean,
): ChatTargetType {
  if (rawType === "private") {
    return hasTopicId ? "private_topic" : "private";
  }
  if (rawType === "group" || rawType === "supergroup" || rawType === "channel") {
    return rawType;
  }
  return "group";
}

export async function upsertChatTarget(params: {
  db: D1Database;
  botId: string;
  chatId: string;
  topicId?: string | null;
  chatType: ChatTargetType;
  title?: string | null;
  topicTitle?: string | null;
  botCanSend?: boolean;
  botCanPin?: boolean;
  isActive?: boolean;
}): Promise<ChatTargetRecord> {
  const nowIso = new Date().toISOString();
  const topicId = params.topicId?.trim() || null;
  const topicKey = topicId ?? "";
  const id = `cht_${crypto.randomUUID().slice(0, 12)}`;

  await params.db
    .prepare(
      `INSERT INTO chat_targets (
         id, bot_id, chat_id, topic_id, topic_key, chat_type,
         title, topic_title, bot_can_send, bot_can_pin, is_active,
         last_seen_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(bot_id, chat_id, topic_key) DO UPDATE SET
         chat_type = excluded.chat_type,
         title = CASE WHEN excluded.title <> '' THEN excluded.title ELSE chat_targets.title END,
         topic_title = CASE WHEN excluded.topic_title <> '' THEN excluded.topic_title ELSE chat_targets.topic_title END,
         bot_can_send = excluded.bot_can_send,
         bot_can_pin = excluded.bot_can_pin,
         is_active = excluded.is_active,
         last_seen_at = excluded.last_seen_at,
         updated_at = excluded.updated_at`,
    )
    .bind(
      id,
      params.botId,
      params.chatId,
      topicId,
      topicKey,
      params.chatType,
      params.title?.trim() ?? "",
      params.topicTitle?.trim() ?? "",
      params.botCanSend === false ? 0 : 1,
      params.botCanPin ? 1 : 0,
      params.isActive === false ? 0 : 1,
      nowIso,
      nowIso,
      nowIso,
    )
    .run();

  const row = await params.db
    .prepare(
      `SELECT * FROM chat_targets WHERE bot_id = ? AND chat_id = ? AND topic_key = ? LIMIT 1`,
    )
    .bind(params.botId, params.chatId, topicKey)
    .first<ChatTargetRow>();

  if (!row) {
    throw new Error("写入会话目标后读取失败。");
  }
  return mapChatTargetRow(row);
}

/**
 * Migrate group -> supergroup (-100...) across chat_targets, routes, logical_messages, and callback_tokens.
 */
export async function migrateGroupChatId(params: {
  db: D1Database;
  botId: string;
  oldChatId: string;
  newChatId: string;
  requestId: string;
}): Promise<void> {
  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db
      .prepare(
        `UPDATE chat_targets
         SET chat_id = ?, chat_type = 'supergroup', updated_at = ?
         WHERE bot_id = ? AND chat_id = ?
           AND NOT EXISTS (
             SELECT 1 FROM chat_targets existing
             WHERE existing.bot_id = chat_targets.bot_id
               AND existing.chat_id = ?
               AND existing.topic_key = chat_targets.topic_key
           )`,
      )
      .bind(params.newChatId, nowIso, params.botId, params.oldChatId, params.newChatId),
    params.db
      .prepare(
        `DELETE FROM chat_targets WHERE bot_id = ? AND chat_id = ?`,
      )
      .bind(params.botId, params.oldChatId),
    params.db
      .prepare(
        `UPDATE routes SET target_chat_id = ?, updated_at = ? WHERE target_chat_id = ?`,
      )
      .bind(params.newChatId, nowIso, params.oldChatId),
    params.db
      .prepare(
        `UPDATE logical_messages SET chat_id = ?, updated_at = ? WHERE bot_id = ? AND chat_id = ?`,
      )
      .bind(params.newChatId, nowIso, params.botId, params.oldChatId),
    params.db
      .prepare(
        `UPDATE callback_tokens SET bound_chat_id = ? WHERE bot_id = ? AND bound_chat_id = ?`,
      )
      .bind(params.newChatId, params.botId, params.oldChatId),
    prepareAuditStatement(params.db, {
      actor: "system",
      action: "chat.group_migrated",
      entityType: "chat_target",
      entityId: params.newChatId,
      summary: `普通群 ${params.oldChatId} 升级为超级群 ${params.newChatId}，已自动迁移路由与逻辑消息映射`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
}

export async function validateRouteConfiguration(params: {
  db: D1Database;
  serviceKey: string;
  direction: RouteDirection;
  targetChatId: string | null;
  commandPatterns: string[];
}): Promise<{ ok: true } | { ok: false; message: string }> {
  const cleanServiceKey = params.serviceKey.trim().toLowerCase();
  const svcRow = await params.db
    .prepare(`SELECT 1 AS hit FROM services WHERE service_key = ? LIMIT 1`)
    .bind(cleanServiceKey)
    .first<{ hit: number }>();
  if (!svcRow) {
    return {
      ok: false,
      message: `归属应用「${cleanServiceKey || "空"}」不存在，请先在「应用」中创建或选择已有应用。`,
    };
  }

  const hasTarget = Boolean(params.targetChatId?.trim());
  if (
    (params.direction === "outbound" || params.direction === "bidirectional") &&
    !hasTarget
  ) {
    return {
      ok: false,
      message: "发送类消息去向必须选择目标收发位置。",
    };
  }

  if (
    params.direction === "inbound" &&
    !hasTarget &&
    params.commandPatterns.length === 0
  ) {
    return {
      ok: false,
      message: "仅接收消息且未指定收发位置时，必须填写至少一个触发命令。",
    };
  }

  return { ok: true };
}

export async function createRoute(params: {
  db: D1Database;
  routeKey: string;
  serviceKey: string;
  direction: RouteDirection;
  targetChatId?: string | null;
  targetTopicId?: string | null;
  commandPatterns?: string[];
  accessPolicy?: RouteAccessPolicy;
  allowlistTgIds?: string[];
  priority?: number;
  isEnabled?: boolean;
  requestId: string;
}): Promise<RouteRecord> {
  const cleanRouteKey = params.routeKey.trim();
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/i.test(cleanRouteKey)) {
    throw new Error("routeKey 格式无效（2–64 位字母、数字、点、连字符或下划线）。");
  }

  const normalizedCommands = (params.commandPatterns ?? [])
    .map((c) => c.trim().toLowerCase().replace(/^\//, ""))
    .filter(Boolean);
  const cleanTargetChatId = params.targetChatId?.trim() || null;

  const check = await validateRouteConfiguration({
    db: params.db,
    serviceKey: params.serviceKey,
    direction: params.direction,
    targetChatId: cleanTargetChatId,
    commandPatterns: normalizedCommands,
  });
  if (!check.ok) {
    throw new Error(check.message);
  }

  const id = `rte_${crypto.randomUUID().slice(0, 12)}`;
  const nowIso = new Date().toISOString();

  await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO routes (
           id, route_key, service_key, direction, target_chat_id, target_topic_id,
           command_patterns_json, access_policy, allowlist_tg_ids_json, priority,
           is_enabled, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        cleanRouteKey,
        params.serviceKey.trim().toLowerCase(),
        params.direction,
        cleanTargetChatId,
        params.targetTopicId?.trim() || null,
        JSON.stringify(normalizedCommands),
        params.accessPolicy ?? "admin_only",
        JSON.stringify((params.allowlistTgIds ?? []).map((x) => x.trim())),
        params.priority ?? 100,
        params.isEnabled === false ? 0 : 1,
        nowIso,
        nowIso,
      ),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "route.create",
      entityType: "route",
      entityId: id,
      summary: `创建消息路由 ${cleanRouteKey} -> ${params.serviceKey} (policy=${params.accessPolicy ?? "admin_only"})`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);

  const created = await getRouteByKey(params.db, cleanRouteKey);
  if (!created) {
    throw new Error("创建路由后读取失败。");
  }
  return created;
}

export async function getRouteByKey(
  db: D1Database,
  routeKey: string,
): Promise<RouteRecord | null> {
  const row = await db
    .prepare(`SELECT * FROM routes WHERE route_key = ? LIMIT 1`)
    .bind(routeKey.trim())
    .first<RouteRow>();
  return row ? mapRouteRow(row) : null;
}

export async function findOutboundRouteForServiceByChat(params: {
  db: D1Database;
  serviceKey: string;
  targetChatId: string;
  targetTopicId?: string | null;
}): Promise<RouteRecord | null> {
  const topicId = params.targetTopicId?.trim() || null;
  if (topicId) {
    const exact = await params.db
      .prepare(
        `SELECT * FROM routes
         WHERE service_key = ?
           AND target_chat_id = ?
           AND target_topic_id = ?
           AND is_enabled = 1
           AND direction IN ('outbound', 'bidirectional')
         ORDER BY priority ASC, created_at ASC
         LIMIT 1`,
      )
      .bind(params.serviceKey, params.targetChatId.trim(), topicId)
      .first<RouteRow>();
    if (exact) return mapRouteRow(exact);
  }

  const row = await params.db
    .prepare(
      `SELECT * FROM routes
       WHERE service_key = ?
         AND target_chat_id = ?
         AND is_enabled = 1
         AND direction IN ('outbound', 'bidirectional')
       ORDER BY
         CASE WHEN target_topic_id IS NULL THEN 0 ELSE 1 END ASC,
         priority ASC,
         created_at ASC
       LIMIT 1`,
    )
    .bind(params.serviceKey, params.targetChatId.trim())
    .first<RouteRow>();
  return row ? mapRouteRow(row) : null;
}

export async function listEnabledInboundRoutes(
  db: D1Database,
): Promise<RouteRecord[]> {
  const rows = await db
    .prepare(
      `SELECT * FROM routes
       WHERE is_enabled = 1
         AND direction IN ('inbound', 'bidirectional')
       ORDER BY priority ASC, created_at ASC`,
    )
    .all<RouteRow>();
  return rows.results.map(mapRouteRow);
}

export async function listSubscribedRoutesForChat(
  db: D1Database,
  chatId: string,
): Promise<RouteRecord[]> {
  const rows = await db
    .prepare(
      `SELECT * FROM routes
       WHERE is_enabled = 1
         AND direction IN ('inbound', 'bidirectional')
         AND target_chat_id = ?
       ORDER BY priority ASC, created_at ASC`,
    )
    .bind(chatId)
    .all<RouteRow>();
  return rows.results.map(mapRouteRow);
}

/**
 * Level 5: Select the best matching route for (chat_id, topic_id) without shadowing
 * sibling command routes in the same chat/topic (UX-01 Defect #3).
 * Topic-level routes always take precedence over chat-level routes.
 */
export function selectBestChatTopicRoute(params: {
  routes: RouteRecord[];
  chatId: string;
  topicId: string | null;
  command: string | null;
}): RouteRecord | null {
  const cleanCmd = params.command?.trim().toLowerCase().replace(/^\//, "") || null;

  const pickFromCandidates = (candidates: RouteRecord[]): RouteRecord | null => {
    if (candidates.length === 0) return null;
    if (cleanCmd) {
      const cmdMatch = candidates.find((r) => r.commandPatterns.includes(cleanCmd));
      if (cmdMatch) return cmdMatch;
      return candidates.find((r) => r.commandPatterns.length === 0) ?? null;
    }
    return candidates.find((r) => r.commandPatterns.length === 0) ?? null;
  };

  // Tier 1: Exact chat + exact topic candidates
  if (params.topicId) {
    const topicCandidates = params.routes.filter(
      (r) => r.targetChatId === params.chatId && r.targetTopicId === params.topicId,
    );
    const hit = pickFromCandidates(topicCandidates);
    if (hit) return hit;
  }

  // Tier 2: Chat-level candidates (no specific topic)
  const chatCandidates = params.routes.filter(
    (r) =>
      r.targetChatId === params.chatId &&
      (r.targetTopicId === null || r.targetTopicId === ""),
  );
  return pickFromCandidates(chatCandidates);
}

export function matchExactChatTopicRoute(
  routes: RouteRecord[],
  chatId: string,
  topicId: string | null,
): RouteRecord | null {
  return selectBestChatTopicRoute({ routes, chatId, topicId, command: null });
}

/**
 * Level 6: Exact command route matching (by normalized command name without leading slash).
 */
export function matchExactCommandRoute(
  routes: RouteRecord[],
  command: string,
  chatId: string | null,
): RouteRecord | null {
  const cleanCmd = command.trim().toLowerCase().replace(/^\//, "");
  if (!cleanCmd) return null;

  // Prefer route bound to this chat if available, then global command route (targetChatId == null)
  const chatScoped = chatId
    ? routes.find(
        (r) =>
          r.targetChatId === chatId &&
          r.commandPatterns.includes(cleanCmd),
      )
    : undefined;
  if (chatScoped) return chatScoped;

  return (
    routes.find(
      (r) =>
        r.targetChatId === null &&
        r.commandPatterns.includes(cleanCmd),
    ) ?? null
  );
}

/**
 * Default-deny access policy evaluation for inbound routes (NB-D16 / NB-D17 / SUP-03).
 */
export function evaluateRouteAccessPolicy(params: {
  route: RouteRecord;
  actorTgUserId: string | null;
  chatId: string | null;
  chatType: string | null;
  installation: InstallationState;
}): { allowed: true } | { allowed: false; reason: string } {
  const { route, actorTgUserId, chatId, chatType, installation } = params;
  const isAdmin =
    Boolean(installation.adminTgUserId) &&
    actorTgUserId === installation.adminTgUserId;

  switch (route.accessPolicy) {
    case "admin_only": {
      if (isAdmin) return { allowed: true };
      return { allowed: false, reason: "仅管理员可访问该私人业务路由。" };
    }
    case "bound_group": {
      const isGroup = chatType === "group" || chatType === "supergroup";
      if (isGroup && route.targetChatId && chatId === route.targetChatId) {
        return { allowed: true };
      }
      if (isAdmin) return { allowed: true };
      return { allowed: false, reason: "该路由仅允许在已绑定群组内访问。" };
    }
    case "allowlist": {
      if (isAdmin) return { allowed: true };
      if (actorTgUserId && route.allowlistTgIds.includes(actorTgUserId)) {
        return { allowed: true };
      }
      // Empty allowlist MUST deny by default (fixes NexBridge blank-allowlist flaw)
      return { allowed: false, reason: "当前用户不在该路由白名单中。" };
    }
    case "public_contact": {
      return { allowed: true };
    }
    default: {
      return { allowed: false, reason: "未知访问策略，默认拒绝。" };
    }
  }
}
