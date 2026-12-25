import {
  decryptCredential,
  encryptCredential,
  maskSecretHint,
} from "../../../domain/auth/crypto";
import { prepareAuditStatement } from "../../db/audit";
import type { WorkerBindings } from "../../env";

interface NbModuleConfigRow {
  id: number;
  memos_base_url: string | null;
  memos_token_enc: string | null;
  memos_token_hint: string | null;
  updated_at: string;
}

export interface ResolvedNexBridgeMemosConfig {
  baseUrl: string | null;
  token: string | null;
  tokenHint: string | null;
  source: "db" | "env" | "none";
  warning: string | null;
  updatedAt: string | null;
}

export function normalizeMemosBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  // Strip accidental trailing /api/v1 if user pasted API endpoint instead of origin
  return trimmed.replace(/\/api\/v1$/i, "");
}

export async function resolveNexBridgeMemosConfig(
  db: D1Database,
  env: WorkerBindings,
): Promise<ResolvedNexBridgeMemosConfig> {
  let row: NbModuleConfigRow | null = null;
  try {
    row = await db
      .prepare(`SELECT * FROM nb_module_config WHERE id = 1 LIMIT 1`)
      .first<NbModuleConfigRow>();
  } catch {
    // Table may not exist prior to migration 0007
  }

  const dbBaseUrl = row?.memos_base_url?.trim() || null;
  const dbToken = row?.memos_token_enc
    ? await decryptCredential(env.NEXBOT_CREDENTIALS_KEY, row.memos_token_enc)
    : null;

  const envBaseUrl = env.MEMOS_BASE_URL?.trim()
    ? normalizeMemosBaseUrl(env.MEMOS_BASE_URL)
    : null;
  const envToken = env.MEMOS_TOKEN?.trim() || null;

  const hasDbConfig = Boolean(dbBaseUrl && dbToken);
  const baseUrl = dbBaseUrl ?? envBaseUrl;
  const token = dbToken ?? envToken;

  let source: "db" | "env" | "none" = "none";
  if (hasDbConfig || (dbBaseUrl && !envBaseUrl) || (dbToken && !envToken)) {
    source = baseUrl || token ? "db" : "none";
  } else if (envBaseUrl || envToken) {
    source = "env";
  }

  const tokenHint = dbToken
    ? (row?.memos_token_hint ?? maskSecretHint(dbToken))
    : envToken
      ? maskSecretHint(envToken)
      : null;

  const warning =
    row?.memos_token_enc && !dbToken
      ? "后台保存的 Memos Token 无法解密，请检查 NEXBOT_CREDENTIALS_KEY 或重新录入。"
      : null;

  return {
    baseUrl,
    token,
    tokenHint,
    source,
    warning,
    updatedAt: row?.updated_at ?? null,
  };
}

export async function saveNexBridgeMemosConfig(params: {
  db: D1Database;
  env: WorkerBindings;
  memosBaseUrl?: string;
  memosToken?: string;
  clearToken?: boolean;
  requestId: string;
}): Promise<ResolvedNexBridgeMemosConfig> {
  const nowIso = new Date().toISOString();
  const existing = await params.db
    .prepare(`SELECT * FROM nb_module_config WHERE id = 1 LIMIT 1`)
    .first<NbModuleConfigRow>();

  let nextBaseUrl = existing?.memos_base_url ?? null;
  if (params.memosBaseUrl !== undefined) {
    const cleaned = normalizeMemosBaseUrl(params.memosBaseUrl);
    if (cleaned.length === 0) {
      nextBaseUrl = null;
    } else {
      if (!/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(cleaned)) {
        throw new Error("Memos 地址格式无效，须以 http:// 或 https:// 开头。");
      }
      nextBaseUrl = cleaned;
    }
  }

  let nextTokenEnc = existing?.memos_token_enc ?? null;
  let nextTokenHint = existing?.memos_token_hint ?? null;

  if (params.clearToken) {
    nextTokenEnc = null;
    nextTokenHint = null;
  } else if (params.memosToken !== undefined && params.memosToken.trim().length > 0) {
    const cleanToken = params.memosToken.trim().replace(/^Bearer\s+/i, "");
    if (cleanToken.length < 8) {
      throw new Error("Memos Access Token 长度无效。");
    }
    nextTokenEnc = await encryptCredential(params.env.NEXBOT_CREDENTIALS_KEY, cleanToken);
    nextTokenHint = maskSecretHint(cleanToken);
  }

  await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO nb_module_config (id, memos_base_url, memos_token_enc, memos_token_hint, updated_at)
         VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           memos_base_url = excluded.memos_base_url,
           memos_token_enc = excluded.memos_token_enc,
           memos_token_hint = excluded.memos_token_hint,
           updated_at = excluded.updated_at`,
      )
      .bind(nextBaseUrl, nextTokenEnc, nextTokenHint, nowIso),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "nexbridge.memos_config.update",
      entityType: "module_config",
      entityId: "nexbridge_builtin",
      summary: params.clearToken
        ? "清除后台保存的 Memos Token 配置"
        : `更新 NexBridge Memos 后台配置（${nextBaseUrl ?? "已清空地址"}）`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);

  return resolveNexBridgeMemosConfig(params.db, params.env);
}
