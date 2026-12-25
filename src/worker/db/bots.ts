import {
  decryptCredential,
  encryptCredential,
  generateRandomHex,
  maskSecretHint,
} from "../../domain/auth/crypto";
import type { BotRole, BotStatus, BotSummary } from "../../shared/api";
import type { WorkerBindings } from "../env";
import { prepareAuditStatement } from "./audit";

interface BotJoinRow {
  id: string;
  bot_key: string;
  display_name: string;
  role: BotRole;
  tg_bot_id: string | null;
  tg_username: string | null;
  has_topics_enabled: number;
  webhook_url: string | null;
  webhook_verified_at: string | null;
  status: BotStatus;
  created_at: string;
  updated_at: string;
  bot_token_hint: string | null;
}

interface BotSecretRow {
  bot_id: string;
  bot_token_enc: string;
  bot_token_hint: string;
  webhook_secret_enc: string;
  updated_at: string;
}

export interface ResolvedBotCredentials {
  bot: BotSummary;
  botToken: string;
  webhookSecret: string;
}

const BOT_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/;

function mapBotRow(row: BotJoinRow): BotSummary {
  return {
    id: row.id,
    botKey: row.bot_key,
    displayName: row.display_name,
    role: row.role,
    tgBotId: row.tg_bot_id,
    tgUsername: row.tg_username,
    hasTopicsEnabled: row.has_topics_enabled === 1,
    webhookUrl: row.webhook_url,
    webhookVerifiedAt: row.webhook_verified_at,
    status: row.status,
    botTokenHint: row.bot_token_hint,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function registerBot(params: {
  db: D1Database;
  env: WorkerBindings;
  botKey: string;
  displayName: string;
  role: BotRole;
  botToken: string;
  webhookSecret?: string;
  activate?: boolean;
  requestId: string;
}): Promise<BotSummary> {
  const cleanKey = params.botKey.trim().toLowerCase();
  if (!BOT_KEY_PATTERN.test(cleanKey)) {
    throw new Error("botKey 必须为 2–32 位小写字母、数字、连字符或下划线。");
  }
  const cleanName = params.displayName.trim();
  if (cleanName.length < 1 || cleanName.length > 64) {
    throw new Error("机器人显示名称长度须为 1–64 个字符。");
  }
  const cleanToken = params.botToken.trim();
  if (!/^\d{5,20}:[A-Za-z0-9_-]{20,}$/.test(cleanToken)) {
    throw new Error("Bot Token 格式无效。");
  }

  const webhookSecret = params.webhookSecret?.trim() || generateRandomHex(24);
  if (webhookSecret.length < 16) {
    throw new Error("Webhook Secret 长度至少 16 个字符。");
  }

  const [tokenEnc, secretEnc] = await Promise.all([
    encryptCredential(params.env.NEXBOT_CREDENTIALS_KEY, cleanToken),
    encryptCredential(params.env.NEXBOT_CREDENTIALS_KEY, webhookSecret),
  ]);
  const hint = maskSecretHint(cleanToken);
  const nowIso = new Date().toISOString();
  const id = `bot_${crypto.randomUUID().slice(0, 12)}`;
  const status: BotStatus = params.activate ? "active" : "standby";

  const stmts: D1PreparedStatement[] = [];
  if (params.activate) {
    stmts.push(
      params.db
        .prepare(
          `UPDATE bots SET status = 'standby', updated_at = ? WHERE status = 'active'`,
        )
        .bind(nowIso),
    );
  }

  stmts.push(
    params.db
      .prepare(
        `INSERT INTO bots (id, bot_key, display_name, role, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, cleanKey, cleanName, params.role, status, nowIso, nowIso),
    params.db
      .prepare(
        `INSERT INTO bot_secrets (bot_id, bot_token_enc, bot_token_hint, webhook_secret_enc, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(id, tokenEnc, hint, secretEnc, nowIso),
  );

  if (params.activate) {
    stmts.push(
      params.db
        .prepare(
          `UPDATE installation SET active_bot_id = ?, updated_at = ? WHERE id = 1`,
        )
        .bind(id, nowIso),
    );
  }

  stmts.push(
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "bot.register",
      entityType: "bot",
      entityId: id,
      summary: `登记机器人 ${cleanName} (${cleanKey}, role=${params.role}, status=${status})`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  );

  await params.db.batch(stmts);
  const created = await getBotById(params.db, id);
  if (!created) {
    throw new Error("登记机器人后读取记录失败。");
  }
  return created;
}

export async function listBots(db: D1Database): Promise<BotSummary[]> {
  const rows = await db
    .prepare(
      `SELECT b.*, s.bot_token_hint
       FROM bots b
       LEFT JOIN bot_secrets s ON s.bot_id = b.id
       ORDER BY CASE b.status WHEN 'active' THEN 0 WHEN 'standby' THEN 1 ELSE 2 END, b.created_at ASC`,
    )
    .all<BotJoinRow>();
  return rows.results.map(mapBotRow);
}

export async function getBotById(
  db: D1Database,
  botId: string,
): Promise<BotSummary | null> {
  const row = await db
    .prepare(
      `SELECT b.*, s.bot_token_hint
       FROM bots b
       LEFT JOIN bot_secrets s ON s.bot_id = b.id
       WHERE b.id = ? LIMIT 1`,
    )
    .bind(botId)
    .first<BotJoinRow>();
  return row ? mapBotRow(row) : null;
}

export async function getBotByKey(
  db: D1Database,
  botKey: string,
): Promise<BotSummary | null> {
  const row = await db
    .prepare(
      `SELECT b.*, s.bot_token_hint
       FROM bots b
       LEFT JOIN bot_secrets s ON s.bot_id = b.id
       WHERE b.bot_key = ? LIMIT 1`,
    )
    .bind(botKey.trim().toLowerCase())
    .first<BotJoinRow>();
  return row ? mapBotRow(row) : null;
}

export async function getActiveBot(db: D1Database): Promise<BotSummary | null> {
  const row = await db
    .prepare(
      `SELECT b.*, s.bot_token_hint
       FROM bots b
       LEFT JOIN bot_secrets s ON s.bot_id = b.id
       WHERE b.status = 'active' LIMIT 1`,
    )
    .first<BotJoinRow>();
  return row ? mapBotRow(row) : null;
}

export async function resolveBotCredentialsById(
  db: D1Database,
  env: WorkerBindings,
  botId: string,
): Promise<ResolvedBotCredentials | null> {
  const [bot, secretRow] = await Promise.all([
    getBotById(db, botId),
    db
      .prepare(`SELECT * FROM bot_secrets WHERE bot_id = ? LIMIT 1`)
      .bind(botId)
      .first<BotSecretRow>(),
  ]);

  if (!bot || !secretRow) return null;

  const [botToken, webhookSecret] = await Promise.all([
    decryptCredential(env.NEXBOT_CREDENTIALS_KEY, secretRow.bot_token_enc),
    decryptCredential(env.NEXBOT_CREDENTIALS_KEY, secretRow.webhook_secret_enc),
  ]);

  if (!botToken || !webhookSecret) {
    return null;
  }

  return { bot, botToken, webhookSecret };
}

export async function resolveBotCredentialsByKey(
  db: D1Database,
  env: WorkerBindings,
  botKey: string,
): Promise<ResolvedBotCredentials | null> {
  const bot = await getBotByKey(db, botKey);
  if (!bot) return null;
  return resolveBotCredentialsById(db, env, bot.id);
}

export async function setBotStatus(params: {
  db: D1Database;
  botId: string;
  status: BotStatus;
  requestId: string;
}): Promise<BotSummary> {
  const existing = await getBotById(params.db, params.botId);
  if (!existing) {
    throw new Error("目标机器人不存在。");
  }

  const nowIso = new Date().toISOString();
  const stmts: D1PreparedStatement[] = [];

  if (params.status === "active") {
    stmts.push(
      params.db
        .prepare(
          `UPDATE bots SET status = 'standby', updated_at = ? WHERE status = 'active' AND id <> ?`,
        )
        .bind(nowIso, params.botId),
      params.db
        .prepare(
          `UPDATE installation SET active_bot_id = ?, updated_at = ? WHERE id = 1`,
        )
        .bind(params.botId, nowIso),
    );
  } else if (existing.status === "active") {
    stmts.push(
      params.db
        .prepare(
          `UPDATE installation SET active_bot_id = NULL, updated_at = ? WHERE id = 1 AND active_bot_id = ?`,
        )
        .bind(nowIso, params.botId),
    );
  }

  stmts.push(
    params.db
      .prepare(`UPDATE bots SET status = ?, updated_at = ? WHERE id = ?`)
      .bind(params.status, nowIso, params.botId),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "bot.status.update",
      entityType: "bot",
      entityId: params.botId,
      summary: `更新机器人 ${existing.botKey} 状态：${existing.status} -> ${params.status}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  );

  await params.db.batch(stmts);
  const updated = await getBotById(params.db, params.botId);
  if (!updated) throw new Error("更新机器人状态后读取失败。");
  return updated;
}

export async function updateBotIdentityMetadata(params: {
  db: D1Database;
  botId: string;
  tgBotId: string;
  tgUsername: string | null;
  hasTopicsEnabled: boolean;
  webhookUrl?: string | null;
  webhookVerifiedAt?: string | null;
}): Promise<void> {
  const nowIso = new Date().toISOString();
  await params.db
    .prepare(
      `UPDATE bots
       SET tg_bot_id = ?,
           tg_username = ?,
           has_topics_enabled = ?,
           webhook_url = COALESCE(?, webhook_url),
           webhook_verified_at = COALESCE(?, webhook_verified_at),
           updated_at = ?
       WHERE id = ?`,
    )
    .bind(
      params.tgBotId,
      params.tgUsername,
      params.hasTopicsEnabled ? 1 : 0,
      params.webhookUrl ?? null,
      params.webhookVerifiedAt ?? null,
      nowIso,
      params.botId,
    )
    .run();
}

export async function updateBotConfiguration(params: {
  db: D1Database;
  env: WorkerBindings;
  botId: string;
  botKey?: string;
  displayName?: string;
  role?: BotRole;
  botToken?: string;
  requestId: string;
}): Promise<BotSummary> {
  const existing = await getBotById(params.db, params.botId);
  if (!existing) {
    throw new Error("机器人不存在。");
  }

  const nextKey =
    params.botKey !== undefined
      ? params.botKey.trim().toLowerCase()
      : existing.botKey;
  if (!BOT_KEY_PATTERN.test(nextKey)) {
    throw new Error("botKey 必须为 2–32 位小写字母、数字、连字符或下划线。");
  }

  if (nextKey !== existing.botKey) {
    const dup = await params.db
      .prepare(`SELECT id FROM bots WHERE bot_key = ? AND id <> ? LIMIT 1`)
      .bind(nextKey, params.botId)
      .first<{ id: string }>();
    if (dup) {
      throw new Error(`机器人标识 ${nextKey} 已被其他机器人占用。`);
    }
  }

  const nextName =
    params.displayName !== undefined
      ? params.displayName.trim()
      : existing.displayName;
  if (nextName.length < 1 || nextName.length > 64) {
    throw new Error("机器人显示名称长度须为 1–64 个字符。");
  }

  const nextRole: BotRole =
    params.role === "primary" || params.role === "backup" || params.role === "other"
      ? params.role
      : existing.role;

  const nowIso = new Date().toISOString();
  const keyChanged = nextKey !== existing.botKey;
  const stmts: D1PreparedStatement[] = [
    params.db
      .prepare(
        `UPDATE bots
         SET bot_key = ?,
             display_name = ?,
             role = ?,
             webhook_url = CASE WHEN ? = 1 THEN NULL ELSE webhook_url END,
             webhook_verified_at = CASE WHEN ? = 1 THEN NULL ELSE webhook_verified_at END,
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        nextKey,
        nextName,
        nextRole,
        keyChanged ? 1 : 0,
        keyChanged ? 1 : 0,
        nowIso,
        params.botId,
      ),
  ];

  const cleanToken = params.botToken?.trim() ?? "";
  if (cleanToken) {
    if (!/^\d{5,20}:[A-Za-z0-9_-]{20,}$/.test(cleanToken)) {
      throw new Error("Bot Token 格式无效。");
    }
    const tokenEnc = await encryptCredential(
      params.env.NEXBOT_CREDENTIALS_KEY,
      cleanToken,
    );
    const hint = maskSecretHint(cleanToken);
    stmts.push(
      params.db
        .prepare(
          `UPDATE bot_secrets
           SET bot_token_enc = ?, bot_token_hint = ?, updated_at = ?
           WHERE bot_id = ?`,
        )
        .bind(tokenEnc, hint, nowIso, params.botId),
    );
  }

  stmts.push(
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "bot.update",
      entityType: "bot",
      entityId: params.botId,
      summary: `更新机器人 ${nextName}（${nextKey}）${cleanToken ? "及凭据 Token" : ""}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  );

  await params.db.batch(stmts);
  const updated = await getBotById(params.db, params.botId);
  if (!updated) throw new Error("更新机器人配置后读取失败。");
  return updated;
}
