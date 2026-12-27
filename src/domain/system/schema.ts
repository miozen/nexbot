import type { SchemaHealthState } from "../../shared/api";

export const CURRENT_SCHEMA_VERSION = 11;
export const MIN_SUPPORTED_SCHEMA_VERSION = 11;
export const MAX_SUPPORTED_SCHEMA_VERSION = 11;

export interface InstallationState {
  schemaVersion: number;
  runtimeEpoch: number;
  maintenanceMode: boolean;
  automationPaused: boolean;
  activeBotId: string | null;
  adminTgUserId: string | null;
  adminPrivateChatId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SchemaCompatibilityResult {
  compatible: boolean;
  writable: boolean;
  status: SchemaHealthState;
  reason: string;
  actualVersion: number | null;
  expectedVersion: number;
}

export function parseExpectedSchemaVersion(
  raw: string | undefined,
  fallback: number = CURRENT_SCHEMA_VERSION,
): number {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return fallback;
  return parsed;
}

export function evaluateSchemaCompatibility(
  installation: InstallationState | null,
  expectedVersion: number = CURRENT_SCHEMA_VERSION,
): SchemaCompatibilityResult {
  if (!installation) {
    return {
      compatible: false,
      writable: false,
      status: "uninitialized",
      reason: "Database installation metadata is missing or uninitialized.",
      actualVersion: null,
      expectedVersion,
    };
  }

  const actualVersion = installation.schemaVersion;
  const withinSupportedRange =
    actualVersion >= MIN_SUPPORTED_SCHEMA_VERSION &&
    actualVersion <= MAX_SUPPORTED_SCHEMA_VERSION;

  if (!withinSupportedRange || actualVersion !== expectedVersion) {
    return {
      compatible: false,
      writable: false,
      status: "incompatible",
      reason: `Schema version ${actualVersion} is incompatible with expected version ${expectedVersion}.`,
      actualVersion,
      expectedVersion,
    };
  }

  if (installation.maintenanceMode) {
    return {
      compatible: true,
      writable: false,
      status: "maintenance",
      reason: "Instance is in read-only maintenance mode.",
      actualVersion,
      expectedVersion,
    };
  }

  return {
    compatible: true,
    writable: true,
    status: "compatible",
    reason: "Schema version matches runtime contract.",
    actualVersion,
    expectedVersion,
  };
}
