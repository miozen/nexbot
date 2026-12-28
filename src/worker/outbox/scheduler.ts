import { sanitizeSensitiveMessage } from "../../domain/auth/crypto";
import { cleanupExpiredAdminSessions } from "../admin/auth";
import { cleanupExpiredCallbackTokens } from "../db/callbacks";
import { cleanupExpiredContactAndRoutingArtifacts } from "../db/contacts";
import {
  claimPendingInboundEvent,
  cleanupExpiredInboundEvents,
  listRecoverableInboundEvents,
  markInboundEventStatus,
} from "../db/inbound";
import {
  acquireJobLease,
  checkDatabaseWriteGate,
  releaseJobLease,
} from "../db/installation";
import { cleanupExpiredEphemeralMedia } from "../db/media";
import {
  checkAndSendUnrepliedReminders,
  cleanupExpiredMessages,
} from "../db/messages";
import { cleanupExpiredDeliveryJobs } from "../db/outbox";
import { processDueTrackedMessageDeletions } from "../db/trackedMessages";
import { cleanupExpiredNexBridgeSessions } from "../modules/nexbridge/store";
import type { EmailTransport } from "../email/client";
import { resolveRuntimeConfig, type WorkerBindings } from "../env";
import type { TelegramTransport } from "../telegram/client";
import type { InboundEventProcessor } from "../telegram/webhook";
import { processDeliveryOutbox, type TargetExecutor } from "./engine";

export interface ScheduledCycleResult {
  jobRunId: string | null;
  status:
    | "succeeded"
    | "partial_failed"
    | "failed"
    | "skipped_maintenance"
    | "skipped_paused"
    | "skipped_lease";
  inboundRecovered: number;
  jobsSent: number;
  jobsRetried: number;
  jobsUnknown: number;
  jobsDead: number;
}

