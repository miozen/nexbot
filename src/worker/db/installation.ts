import {
  evaluateSchemaCompatibility,
  type InstallationState,
  type SchemaCompatibilityResult,
} from "../../domain/system/schema";

interface InstallationRow {
  schema_version: number;
  runtime_epoch: number;
  maintenance_mode: number;
  automation_paused: number;
  active_bot_id: string | null;
  admin_tg_user_id: string | null;
  admin_private_chat_id: string | null;
  created_at: string;
  updated_at: string;
}

export type InstallationReadResult =
  | { status: "unbound"; installation: null }
  | { status: "connected"; installation: InstallationState | null }
  | { status: "error"; installation: null; reason: "missing_schema" | "db_error" };

export async function readInstallationState(
  db: D1Database | undefined,
): Promise<InstallationReadResult> {
  if (!db) {
    return { status: "unbound", installation: null };
  }

  try {
    const row = await db
      .prepare(
        `SELECT schema_version, runtime_epoch, maintenance_mode, automation_paused,
                active_bot_id, admin_tg_user_id, admin_private_chat_id, created_at, updated_at
         FROM installation WHERE id = 1 LIMIT 1`,
      )
      .first<InstallationRow>();

    if (!row) {
      return { status: "connected", installation: null };
    }

    return {
      status: "connected",
      installation: {
        schemaVersion: row.schema_version,
        runtimeEpoch: row.runtime_epoch,
        maintenanceMode: row.maintenance_mode === 1,
        automationPaused: row.automation_paused === 1,
        activeBotId: row.active_bot_id,
        adminTgUserId: row.admin_tg_user_id,
        adminPrivateChatId: row.admin_private_chat_id,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("no such table")) {
      return { status: "error", installation: null, reason: "missing_schema" };
    }
    return { status: "error", installation: null, reason: "db_error" };
  }
}

export async function checkDatabaseWriteGate(
  db: D1Database | undefined,
  expectedSchemaVersion: number,
): Promise<{
  installation: InstallationState | null;
  compatibility: SchemaCompatibilityResult;
}> {
  const res = await readInstallationState(db);
  if (res.status !== "connected") {
    return {
      installation: null,
      compatibility: evaluateSchemaCompatibility(null, expectedSchemaVersion),
    };
  }
  return {
    installation: res.installation,
    compatibility: evaluateSchemaCompatibility(res.installation, expectedSchemaVersion),
  };
}

export async function acquireJobLease(params: {
  db: D1Database;
  leaseKey: string;
  holderId: string;
  ttlSeconds: number;
  now?: Date;
}): Promise<boolean> {
  const now = params.now ?? new Date();
  const nowIso = now.toISOString();
  const expiresAt = new Date(now.getTime() + params.ttlSeconds * 1000).toISOString();

  const res = await params.db
    .prepare(
      `INSERT INTO job_leases (lease_key, holder_id, expires_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(lease_key) DO UPDATE SET
         holder_id = excluded.holder_id,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at
       WHERE job_leases.expires_at <= excluded.updated_at
          OR job_leases.holder_id = excluded.holder_id`,
    )
    .bind(params.leaseKey, params.holderId, expiresAt, nowIso)
    .run();

  return (res.meta.changes ?? 0) > 0;
}

export async function releaseJobLease(
  db: D1Database,
  leaseKey: string,
  holderId: string,
): Promise<void> {
  await db
    .prepare(`DELETE FROM job_leases WHERE lease_key = ? AND holder_id = ?`)
    .bind(leaseKey, holderId)
    .run();
}
