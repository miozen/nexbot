import { sanitizeSensitiveMessage } from "../../domain/auth/crypto";
import { computeRetryBackoffSeconds } from "../../domain/telegram/formatting";
import type { DeliveryJobStatus, DeliveryTargetStatus } from "../../shared/api";
import { getActiveBot, resolveBotCredentialsById } from "../db/bots";
import {
  acquireJobLease,
  readInstallationState,
  readSystemSettings,
  releaseJobLease,
} from "../db/installation";
import {
  getDeliveryJobWithTargets,
  type DeliveryJobRow,
  type DeliveryTargetRow,
} from "../db/outbox";
import { trackMessagesIfConfigured } from "../db/trackedMessages";
import { sendCloudflareEmail, type EmailTransport } from "../email/client";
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
  client: TelegramApiClient | null;
  payload: Record<string, unknown>;
  emailTransport?: EmailTransport;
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

interface FailureAlertItem {
  jobId: string;
  serviceKey: string;
  status: "dead" | "unknown" | "partial";
  errorSummary: string;
}

const CREATION_JOB_KINDS = new Set([
  "send",
  "upsert",
  "multi_target",
  "contact_relay",
  "web_reply",
]);

async function sendDeliveryFailureAlert(params: {
  db: D1Database;
  env: WorkerBindings;
  alerts: FailureAlertItem[];
  transport?: TelegramTransport;
  emailTransport?: EmailTransport;
}): Promise<void> {
  if (params.alerts.length === 0) return;
  try {
    const [installRes, activeBot, settings] = await Promise.all([
      readInstallationState(params.db),
      getActiveBot(params.db),
      readSystemSettings(params.db),
    ]);

    const svcRows = await params.db
      .prepare(`SELECT service_key, display_name FROM services`)
      .all<{ service_key: string; display_name: string }>();
    const svcNames = new Map(
      svcRows.results.map((r) => [r.service_key, r.display_name]),
    );

    const statusLabel = (s: FailureAlertItem["status"]) =>
      s === "dead" ? "失败(dead)" : s === "unknown" ? "结果未知(unknown)" : "部分失败(partial)";

    const lines = params.alerts.map((a, idx) => {
      const svc = svcNames.get(a.serviceKey) ?? a.serviceKey;
      const err = (a.errorSummary || "未知错误").slice(0, 120);
      return `${idx + 1}. [${statusLabel(a.status)}] ${svc} · ${a.jobId}\n   原因：${err}`;
    });

    const text = `⚠️ NexBot 投递异常提醒（共 ${params.alerts.length} 条）\n\n${lines.join("\n")}`;

    let telegramAlertSent = false;
    const adminChatId = installRes.installation?.adminPrivateChatId;
    if (adminChatId && activeBot) {
      const creds = await resolveBotCredentialsById(
        params.db,
        params.env,
        activeBot.id,
      );
      if (creds && creds.bot.status !== "disabled") {
        const alertClient = new TelegramApiClient({
          botToken: creds.botToken,
          baseUrl: params.env.TELEGRAM_API_BASE_URL,
          transport: params.transport,
        });
        const res = await alertClient.sendMessage({
          chatId: adminChatId,
          text,
          parseMode: null,
        });
        if (res.ok) {
          telegramAlertSent = true;
        } else {
          console.error("[outbox] Failed to send delivery failure alert:", res.description);
        }
      }
    }

    // Email fallback / companion notification when enabled in settings
    if (
      settings.failureAlertEmailEnabled &&
      settings.emailEnabled &&
      settings.emailFrom &&
      settings.emailTo
    ) {
      const emailRes = await sendCloudflareEmail({
        env: params.env,
        transport: params.emailTransport,
        payload: {
          from: settings.emailFrom,
          to: settings.emailTo,
          subject: `NexBot 投递异常提醒（${params.alerts.length} 条）`,
          text: telegramAlertSent
            ? text
            : `${text}\n\n（注：Telegram 告警未能送达，本次由 Email 兜底通知）`,
        },
      });
      if (!emailRes.ok && emailRes.outcome !== "unconfigured") {
        console.error("[outbox] Failed to send email failure alert:", emailRes.description);
      }
    }
  } catch (err) {
    console.error("[outbox] Delivery failure alert threw:", err);
  }
}

/**
 * Recover stale 'leased' jobs whose Worker execution crashed or timed out:
 * - Creation sends -> 'unknown' (NEVER auto-retry to avoid duplicates)
 * - Idempotent edits / pins -> 'retry'
 */
