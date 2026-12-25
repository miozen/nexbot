import { sanitizeSensitiveMessage } from "../../domain/auth/crypto";
import { computeRetryBackoffSeconds } from "../../domain/telegram/formatting";
import type { DeliveryJobStatus, DeliveryTargetStatus } from "../../shared/api";
import { resolveBotCredentialsById } from "../db/bots";
import { acquireJobLease, releaseJobLease } from "../db/installation";
import {
  getDeliveryJobWithTargets,
  type DeliveryJobRow,
  type DeliveryTargetRow,
} from "../db/outbox";
import type { WorkerBindings } from "../env";
import { TelegramApiClient, type TelegramTransport } from "../telegram/client";

export interface TargetExecutionResult {
  status: "sent" | "skipped" | "retry" | "unknown" | "failed";
  detail?: string;
  retryAfterSeconds?: number;
  externalRef?: Record<string, unknown>;
  /** Optional post-commit callback invoked after delivery_targets & delivery_jobs are updated in D1. */
  afterPersist?: () => Promise<void>;
}

export type TargetExecutor = (params: {
  job: DeliveryJobRow;
  target: DeliveryTargetRow;
  client: TelegramApiClient;
  payload: Record<string, unknown>;
}) => Promise<TargetExecutionResult>;

export interface OutboxProcessSummary {
  sent: number;
  partial: number;
  retried: number;
  unknown: number;
  dead: number;
  skipped: number;
  recoveredUnknown: number;
  recoveredRetry: number;
}

const CREATION_JOB_KINDS = new Set([
  "send",
  "upsert",
  "multi_target",
  "contact_relay",
]);

/**
 * Recover stale 'leased' jobs whose Worker execution crashed or timed out:
 * - Creation sends -> 'unknown' (NEVER auto-retry to avoid duplicates)
 * - Idempotent edits / pins -> 'retry'
 */
export async function recoverStaleLeasedJobs(
  db: D1Database,
  now: Date = new Date(),
): Promise<{ recoveredUnknown: number; recoveredRetry: number }> {
  const nowIso = now.toISOString();
  const [unknownRes, retryRes] = await db.batch([
    db
      .prepare(
        `UPDATE delivery_jobs
         SET status = 'unknown',
             lease_until = NULL,
             last_error = COALESCE(last_error, '派发租约过期，创建型发送结果未知，请人工核对'),
             updated_at = ?
         WHERE status = 'leased'
           AND lease_until IS NOT NULL
           AND lease_until <= ?
           AND job_kind IN ('send', 'upsert', 'multi_target', 'contact_relay')`,
      )
      .bind(nowIso, nowIso),
    db
      .prepare(
        `UPDATE delivery_jobs
         SET status = 'retry',
             lease_until = NULL,
             next_attempt_at = ?,
             last_error = COALESCE(last_error, '派发租约过期，幂等任务回退重试'),
             updated_at = ?
         WHERE status = 'leased'
           AND lease_until IS NOT NULL
           AND lease_until <= ?
           AND job_kind IN ('edit', 'pin')`,
      )
      .bind(nowIso, nowIso, nowIso),
  ]);

  return {
    recoveredUnknown: unknownRes?.meta.changes ?? 0,
    recoveredRetry: retryRes?.meta.changes ?? 0,
  };
}

/**
 * Process due delivery_jobs under a distributed lease lock (Workers Free safe batch <= 10).
 */
