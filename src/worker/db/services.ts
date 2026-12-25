import {
  decryptCredential,
  encryptCredential,
  generateRandomHex,
  sha256Hex,
  timingSafeEqualStrings,
} from "../../domain/auth/crypto";
import type { WorkerBindings } from "../env";
import { prepareAuditStatement } from "./audit";

export type ServiceKind = "builtin" | "service_binding" | "http";

export type ServiceAction =
  | "send"
  | "edit"
  | "pin"
  | "media_read"
  | "media_write"
  | "callback_handle"
  | "lookup_member";

export interface ServiceRecord {
  id: string;
  serviceKey: string;
  displayName: string;
  kind: ServiceKind;
  bindingName: string | null;
  endpointUrl: string | null;
  apiTokenHash: string | null;
  callbackSecretEnc: string | null;
  allowedActions: string[];
  allowedRouteKeys: string[];
  isEnabled: boolean;
  createdAt: string;
  updatedAt: string;
}

interface ServiceRow {
  id: string;
  service_key: string;
  display_name: string;
  kind: ServiceKind;
  binding_name: string | null;
  endpoint_url: string | null;
  api_token_hash: string | null;
  callback_secret_enc: string | null;
  allowed_actions_json: string;
  allowed_route_keys_json: string;
  is_enabled: number;
  created_at: string;
  updated_at: string;
}

const SERVICE_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{1,31}$/;

function parseStringArrayJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
    }
  } catch {
    // ignore invalid json
  }
  return [];
}

function mapServiceRow(row: ServiceRow): ServiceRecord {
  return {
    id: row.id,
    serviceKey: row.service_key,
    displayName: row.display_name,
    kind: row.kind,
    bindingName: row.binding_name,
    endpointUrl: row.endpoint_url,
    apiTokenHash: row.api_token_hash,
    callbackSecretEnc: row.callback_secret_enc,
    allowedActions: parseStringArrayJson(row.allowed_actions_json),
    allowedRouteKeys: parseStringArrayJson(row.allowed_route_keys_json),
    isEnabled: row.is_enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function registerService(params: {
  db: D1Database;
  env: WorkerBindings;
  serviceKey: string;
  displayName: string;
  kind: ServiceKind;
  bindingName?: string | null;
  endpointUrl?: string | null;
  apiToken?: string;
  callbackSecret?: string;
  allowedActions: string[];
  allowedRouteKeys: string[];
  isEnabled?: boolean;
  requestId: string;
}): Promise<{ service: ServiceRecord; apiToken: string; callbackSecret: string }> {
  const cleanKey = params.serviceKey.trim().toLowerCase();
  if (!SERVICE_KEY_PATTERN.test(cleanKey)) {
    throw new Error("serviceKey 必须为 2–32 位小写字母、数字、连字符或下划线。");
  }
  const cleanName = params.displayName.trim();
  if (cleanName.length < 1 || cleanName.length > 64) {
    throw new Error("服务显示名称长度须为 1–64 个字符。");
  }

  const apiToken = params.apiToken?.trim() || `nxb_svc_${generateRandomHex(24)}`;
  const callbackSecret = params.callbackSecret?.trim() || generateRandomHex(24);
  const [tokenHash, callbackSecretEnc] = await Promise.all([
    sha256Hex(apiToken),
    encryptCredential(params.env.NEXBOT_CREDENTIALS_KEY, callbackSecret),
  ]);

  const id = `svc_${crypto.randomUUID().slice(0, 12)}`;
  const nowIso = new Date().toISOString();

  await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO services (
           id, service_key, display_name, kind, binding_name, endpoint_url,
           api_token_hash, callback_secret_enc, allowed_actions_json, allowed_route_keys_json,
           is_enabled, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        cleanKey,
        cleanName,
        params.kind,
        params.bindingName ?? null,
        params.endpointUrl ?? null,
        tokenHash,
        callbackSecretEnc,
        JSON.stringify(params.allowedActions),
        JSON.stringify(params.allowedRouteKeys),
        params.isEnabled === false ? 0 : 1,
        nowIso,
        nowIso,
      ),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "service.register",
      entityType: "service",
      entityId: id,
      summary: `登记服务 ${cleanName} (${cleanKey}, kind=${params.kind})`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);

  const created = await getServiceByKey(params.db, cleanKey);
  if (!created) {
    throw new Error("登记服务后读取记录失败。");
  }

  return { service: created, apiToken, callbackSecret };
}

export async function getServiceByKey(
  db: D1Database,
  serviceKey: string,
): Promise<ServiceRecord | null> {
  const row = await db
    .prepare(`SELECT * FROM services WHERE service_key = ? LIMIT 1`)
    .bind(serviceKey.trim().toLowerCase())
    .first<ServiceRow>();
  return row ? mapServiceRow(row) : null;
}

export async function resolveServiceCallbackSecret(
  env: WorkerBindings,
  service: ServiceRecord,
): Promise<string | null> {
  return decryptCredential(env.NEXBOT_CREDENTIALS_KEY, service.callbackSecretEnc);
}

/**
 * Authenticate a `/api/gw/v1/*` request using `X-NexBot-Service` + `Authorization: Bearer <token>`.
 */
export async function authenticateServiceRequest(params: {
  db: D1Database;
  serviceHeader: string | null;
  authorizationHeader: string | null;
}): Promise<
  | { ok: true; service: ServiceRecord }
  | { ok: false; message: string }
> {
  const serviceKey = params.serviceHeader?.trim().toLowerCase() ?? "";
  if (!serviceKey) {
    return { ok: false, message: "缺少 X-NexBot-Service 请求头。" };
  }

  const auth = params.authorizationHeader?.trim() ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(auth);
  const token = match?.[1]?.trim() ?? "";
  if (!token) {
    return { ok: false, message: "缺少有效的 Authorization Bearer 令牌。" };
  }

  const service = await getServiceByKey(params.db, serviceKey);
  if (!service || !service.isEnabled || !service.apiTokenHash) {
    return { ok: false, message: "服务未注册、已停用或未配置访问令牌。" };
  }

  const providedHash = await sha256Hex(token);
  const valid = await timingSafeEqualStrings(providedHash, service.apiTokenHash);
  if (!valid) {
    return { ok: false, message: "服务认证令牌无效。" };
  }

  return { ok: true, service };
}

/**
 * Enforce per-service capability & route scope (API-CONTRACT §1.2).
 */
export function checkServiceScope(
  service: ServiceRecord,
  requirement: { action?: ServiceAction; routeKey?: string | null },
): { ok: true } | { ok: false; reason: string } {
  if (requirement.action) {
    const allowed =
      service.allowedActions.includes("*") ||
      service.allowedActions.includes(requirement.action);
    if (!allowed) {
      return {
        ok: false,
        reason: `服务 ${service.serviceKey} 无权执行操作 ${requirement.action}。`,
      };
    }
  }

  if (requirement.routeKey) {
    const targetRouteKey = requirement.routeKey;
    const allowed = service.allowedRouteKeys.some((pattern) => {
      if (pattern === "*" || pattern === targetRouteKey) return true;
      if (pattern.endsWith("*")) {
        return targetRouteKey.startsWith(pattern.slice(0, -1));
      }
      return false;
    });
    if (!allowed) {
      return {
        ok: false,
        reason: `服务 ${service.serviceKey} 无权访问逻辑路由键 ${requirement.routeKey}。`,
      };
    }
  }

  return { ok: true };
}
