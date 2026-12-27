import {
  CURRENT_SCHEMA_VERSION,
  parseExpectedSchemaVersion,
} from "../domain/system/schema";

export interface WorkerBindings {
  DB?: D1Database;
  ASSETS?: Fetcher;
  MEDIA_BUCKET?: R2Bucket;
  SEND_EMAIL?: SendEmail;
  APP_ENV?: string;
  APP_VERSION?: string;
  EXPECTED_SCHEMA_VERSION?: string;
  NEXBOT_CREDENTIALS_KEY?: string;
  ADMIN_BOOTSTRAP_SECRET?: string;
  ADMIN_RECOVERY_SECRET?: string;
  ADMIN_RECOVERY_EXPIRES_AT?: string;
  TELEGRAM_API_BASE_URL?: string;
  MEDIA_GROUP_SETTLE_MS?: string;
  MEMOS_BASE_URL?: string;
  MEMOS_TOKEN?: string;
  BACKUP_ENCRYPTION_KEY?: string;
}

export interface RuntimeConfig {
  environment: string;
  appVersion: string;
  expectedSchemaVersion: number;
}

export function resolveRuntimeConfig(
  env: WorkerBindings | undefined,
): RuntimeConfig {
  const rawEnv = env?.APP_ENV?.trim();
  const rawVersion = env?.APP_VERSION?.trim();

  return {
    environment: rawEnv && rawEnv.length > 0 ? rawEnv : "unknown",
    appVersion: rawVersion && rawVersion.length > 0 ? rawVersion : "0.1.0",
    expectedSchemaVersion: parseExpectedSchemaVersion(
      env?.EXPECTED_SCHEMA_VERSION,
      CURRENT_SCHEMA_VERSION,
    ),
  };
}