export async function processDeliveryOutbox(params: {
  db: D1Database;
  env: WorkerBindings;
  executor: TargetExecutor;
  transport?: TelegramTransport;
  limit?: number;
  now?: Date;
}): Promise<OutboxProcessSummary> {
  const summary: OutboxProcessSummary = {
    sent: 0,
    partial: 0,
    retried: 0,
    unknown: 0,
    dead: 0,
    skipped: 0,
    recoveredUnknown: 0,
    recoveredRetry: 0,
  };

  const now = params.now ?? new Date();
  const holderId = `outbox_${crypto.randomUUID().slice(0, 8)}`;
  const leased = await acquireJobLease({
    db: params.db,
    leaseKey: "outbox_dispatch",
    holderId,
    ttlSeconds: 120,
    now,
  });

  if (!leased) {
    return summary;
  }

  try {
    const recovered = await recoverStaleLeasedJobs(params.db, now);
    summary.recoveredUnknown = recovered.recoveredUnknown;
    summary.recoveredRetry = recovered.recoveredRetry;

    const nowIso = now.toISOString();
    const maxBatch = Math.min(Math.max(params.limit ?? 10, 1), 10);

    const dueRows = await params.db
      .prepare(
        `SELECT id FROM delivery_jobs
         WHERE status IN ('pending', 'retry')
           AND next_attempt_at <= ?
         ORDER BY created_at ASC
         LIMIT ?`,
      )
      .bind(nowIso, maxBatch)
      .all<{ id: string }>();

    for (const row of dueRows.results) {
      const leaseUntil = new Date(now.getTime() + 90 * 1000).toISOString();
      const claimed = await params.db
        .prepare(
          `UPDATE delivery_jobs
           SET status = 'leased', lease_until = ?, updated_at = ?
           WHERE id = ? AND status IN ('pending', 'retry')`,
        )
        .bind(leaseUntil, nowIso, row.id)
        .run();

      if ((claimed.meta.changes ?? 0) === 0) {
        continue;
      }

      const loaded = await getDeliveryJobWithTargets(params.db, row.id);
      if (!loaded) continue;

      const { job, targets } = loaded;
      if (targets.length === 0) {
        const ageMs = now.getTime() - new Date(job.created_at).getTime();
        if (ageMs < 10_000) {
          // Targets may still be inserting in a concurrent request; release lease and retry shortly
          await params.db
            .prepare(
              `UPDATE delivery_jobs
               SET status = 'pending', lease_until = NULL, updated_at = ?
               WHERE id = ?`,
            )
            .bind(nowIso, job.id)
            .run();
          summary.skipped += 1;
        } else {
          await params.db
            .prepare(
              `UPDATE delivery_jobs
               SET status = 'dead',
                   lease_until = NULL,
                   last_error = '任务缺少派发目标记录，无法投递',
                   completed_at = ?,
                   updated_at = ?
               WHERE id = ?`,
            )
            .bind(nowIso, nowIso, job.id)
            .run();
          summary.dead += 1;
        }
        continue;
      }

      const creds = await resolveBotCredentialsById(params.db, params.env, job.bot_id);
      if (!creds || creds.bot.status === "disabled") {
        await params.db
          .prepare(
            `UPDATE delivery_jobs
             SET status = 'dead',
                 attempts = attempts + 1,
                 lease_until = NULL,
                 last_error = '归属机器人未配置、凭据不可解或已停用',
                 completed_at = ?,
                 updated_at = ?
             WHERE id = ?`,
          )
          .bind(nowIso, nowIso, job.id)
          .run();
        summary.dead += 1;
        continue;
      }

      const client = new TelegramApiClient({
        botToken: creds.botToken,
        baseUrl: params.env.TELEGRAM_API_BASE_URL,
        transport: params.transport,
      });

      let payload: Record<string, unknown> = {};
      try {
        payload = JSON.parse(job.payload_json) as Record<string, unknown>;
      } catch {
        payload = {};
      }

      const nextJobAttempts = job.attempts + 1;
      const exhausted = nextJobAttempts >= job.max_attempts;
      let maxRetryAfter: number | null = null;
      const finalTargetStatuses: DeliveryTargetStatus[] = [];
      const errorMessages: string[] = [];
      let lastAfterPersist: (() => Promise<void>) | null = null;

      for (const target of targets) {
        // Never re-execute targets that already succeeded or were skipped!
        if (target.status === "sent" || target.status === "skipped") {
          finalTargetStatuses.push(target.status);
          continue;
        }

        let execRes: TargetExecutionResult;
        try {
          execRes = await params.executor({ job, target, client, payload });
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Target executor threw unexpectedly";
          execRes = {
            status: CREATION_JOB_KINDS.has(job.job_kind) ? "unknown" : "retry",
            detail: msg,
          };
        }

        let resolvedTargetStatus: DeliveryTargetStatus = execRes.status;
        if (resolvedTargetStatus === "retry" && exhausted) {
          // Force terminal convergence when max_attempts is reached (fixes NexBridge stuck 'retrying' bug)
          resolvedTargetStatus = "failed";
        }

        if (execRes.retryAfterSeconds && execRes.retryAfterSeconds > (maxRetryAfter ?? 0)) {
          maxRetryAfter = execRes.retryAfterSeconds;
        }

        const safeDetail = execRes.detail
          ? sanitizeSensitiveMessage(execRes.detail, [creds.botToken, creds.webhookSecret])
          : null;
        if (safeDetail && resolvedTargetStatus !== "sent" && resolvedTargetStatus !== "skipped") {
          errorMessages.push(`${target.target_key}: ${safeDetail}`);
        }

        const mergedRef = execRes.externalRef
          ? JSON.stringify(execRes.externalRef)
          : target.external_ref_json;

        await params.db
          .prepare(
            `UPDATE delivery_targets
             SET status = ?,
                 attempts = attempts + 1,
                 last_error = ?,
                 external_ref_json = ?,
                 updated_at = ?
             WHERE id = ?`,
          )
          .bind(
            resolvedTargetStatus,
            safeDetail,
            mergedRef,
            new Date().toISOString(),
            target.id,
          )
          .run();

        if (execRes.afterPersist) {
          lastAfterPersist = execRes.afterPersist;
        }

        finalTargetStatuses.push(resolvedTargetStatus);
      }

      // Aggregate job status from all target statuses
      let nextJobStatus: DeliveryJobStatus;
      if (finalTargetStatuses.length === 0) {
        nextJobStatus = "dead";
      } else if (finalTargetStatuses.some((s) => s === "unknown")) {
        nextJobStatus = "unknown";
      } else if (finalTargetStatuses.some((s) => s === "retry")) {
        nextJobStatus = "retry";
      } else if (finalTargetStatuses.every((s) => s === "sent" || s === "skipped")) {
        nextJobStatus = "sent";
      } else if (finalTargetStatuses.some((s) => s === "sent")) {
        nextJobStatus = "partial";
      } else {
        nextJobStatus = "dead";
      }

      const doneIso = new Date().toISOString();
      const isTerminal =
        nextJobStatus === "sent" ||
        nextJobStatus === "partial" ||
        nextJobStatus === "dead";

      let nextAttemptAt = job.next_attempt_at;
      if (nextJobStatus === "retry") {
        const waitSec = computeRetryBackoffSeconds(nextJobAttempts, maxRetryAfter);
        nextAttemptAt = new Date(Date.now() + waitSec * 1000).toISOString();
      }

      await params.db
        .prepare(
          `UPDATE delivery_jobs
           SET status = ?,
               attempts = ?,
               next_attempt_at = ?,
               lease_until = NULL,
               last_error = ?,
               completed_at = CASE WHEN ? THEN ? ELSE completed_at END,
               updated_at = ?
           WHERE id = ?`,
        )
        .bind(
          nextJobStatus,
          nextJobAttempts,
          nextAttemptAt,
          errorMessages.length > 0 ? errorMessages.join(" | ").slice(0, 300) : null,
          isTerminal ? 1 : 0,
          doneIso,
          doneIso,
          job.id,
        )
        .run();

      if (lastAfterPersist) {
        try {
          await lastAfterPersist();
        } catch {
          // Best-effort post-commit hook (e.g. NexBridge status message refresh) must never fail the outbox loop
        }
      }

      if (nextJobStatus === "sent") summary.sent += 1;
      else if (nextJobStatus === "partial") summary.partial += 1;
      else if (nextJobStatus === "retry") summary.retried += 1;
      else if (nextJobStatus === "unknown") summary.unknown += 1;
      else if (nextJobStatus === "dead") summary.dead += 1;
    }
  } finally {
    await releaseJobLease(params.db, "outbox_dispatch", holderId);
  }

  return summary;
}
