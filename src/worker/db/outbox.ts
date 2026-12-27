import { sha256Hex } from "../../domain/auth/crypto";
import { OUTBOX_DEFAULT_MAX_ATTEMPTS } from "../../domain/telegram/formatting";
import type {
  DeliveryJobKind,
  DeliveryJobStatus,
  DeliveryTargetStatus,
  DeliveryTargetType,
} from "../../shared/api";
import { prepareAuditStatement } from "./audit";

export interface DeliveryJobTargetInput {
  targetKey: string;
  targetType: DeliveryTargetType;
}

export interface DeliveryJobRow {
  id: string;
  service_key: string;
  idempotency_key: string;
  request_hash: string;
  bot_id: string | null;
  job_kind: DeliveryJobKind;
  logical_message_key: string | null;
  message_id: string | null;
  status: DeliveryJobStatus;
  attempts: number;
  max_attempts: number;
  next_attempt_at: string;
  lease_until: string | null;
  last_error: string | null;
  payload_json: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface DeliveryTargetRow {
  id: string;
  job_id: string;
  target_key: string;
  target_type: DeliveryTargetType;
  status: DeliveryTargetStatus;
  attempts: number;
  last_error: string | null;
  external_ref_json: string;
  updated_at: string;
}

const ALLOWED_JOB_TRANSITIONS: Record<DeliveryJobStatus, ReadonlySet<DeliveryJobStatus>> = {
  pending: new Set(["leased", "cancelled"]),
  leased: new Set(["sent", "partial", "retry", "unknown", "dead"]),
  retry: new Set(["leased", "cancelled"]),
  unknown: new Set(["retry", "sent", "cancelled"]),
  partial: new Set(["retry", "sent", "cancelled"]),
  dead: new Set(["retry", "cancelled"]),
  sent: new Set([]),
  cancelled: new Set([]),
};

export function isLegalJobStatusTransition(
  from: DeliveryJobStatus,
  to: DeliveryJobStatus,
): boolean {
  return ALLOWED_JOB_TRANSITIONS[from].has(to);
}

export async function findExistingDeliveryJob(
  db: D1Database,
  serviceKey: string,
  idempotencyKey: string,
): Promise<{ id: string; request_hash: string; status: DeliveryJobStatus } | null> {
  const existing = await db
    .prepare(
      `SELECT id, request_hash, status FROM delivery_jobs
       WHERE service_key = ? AND idempotency_key = ? LIMIT 1`,
    )
    .bind(serviceKey, idempotencyKey)
    .first<{ id: string; request_hash: string; status: DeliveryJobStatus }>();
  return existing ?? null;
}

export async function createDeliveryJob(params: {
  db: D1Database;
  serviceKey: string;
  idempotencyKey: string;
  botId: string | null;
  jobKind: DeliveryJobKind;
  logicalMessageKey?: string | null;
  messageId?: string | null;
  payload: Record<string, unknown>;
  /** Optional deterministic hash input (excluding random runtime tokens) for idempotency comparison. */
  requestHashInput?: string;
  targets?: DeliveryJobTargetInput[];
  maxAttempts?: number;
}): Promise<
  | { ok: true; jobId: string; status: DeliveryJobStatus; replayed: boolean }
  | { ok: false; code: "IDEMPOTENCY_CONFLICT"; message: string }
> {
  const payloadJson = JSON.stringify(params.payload);
  const requestHash = await sha256Hex(
    params.requestHashInput ??
      `${params.botId ?? ""}|${params.jobKind}|${params.logicalMessageKey ?? ""}|${payloadJson}`,
  );
  const nowIso = new Date().toISOString();
  const jobId = `job_${crypto.randomUUID().slice(0, 12)}`;
  const targets: DeliveryJobTargetInput[] =
    params.targets && params.targets.length > 0
      ? params.targets
      : [{ targetKey: "primary", targetType: "telegram_chat" }];

  const insertRes = await params.db
    .prepare(
      `INSERT OR IGNORE INTO delivery_jobs (
         id, service_key, idempotency_key, request_hash, bot_id, job_kind,
         logical_message_key, message_id, status, attempts, max_attempts, next_attempt_at,
         payload_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?)`,
    )
    .bind(
      jobId,
      params.serviceKey,
      params.idempotencyKey,
      requestHash,
      params.botId,
      params.jobKind,
      params.logicalMessageKey ?? null,
      params.messageId ?? null,
      params.maxAttempts ?? OUTBOX_DEFAULT_MAX_ATTEMPTS,
      nowIso,
      payloadJson,
      nowIso,
      nowIso,
    )
    .run();

  if ((insertRes.meta.changes ?? 0) === 0) {
    const existing = await params.db
      .prepare(
        `SELECT id, request_hash, status FROM delivery_jobs
         WHERE service_key = ? AND idempotency_key = ? LIMIT 1`,
      )
      .bind(params.serviceKey, params.idempotencyKey)
      .first<{ id: string; request_hash: string; status: DeliveryJobStatus }>();

    if (!existing) {
      throw new Error("幂等冲突后未能读取既有任务。");
    }
    if (existing.request_hash !== requestHash) {
      return {
        ok: false,
        code: "IDEMPOTENCY_CONFLICT",
        message: "相同 Idempotency-Key 被用于不同的请求载荷。",
      };
    }
    return { ok: true, jobId: existing.id, status: existing.status, replayed: true };
  }

  const targetStmts = targets.map((t) =>
    params.db
      .prepare(
        `INSERT INTO delivery_targets (
           id, job_id, target_key, target_type, status, attempts, external_ref_json, updated_at
         ) VALUES (?, ?, ?, ?, 'pending', 0, '{}', ?)`,
      )
      .bind(`dtg_${crypto.randomUUID().slice(0, 12)}`, jobId, t.targetKey, t.targetType, nowIso),
  );
  await params.db.batch(targetStmts);

  return { ok: true, jobId, status: "pending", replayed: false };
}

export async function getDeliveryJobWithTargets(
  db: D1Database,
  jobId: string,
): Promise<{ job: DeliveryJobRow; targets: DeliveryTargetRow[] } | null> {
  const [job, targets] = await Promise.all([
    db
      .prepare(`SELECT * FROM delivery_jobs WHERE id = ? LIMIT 1`)
      .bind(jobId)
      .first<DeliveryJobRow>(),
    db
      .prepare(`SELECT * FROM delivery_targets WHERE job_id = ? ORDER BY target_key ASC`)
      .bind(jobId)
      .all<DeliveryTargetRow>(),
  ]);

  if (!job) return null;
  return { job, targets: targets.results };
}

/**
 * Manual resolution for `unknown` (or `dead`/`partial`) jobs (NB-D18 / NB-D19).
 */
export async function manualTransitionDeliveryJob(params: {
  db: D1Database;
  jobId: string;
  nextStatus: "retry" | "sent" | "cancelled";
  note?: string;
  requestId: string;
}): Promise<{ ok: true } | { ok: false; code: "NOT_FOUND" | "CONFLICT"; message: string }> {
  const loaded = await getDeliveryJobWithTargets(params.db, params.jobId);
  if (!loaded) {
    return { ok: false, code: "NOT_FOUND", message: "通信任务不存在。" };
  }

  if (!isLegalJobStatusTransition(loaded.job.status, params.nextStatus)) {
    return {
      ok: false,
      code: "CONFLICT",
      message: `非法状态转换：${loaded.job.status} -> ${params.nextStatus}`,
    };
  }

  const nowIso = new Date().toISOString();
  const stmts: D1PreparedStatement[] = [];

  if (params.nextStatus === "retry") {
    stmts.push(
      params.db
        .prepare(
          `UPDATE delivery_jobs
           SET status = 'retry',
               attempts = 0,
               next_attempt_at = ?,
               lease_until = NULL,
               last_error = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .bind(nowIso, params.note ?? "管理员人工触发重试", nowIso, params.jobId),
      // Reset non-sent targets back to retry; keep already-sent targets untouched!
      params.db
        .prepare(
          `UPDATE delivery_targets
           SET status = 'retry', updated_at = ?
           WHERE job_id = ? AND status NOT IN ('sent', 'skipped')`,
        )
        .bind(nowIso, params.jobId),
    );
  } else {
    const targetTerminalStatus = params.nextStatus === "sent" ? "sent" : "skipped";
    stmts.push(
      params.db
        .prepare(
          `UPDATE delivery_jobs
           SET status = ?,
               lease_until = NULL,
               last_error = COALESCE(?, last_error),
               completed_at = ?,
               updated_at = ?
           WHERE id = ?`,
        )
        .bind(params.nextStatus, params.note ?? null, nowIso, nowIso, params.jobId),
      params.db
        .prepare(
          `UPDATE delivery_targets
           SET status = ?, updated_at = ?
           WHERE job_id = ? AND status NOT IN ('sent', 'skipped')`,
        )
        .bind(targetTerminalStatus, nowIso, params.jobId),
    );
  }

  stmts.push(
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: `delivery_job.manual_${params.nextStatus}`,
      entityType: "delivery_job",
      entityId: params.jobId,
      summary: `人工将任务状态从 ${loaded.job.status} 变更为 ${params.nextStatus}${params.note ? `：${params.note}` : ""}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  );

  await params.db.batch(stmts);
  return { ok: true };
}

/**
 * Bounded retention cleanup for completed `sent` / `cancelled` jobs ONLY.
 * Unresolved `unknown` and `dead` jobs are NEVER automatically deleted (NB-02 §5.1).
 */
export async function cleanupExpiredDeliveryJobs(params: {
  db: D1Database;
  retentionDays: number;
  limit?: number;
  now?: Date;
}): Promise<number> {
  const now = params.now ?? new Date();
  const cutoff = new Date(
    now.getTime() - params.retentionDays * 24 * 60 * 60 * 1000,
  ).toISOString();

  const res = await params.db
    .prepare(
      `DELETE FROM delivery_jobs
       WHERE id IN (
         SELECT id FROM delivery_jobs
         WHERE status IN ('sent', 'cancelled')
           AND COALESCE(completed_at, updated_at) < ?
         LIMIT ?
       )`,
    )
    .bind(cutoff, params.limit ?? 100)
    .run();

  return res.meta.changes ?? 0;
}