export async function recoverStaleLeasedJobs(
  db: D1Database,
  now: Date = new Date(),
): Promise<{
  recoveredUnknown: number;
  recoveredRetry: number;
  recoveredUnknownItems: FailureAlertItem[];
}> {
  const nowIso = now.toISOString();
  const staleCreationRows = await db
    .prepare(
      `SELECT id, service_key, last_error
       FROM delivery_jobs
       WHERE status = 'leased'
         AND lease_until IS NOT NULL
         AND lease_until <= ?
         AND job_kind IN ('send', 'upsert', 'multi_target', 'contact_relay', 'web_reply')`,
    )
    .bind(nowIso)
    .all<{ id: string; service_key: string; last_error: string | null }>();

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
           AND job_kind IN ('send', 'upsert', 'multi_target', 'contact_relay', 'web_reply')`,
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

  const recoveredUnknown = unknownRes?.meta.changes ?? 0;
  const recoveredUnknownItems: FailureAlertItem[] =
    recoveredUnknown > 0
      ? staleCreationRows.results.map((r) => ({
          jobId: r.id,
          serviceKey: r.service_key,
          status: "unknown",
          errorSummary:
            r.last_error ?? "派发租约过期，创建型发送结果未知，请人工核对",
        }))
      : [];

  return {
    recoveredUnknown,
    recoveredRetry: retryRes?.meta.changes ?? 0,
    recoveredUnknownItems,
  };
}

/**
 * Process due delivery_jobs under a distributed lease lock (Workers Free safe batch <= 10).
 * Loops while holding the lock to drain newly-arrived due jobs up to the batch limit,
 * and re-checks once after releasing the lock to avoid missing jobs enqueued right before release.
 */
export async function processDeliveryOutbox(params: {
  db: D1Database;
  env: WorkerBindings;
  executor: TargetExecutor;
  transport?: TelegramTransport;
  emailTransport?: EmailTransport;
  limit?: number;
  now?: Date;
  /** Internal guard to ensure at most one post-release recheck pass. */
  _isRecheckPass?: boolean;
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

  const maxBatch = Math.min(Math.max(params.limit ?? 10, 1), 10);
  const resolveNow = () => params.now ?? new Date();
  const initialNow = resolveNow();
  const holderId = `outbox_${crypto.randomUUID().slice(0, 8)}`;
  const leased = await acquireJobLease({
    db: params.db,
    leaseKey: "outbox_dispatch",
    holderId,
    ttlSeconds: 120,
    now: initialNow,
  });

  if (!leased) {
    return summary;
  }

  const failureAlerts: FailureAlertItem[] = [];
  let processedCount = 0;

  try {
    const recovered = await recoverStaleLeasedJobs(params.db, initialNow);
    summary.recoveredUnknown = recovered.recoveredUnknown;
    summary.recoveredRetry = recovered.recoveredRetry;
    failureAlerts.push(...recovered.recoveredUnknownItems);

    // Loop while holding lock until no due jobs remain or batch limit is reached
    while (processedCount < maxBatch) {
      const iterNow = resolveNow();
      const nowIso = iterNow.toISOString();
      const remaining = maxBatch - processedCount;

      const dueRows = await params.db
        .prepare(
          `SELECT id FROM delivery_jobs
           WHERE status IN ('pending', 'retry')
             AND next_attempt_at <= ?
           ORDER BY created_at ASC
           LIMIT ?`,
        )
        .bind(nowIso, remaining)
        .all<{ id: string }>();

      if (dueRows.results.length === 0) {
        break;
      }

      let claimedAnyInRound = false;

      for (const row of dueRows.results) {
        if (processedCount >= maxBatch) break;

        const leaseUntil = new Date(iterNow.getTime() + 90 * 1000).toISOString();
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
        claimedAnyInRound = true;
        processedCount += 1;

        const loaded = await getDeliveryJobWithTargets(params.db, row.id);
        if (!loaded) continue;

        const { job, targets } = loaded;
        if (targets.length === 0) {
          const ageMs = iterNow.getTime() - new Date(job.created_at).getTime();
          if (ageMs < 10_000) {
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
            const errMsg = "任务缺少派发目标记录，无法投递";
            await params.db
              .prepare(
                `UPDATE delivery_jobs
                 SET status = 'dead',
                     lease_until = NULL,
                     last_error = ?,
                     completed_at = ?,
                     updated_at = ?
                 WHERE id = ?`,
              )
              .bind(errMsg, nowIso, nowIso, job.id)
              .run();
            summary.dead += 1;
            failureAlerts.push({
              jobId: job.id,
              serviceKey: job.service_key,
              status: "dead",
              errorSummary: errMsg,
            });
          }
          continue;
        }

        const creds = job.bot_id
          ? await resolveBotCredentialsById(params.db, params.env, job.bot_id)
          : null;
        const activeBotCreds =
          creds && creds.bot.status !== "disabled" ? creds : null;
        const sensitiveSecrets = activeBotCreds
          ? [activeBotCreds.botToken, activeBotCreds.webhookSecret]
          : [];

        const client =
          activeBotCreds && job.bot_id
            ? new TelegramApiClient({
                botToken: activeBotCreds.botToken,
                baseUrl: params.env.TELEGRAM_API_BASE_URL,
                transport: params.transport,
                onMessagesSent: async ({ chatId, topicId, messageIds }) => {
                  await trackMessagesIfConfigured({
                    db: params.db,
                    botId: job.bot_id!,
                    chatId,
                    topicId,
                    messageIds,
                  });
                },
              })
            : null;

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
        const afterPersistHooks: Array<() => Promise<void>> = [];

        for (const target of targets) {
          // Never re-execute targets that already succeeded or were skipped!
          if (target.status === "sent" || target.status === "skipped") {
            finalTargetStatuses.push(target.status);
            continue;
          }

          let execRes: TargetExecutionResult;
          const requiresTelegramClient =
            target.target_type === "telegram_chat" ||
            target.target_type === "telegram_channel";

          if (requiresTelegramClient && !client) {
            execRes = {
              status: "failed",
              detail: "归属机器人未配置、凭据不可解或已停用",
            };
          } else {
            try {
              execRes = await params.executor({
                job,
                target,
                client,
                payload,
                emailTransport: params.emailTransport,
              });
            } catch (err) {
              const msg =
                err instanceof Error
                  ? err.message
                  : "Target executor threw unexpectedly";
              execRes = {
                status: CREATION_JOB_KINDS.has(job.job_kind) ? "unknown" : "retry",
                detail: msg,
              };
            }
          }

          let resolvedTargetStatus: DeliveryTargetStatus = execRes.status;
          if (resolvedTargetStatus === "retry" && exhausted) {
            resolvedTargetStatus = "failed";
          }

          if (
            execRes.retryAfterSeconds &&
            execRes.retryAfterSeconds > (maxRetryAfter ?? 0)
          ) {
            maxRetryAfter = execRes.retryAfterSeconds;
          }

          const safeDetail = execRes.detail
            ? sanitizeSensitiveMessage(execRes.detail, sensitiveSecrets)
            : null;
          if (
            safeDetail &&
            resolvedTargetStatus !== "sent" &&
            resolvedTargetStatus !== "skipped"
          ) {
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
            afterPersistHooks.push(execRes.afterPersist);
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
        } else if (
          finalTargetStatuses.every((s) => s === "sent" || s === "skipped")
        ) {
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
          const waitSec = computeRetryBackoffSeconds(
            nextJobAttempts,
            maxRetryAfter,
          );
          nextAttemptAt = new Date(Date.now() + waitSec * 1000).toISOString();
        }

        const joinedErrors =
          errorMessages.length > 0 ? errorMessages.join(" | ").slice(0, 300) : null;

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
            joinedErrors,
            isTerminal ? 1 : 0,
            doneIso,
            doneIso,
            job.id,
          )
          .run();

        for (const hook of afterPersistHooks) {
          try {
            await hook();
          } catch (err) {
            const safeMsg = sanitizeSensitiveMessage(
              err instanceof Error ? err.message : String(err),
              sensitiveSecrets,
            );
            console.error(`[outbox] afterPersist hook failed for job ${job.id}:`, safeMsg);
          }
        }

        if (nextJobStatus === "sent") {
          summary.sent += 1;
        } else if (nextJobStatus === "partial") {
          summary.partial += 1;
          failureAlerts.push({
            jobId: job.id,
            serviceKey: job.service_key,
            status: "partial",
            errorSummary: joinedErrors ?? "部分目标投递失败",
          });
        } else if (nextJobStatus === "retry") {
          summary.retried += 1;
        } else if (nextJobStatus === "unknown") {
          summary.unknown += 1;
          failureAlerts.push({
            jobId: job.id,
            serviceKey: job.service_key,
            status: "unknown",
            errorSummary: joinedErrors ?? "创建型投递结果未知，请人工核对",
          });
        } else if (nextJobStatus === "dead") {
          summary.dead += 1;
          failureAlerts.push({
            jobId: job.id,
            serviceKey: job.service_key,
            status: "dead",
            errorSummary: joinedErrors ?? "投递永久失败",
          });
        }
      }

      if (!claimedAnyInRound) {
        break;
      }
    }

    // Send one merged direct alert to admin if any job newly entered dead/unknown/partial
    if (failureAlerts.length > 0) {
      await sendDeliveryFailureAlert({
        db: params.db,
        env: params.env,
        alerts: failureAlerts,
        transport: params.transport,
        emailTransport: params.emailTransport,
      });
    }
  } finally {
    await releaseJobLease(params.db, "outbox_dispatch", holderId);
  }

  // Post-release recheck: catch any due job enqueued right before lease release
  if (!params._isRecheckPass && processedCount < maxBatch) {
    const checkNowIso = resolveNow().toISOString();
    const pendingHit = await params.db
      .prepare(
        `SELECT 1 AS hit FROM delivery_jobs
         WHERE status IN ('pending', 'retry')
           AND next_attempt_at <= ?
         LIMIT 1`,
      )
      .bind(checkNowIso)
      .first<{ hit: number }>();

    if (pendingHit) {
      const followUp = await processDeliveryOutbox({
        ...params,
        limit: maxBatch - processedCount,
        _isRecheckPass: true,
      });
      summary.sent += followUp.sent;
      summary.partial += followUp.partial;
      summary.retried += followUp.retried;
      summary.unknown += followUp.unknown;
      summary.dead += followUp.dead;
      summary.skipped += followUp.skipped;
      summary.recoveredUnknown += followUp.recoveredUnknown;
      summary.recoveredRetry += followUp.recoveredRetry;
    }
  }

  return summary;
}