export async function runScheduledMaintenanceCycle(params: {
  db: D1Database | undefined;
  env: WorkerBindings;
  runKind: "cron" | "manual_cron" | "manual_outbox";
  inboundProcessor?: InboundEventProcessor;
  targetExecutor?: TargetExecutor;
  transport?: TelegramTransport;
  emailTransport?: EmailTransport;
  now?: Date;
}): Promise<ScheduledCycleResult> {
  const runtime = resolveRuntimeConfig(params.env);
  const gate = await checkDatabaseWriteGate(
    params.db,
    runtime.expectedSchemaVersion,
  );

  if (!params.db || !gate.compatibility.writable || !gate.installation) {
    return {
      jobRunId: null,
      status: "skipped_maintenance",
      inboundRecovered: 0,
      jobsSent: 0,
      jobsRetried: 0,
      jobsUnknown: 0,
      jobsDead: 0,
    };
  }

  const db = params.db;
  const now = params.now ?? new Date();
  const nowIso = now.toISOString();
  const jobRunId = `jrun_${crypto.randomUUID().slice(0, 12)}`;

  if (gate.installation.automationPaused && params.runKind === "cron") {
    await db
      .prepare(
        `INSERT INTO job_runs (id, run_kind, status, started_at, finished_at, error_summary)
         VALUES (?, ?, 'skipped_paused', ?, ?, '自动化已暂停')`,
      )
      .bind(jobRunId, params.runKind, nowIso, nowIso)
      .run();
    return {
      jobRunId,
      status: "skipped_paused",
      inboundRecovered: 0,
      jobsSent: 0,
      jobsRetried: 0,
      jobsUnknown: 0,
      jobsDead: 0,
    };
  }

  const holderId = `cron_${crypto.randomUUID().slice(0, 8)}`;
  const leased = await acquireJobLease({
    db,
    leaseKey: "cron_main",
    holderId,
    ttlSeconds: 240,
    now,
  });

  if (!leased) {
    await db
      .prepare(
        `INSERT INTO job_runs (id, run_kind, status, started_at, finished_at, error_summary)
         VALUES (?, ?, 'skipped_lease', ?, ?, '已有调度任务在运行中')`,
      )
      .bind(jobRunId, params.runKind, nowIso, nowIso)
      .run();
    return {
      jobRunId,
      status: "skipped_lease",
      inboundRecovered: 0,
      jobsSent: 0,
      jobsRetried: 0,
      jobsUnknown: 0,
      jobsDead: 0,
    };
  }

  await db
    .prepare(
      `INSERT INTO job_runs (id, run_kind, status, started_at)
       VALUES (?, ?, 'running', ?)`,
    )
    .bind(jobRunId, params.runKind, nowIso)
    .run();

  let inboundRecovered = 0;
  let jobsSent = 0;
  let jobsRetried = 0;
  let jobsUnknown = 0;
  let jobsDead = 0;
  let finalStatus: ScheduledCycleResult["status"] = "succeeded";
  let errorSummary = "";

  try {
    // 1. Recover unconsumed inbound events whose waitUntil handler was interrupted
    if (params.inboundProcessor) {
      const recoverable = await listRecoverableInboundEvents({
        db,
        limit: 10,
        now,
      });
      for (const evt of recoverable) {
        const claimed = await claimPendingInboundEvent(db, evt.id);
        if (!claimed) continue;
        try {
          const res = await params.inboundProcessor(claimed.payload, claimed.id);
          await markInboundEventStatus({
            db,
            eventId: claimed.id,
            status: res.status,
            purgeSensitiveText: res.purgeSensitiveText,
          });
          inboundRecovered += 1;
        } catch (err) {
          await markInboundEventStatus({
            db,
            eventId: claimed.id,
            status: "failed",
            lastError: sanitizeSensitiveMessage(
              err instanceof Error ? err.message : "Inbound recovery failed",
            ),
          });
        }
      }
    }

    // 2. Dispatch due Outbox delivery jobs (bounded batch <= 10 for Workers Free)
    if (params.targetExecutor) {
      const outboxRes = await processDeliveryOutbox({
        db,
        env: params.env,
        executor: params.targetExecutor,
        transport: params.transport,
        emailTransport: params.emailTransport,
        limit: 10,
        now,
      });
      jobsSent = outboxRes.sent;
      jobsRetried = outboxRes.retried;
      jobsUnknown = outboxRes.unknown + outboxRes.recoveredUnknown;
      jobsDead = outboxRes.dead;

      if (jobsDead > 0 || jobsUnknown > 0) {
        finalStatus = "partial_failed";
        errorSummary = `Outbox 存在 ${jobsDead} 条死信与 ${jobsUnknown} 条 unknown 待核对任务。`;
      }
    }

    // 3. Bounded retention cleanup & unreplied private-message email reminders
    if (params.runKind !== "manual_outbox") {
      // Dynamically trim Telegram deleteMessages batches when Phase 1/2 was busy
      // to stay comfortably under Workers Free 50-subrequest limit.
      const phaseWorkCount =
        inboundRecovered + jobsSent + jobsRetried + jobsUnknown + jobsDead;
      const deleteMaxBatches =
        phaseWorkCount >= 6 ? 2 : phaseWorkCount >= 3 ? 4 : 8;

      const settings = await db
        .prepare(
          `SELECT inbound_retention_days, job_retention_days, message_retention_days
           FROM system_settings WHERE id = 1 LIMIT 1`,
        )
        .first<{
          inbound_retention_days: number;
          job_retention_days: number;
          message_retention_days: number;
        }>();

      await Promise.all([
        cleanupExpiredInboundEvents({
          db,
          retentionDays: settings?.inbound_retention_days ?? 7,
          limit: 50,
          now,
        }),
        cleanupExpiredEphemeralMedia({
          db,
          r2Bucket: params.env.MEDIA_BUCKET,
          limit: 20,
          now,
        }),
        cleanupExpiredDeliveryJobs({
          db,
          retentionDays: settings?.job_retention_days ?? 30,
          limit: 50,
          now,
        }),
        cleanupExpiredMessages({
          db,
          retentionDays: settings?.message_retention_days ?? 90,
          limit: 100,
          now,
        }),
        cleanupExpiredCallbackTokens({
          db,
          graceDays: 7,
          limit: 100,
          now,
        }),
        cleanupExpiredContactAndRoutingArtifacts({
          db,
          now,
        }),
        cleanupExpiredNexBridgeSessions({
          db,
          graceDays: 7,
          now,
        }),
        cleanupExpiredAdminSessions({
          db,
          graceDays: 7,
          limit: 100,
          now,
        }),
        processDueTrackedMessageDeletions({
          db,
          env: params.env,
          transport: params.transport,
          maxBatches: deleteMaxBatches,
          now,
        }),
        checkAndSendUnrepliedReminders({
          db,
          env: params.env,
          emailTransport: params.emailTransport,
          now,
        }),
      ]);
    }
  } catch (err) {
    finalStatus = "failed";
    errorSummary = sanitizeSensitiveMessage(
      err instanceof Error ? err.message : "Scheduled cycle failed",
    );
  } finally {
    try {
      await db
        .prepare(
          `UPDATE job_runs
           SET status = ?,
               finished_at = ?,
               inbound_recovered = ?,
               jobs_sent = ?,
               jobs_retried = ?,
               jobs_unknown = ?,
               jobs_dead = ?,
               error_summary = ?
           WHERE id = ?`,
        )
        .bind(
          finalStatus,
          new Date().toISOString(),
          inboundRecovered,
          jobsSent,
          jobsRetried,
          jobsUnknown,
          jobsDead,
          errorSummary,
          jobRunId,
        )
        .run();
    } catch {
      // Do not block lease release
    }
    try {
      await releaseJobLease(db, "cron_main", holderId);
    } catch {
      // Lease will auto-expire via TTL
    }
  }

  return {
    jobRunId,
    status: finalStatus,
    inboundRecovered,
    jobsSent,
    jobsRetried,
    jobsUnknown,
    jobsDead,
  };
}
