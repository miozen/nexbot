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

export interface SystemSettingsRecord {
  timezone: string;
  theme: "system" | "light" | "dark";
  contactEnabled: boolean;
  contactRateLimitPerMin: number;
  contactRateLimitPerHour: number;
  inboundRetentionDays: number;
  ephemeralMediaRetentionHours: number;
  jobRetentionDays: number;
  messageRetentionDays: number;
  emailEnabled: boolean;
  emailFrom: string;
  emailTo: string;
  failureAlertEmailEnabled: boolean;
  unrepliedRemindEnabled: boolean;
  unrepliedRemindMinutes: number;
}

export async function readSystemSettings(
  db: D1Database,
): Promise<SystemSettingsRecord> {
  const row = await db
    .prepare(
      `SELECT timezone, theme, contact_enabled, contact_rate_limit_per_min,
              contact_rate_limit_per_hour, inbound_retention_days,
              ephemeral_media_retention_hours, job_retention_days,
              message_retention_days, email_enabled, email_from, email_to,
              failure_alert_email_enabled, unreplied_remind_enabled,
              unreplied_remind_minutes
       FROM system_settings WHERE id = 1 LIMIT 1`,
    )
    .first<{
      timezone: string;
      theme: "system" | "light" | "dark";
      contact_enabled: number;
      contact_rate_limit_per_min: number;
      contact_rate_limit_per_hour: number;
      inbound_retention_days: number;
      ephemeral_media_retention_hours: number;
      job_retention_days: number;
      message_retention_days: number;
      email_enabled: number;
      email_from: string;
      email_to: string;
      failure_alert_email_enabled: number;
      unreplied_remind_enabled: number;
      unreplied_remind_minutes: number;
    }>();

  if (!row) {
    return {
      timezone: "Asia/Shanghai",
      theme: "system",
      contactEnabled: true,
      contactRateLimitPerMin: 6,
      contactRateLimitPerHour: 30,
      inboundRetentionDays: 7,
      ephemeralMediaRetentionHours: 24,
      jobRetentionDays: 30,
      messageRetentionDays: 90,
      emailEnabled: false,
      emailFrom: "",
      emailTo: "",
      failureAlertEmailEnabled: false,
      unrepliedRemindEnabled: false,
      unrepliedRemindMinutes: 15,
    };
  }

  return {
    timezone: row.timezone,
    theme: row.theme,
    contactEnabled: row.contact_enabled === 1,
    contactRateLimitPerMin: row.contact_rate_limit_per_min,
    contactRateLimitPerHour: row.contact_rate_limit_per_hour,
    inboundRetentionDays: row.inbound_retention_days,
    ephemeralMediaRetentionHours: row.ephemeral_media_retention_hours,
    jobRetentionDays: row.job_retention_days,
    messageRetentionDays: row.message_retention_days ?? 90,
    emailEnabled: row.email_enabled === 1,
    emailFrom: row.email_from ?? "",
    emailTo: row.email_to ?? "",
    failureAlertEmailEnabled: row.failure_alert_email_enabled === 1,
    unrepliedRemindEnabled: row.unreplied_remind_enabled === 1,
    unrepliedRemindMinutes: row.unreplied_remind_minutes ?? 15,
  };
}
