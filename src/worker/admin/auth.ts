import type { Context } from "hono";
import {
  generateRandomHex,
  KDF_ALGORITHM,
  KDF_ITERATIONS,
  KDF_KEY_BYTES,
  KDF_SALT_BYTES,
  sha256Hex,
  timingSafeEqualStrings,
} from "../../domain/auth/crypto";
import { prepareAuditStatement } from "../db/audit";
import { readInstallationState } from "../db/installation";
import { resolveRuntimeConfig, type WorkerBindings } from "../env";
import { jsonErrorResponse } from "../http/errors";

export const SESSION_COOKIE_NAME = "nexbot_session";
const MIN_PASSWORD_LENGTH = 12;
const SHORT_SESSION_SECONDS = 12 * 3600;
const REMEMBER_SESSION_SECONDS = 30 * 24 * 3600;

export interface AuthenticatedAdminSession {
  sessionId: string;
  csrfToken: string;
  rememberMe: boolean;
  expiresAt: string;
}

interface OwnerPasswordRow {
  owner_password_algorithm: string | null;
  owner_password_iterations: number | null;
  owner_password_salt_hex: string | null;
  owner_password_hash_hex: string | null;
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

async function derivePbkdf2Hex(
  password: string,
  saltHex: string,
  iterations: number,
): Promise<string> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: hexToBytes(saltHex) as BufferSource,
      iterations,
      hash: "SHA-256",
    },
    keyMaterial,
    KDF_KEY_BYTES * 8,
  );
  return bytesToHex(new Uint8Array(bits));
}

export async function hashOwnerPassword(password: string): Promise<{
  algorithm: string;
  iterations: number;
  saltHex: string;
  hashHex: string;
}> {
  const saltHex = generateRandomHex(KDF_SALT_BYTES);
  const hashHex = await derivePbkdf2Hex(password, saltHex, KDF_ITERATIONS);
  return {
    algorithm: KDF_ALGORITHM,
    iterations: KDF_ITERATIONS,
    saltHex,
    hashHex,
  };
}

export async function verifyOwnerPassword(
  password: string,
  stored: OwnerPasswordRow,
): Promise<boolean> {
  if (
    !stored.owner_password_salt_hex ||
    !stored.owner_password_hash_hex ||
    !stored.owner_password_iterations
  ) {
    return false;
  }
  const derived = await derivePbkdf2Hex(
    password,
    stored.owner_password_salt_hex,
    stored.owner_password_iterations,
  );
  return timingSafeEqualStrings(derived, stored.owner_password_hash_hex);
}

export function validateNewPassword(password: string): string | null {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    return `管理员密码长度至少需要 ${MIN_PASSWORD_LENGTH} 个字符。`;
  }
  if (password.length > 128) {
    return "管理员密码长度不能超过 128 个字符。";
  }
  return null;
}

export async function readOwnerPasswordRecord(
  db: D1Database,
): Promise<OwnerPasswordRow | null> {
  const row = await db
    .prepare(
      `SELECT owner_password_algorithm, owner_password_iterations,
              owner_password_salt_hex, owner_password_hash_hex
       FROM installation WHERE id = 1 LIMIT 1`,
    )
    .first<OwnerPasswordRow>();
  return row ?? null;
}

export function isOwnerInitialized(row: OwnerPasswordRow | null): boolean {
  return Boolean(row?.owner_password_hash_hex && row?.owner_password_salt_hex);
}

export function parseCookieValue(
  cookieHeader: string | null | undefined,
  name: string,
): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(eqIdx + 1).trim());
    }
  }
  return null;
}

export function buildSessionSetCookieHeader(params: {
  rawToken: string;
  maxAgeSeconds: number;
  isSecure: boolean;
}): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(params.rawToken)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${params.maxAgeSeconds}`,
  ];
  if (params.isSecure) {
    attrs.push("Secure");
  }
  return attrs.join("; ");
}

export function buildClearSessionCookieHeader(isSecure: boolean): string {
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (isSecure) {
    attrs.push("Secure");
  }
  return attrs.join("; ");
}

export async function createAdminSession(params: {
  db: D1Database;
  rememberMe: boolean;
}): Promise<{
  session: AuthenticatedAdminSession;
  rawToken: string;
  maxAgeSeconds: number;
}> {
  const rawToken = generateRandomHex(32);
  const tokenHash = await sha256Hex(rawToken);
  const csrfToken = generateRandomHex(24);
  const maxAgeSeconds = params.rememberMe
    ? REMEMBER_SESSION_SECONDS
    : SHORT_SESSION_SECONDS;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + maxAgeSeconds * 1000).toISOString();
  const id = `ses_${crypto.randomUUID().slice(0, 12)}`;

  await params.db
    .prepare(
      `INSERT INTO admin_sessions (id, token_hash, csrf_token, remember_me, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      tokenHash,
      csrfToken,
      params.rememberMe ? 1 : 0,
      expiresAt,
      now.toISOString(),
    )
    .run();

  return {
    session: {
      sessionId: id,
      csrfToken,
      rememberMe: params.rememberMe,
      expiresAt,
    },
    rawToken,
    maxAgeSeconds,
  };
}

export async function resolveAdminSessionFromRequest(
  db: D1Database,
  request: Request,
): Promise<AuthenticatedAdminSession | null> {
  const rawToken = parseCookieValue(
    request.headers.get("Cookie"),
    SESSION_COOKIE_NAME,
  );
  if (!rawToken) return null;

  const tokenHash = await sha256Hex(rawToken);
  const nowIso = new Date().toISOString();
  const row = await db
    .prepare(
      `SELECT id, csrf_token, remember_me, expires_at
       FROM admin_sessions
       WHERE token_hash = ?
         AND revoked_at IS NULL
         AND expires_at > ?
       LIMIT 1`,
    )
    .bind(tokenHash, nowIso)
    .first<{
      id: string;
      csrf_token: string;
      remember_me: number;
      expires_at: string;
    }>();

  if (!row) return null;

  return {
    sessionId: row.id,
    csrfToken: row.csrf_token,
    rememberMe: row.remember_me === 1,
    expiresAt: row.expires_at,
  };
}

export async function revokeAdminSession(
  db: D1Database,
  sessionId: string,
): Promise<void> {
  await db
    .prepare(`UPDATE admin_sessions SET revoked_at = ? WHERE id = ?`)
    .bind(new Date().toISOString(), sessionId)
    .run();
}

export async function revokeAllAdminSessions(
  db: D1Database,
  exceptSessionId?: string,
): Promise<void> {
  const nowIso = new Date().toISOString();
  if (exceptSessionId) {
    await db
      .prepare(
        `UPDATE admin_sessions SET revoked_at = ? WHERE revoked_at IS NULL AND id <> ?`,
      )
      .bind(nowIso, exceptSessionId)
      .run();
    return;
  }
  await db
    .prepare(`UPDATE admin_sessions SET revoked_at = ? WHERE revoked_at IS NULL`)
    .bind(nowIso)
    .run();
}

export async function cleanupExpiredAdminSessions(params: {
  db: D1Database;
  graceDays?: number;
  limit?: number;
  now?: Date;
}): Promise<number> {
  const now = params.now ?? new Date();
  const cutoff = new Date(
    now.getTime() - (params.graceDays ?? 7) * 24 * 3600 * 1000,
  ).toISOString();
  const res = await params.db
    .prepare(
      `DELETE FROM admin_sessions
       WHERE id IN (
         SELECT id FROM admin_sessions
         WHERE expires_at < ?
            OR (revoked_at IS NOT NULL AND revoked_at < ?)
         LIMIT ?
       )`,
    )
    .bind(cutoff, cutoff, params.limit ?? 100)
    .run();
  return res.meta.changes ?? 0;
}

export async function setOwnerPasswordInDb(params: {
  db: D1Database;
  password: string;
  action: "auth.setup" | "auth.recover" | "auth.password_change";
  summary: string;
  requestId: string;
}): Promise<void> {
  const hashed = await hashOwnerPassword(params.password);
  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db
      .prepare(
        `UPDATE installation
         SET owner_password_algorithm = ?,
             owner_password_iterations = ?,
             owner_password_salt_hex = ?,
             owner_password_hash_hex = ?,
             updated_at = ?
         WHERE id = 1`,
      )
      .bind(
        hashed.algorithm,
        hashed.iterations,
        hashed.saltHex,
        hashed.hashHex,
        nowIso,
      ),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: params.action,
      entityType: "installation",
      entityId: "1",
      summary: params.summary,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
}

/**
 * Guard helper for all authenticated `/api/v1/*` admin endpoints:
 * - Requires valid HttpOnly session cookie
 * - Requires matching `X-CSRF-Token` header on mutating methods (POST/PUT/PATCH/DELETE)
 * - Optionally enforces writable schema & non-maintenance mode (allows settings toggle when bypassMaintenance=true)
 */
export async function requireAdminAuth(
  c: Context<{ Bindings: WorkerBindings; Variables: { requestId: string } }>,
  options: { requireWritable?: boolean; bypassMaintenance?: boolean } = {},
): Promise<
  | { ok: true; db: D1Database; session: AuthenticatedAdminSession }
  | { ok: false; response: Response }
> {
  const requestId = c.get("requestId");
  const db = c.env?.DB;
  if (!db) {
    return {
      ok: false,
      response: jsonErrorResponse(
        c,
        503,
        "MAINTENANCE_MODE",
        "数据库未绑定，后台暂不可用。",
        requestId,
      ),
    };
  }

  const session = await resolveAdminSessionFromRequest(db, c.req.raw);
  if (!session) {
    return {
      ok: false,
      response: jsonErrorResponse(
        c,
        401,
        "UNAUTHORIZED",
        "未登录或会话已过期，请重新登录。",
        requestId,
      ),
    };
  }

  const method = c.req.method.toUpperCase();
  const isMutating =
    method === "POST" ||
    method === "PUT" ||
    method === "PATCH" ||
    method === "DELETE";

  if (isMutating) {
    const providedCsrf = c.req.header("X-CSRF-Token")?.trim() ?? "";
    if (
      !providedCsrf ||
      !(await timingSafeEqualStrings(providedCsrf, session.csrfToken))
    ) {
      return {
        ok: false,
        response: jsonErrorResponse(
          c,
          403,
          "FORBIDDEN_SCOPE",
          "CSRF 校验失败，请刷新页面后重试。",
          requestId,
        ),
      };
    }
  }

  if (options.requireWritable) {
    const runtime = resolveRuntimeConfig(c.env);
    const installRes = await readInstallationState(db);
    if (
      installRes.status !== "connected" ||
      !installRes.installation ||
      installRes.installation.schemaVersion !== runtime.expectedSchemaVersion
    ) {
      return {
        ok: false,
        response: jsonErrorResponse(
          c,
          503,
          "MAINTENANCE_MODE",
          "数据库 Schema 版本不兼容，拒绝写入。",
          requestId,
        ),
      };
    }

    if (
      installRes.installation.maintenanceMode &&
      !options.bypassMaintenance
    ) {
      return {
        ok: false,
        response: jsonErrorResponse(
          c,
          503,
          "MAINTENANCE_MODE",
          "系统处于只读维护模式，请先在「系统设置」关闭维护模式。",
          requestId,
        ),
      };
    }
  }

  return { ok: true, db, session };
}
