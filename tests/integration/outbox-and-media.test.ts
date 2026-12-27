import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { registerBot } from "../../src/worker/db/bots";
import { acquireJobLease, releaseJobLease } from "../../src/worker/db/installation";
import {
  cleanupExpiredEphemeralMedia,
  getBotCachedFileId,
  setBotCachedFileId,
  upsertInlineMediaAsset,
} from "../../src/worker/db/media";
import {
  cleanupExpiredDeliveryJobs,
  createDeliveryJob,
  getDeliveryJobWithTargets,
  manualTransitionDeliveryJob,
} from "../../src/worker/db/outbox";
import type { WorkerBindings } from "../../src/worker/env";
import {
  processDeliveryOutbox,
  recoverStaleLeasedJobs,
} from "../../src/worker/outbox/engine";
import {
  TelegramApiClient,
  type TelegramTransport,
} from "../../src/worker/telegram/client";
import {
  dispatchRichTelegramMessage,
  sendPhotoAssetWithFallback,
} from "../../src/worker/telegram/media";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;
const CRED_KEY = "synthetic-nexbot-credentials-key-32-chars-minimum";

afterEach(async () => {
  await reset();
});

async function setupEnv() {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  const cfgEnv: TestEnv = {
    ...testEnv,
    APP_ENV: "test",
    EXPECTED_SCHEMA_VERSION: "10",
    NEXBOT_CREDENTIALS_KEY: CRED_KEY,
  };
  const mainBot = await registerBot({
    db: cfgEnv.DB,
    env: cfgEnv,
    botKey: "main",
    displayName: "Main Bot",
    role: "primary",
    botToken: "111222333:AAFakeMainBotTokenForOutboxTests00001",
    activate: true,
    requestId: "r1",
  });
  const backupBot = await registerBot({
    db: cfgEnv.DB,
    env: cfgEnv,
    botKey: "backup",
    displayName: "Backup Bot",
    role: "backup",
    botToken: "444555666:AAFakeBackupBotTokenForOutboxTests002",
    activate: false,
    requestId: "r2",
  });
  return { cfgEnv, mainBot, backupBot };
}

describe("NB-02 Integration: Outbox State Machine, Concurrency, Multi-Target & Unknown Protection", () => {
  it("enforces idempotency replay/conflict, skips succeeded targets on retry, and converges to partial when retries exhaust", async () => {
    const { cfgEnv, mainBot } = await setupEnv();

    const j1 = await createDeliveryJob({
      db: cfgEnv.DB,
      serviceKey: "nexbridge_builtin",
      idempotencyKey: "sync:sess_1:PUBLIC",
      botId: mainBot.id,
      jobKind: "multi_target",
      payload: { text: "hello world" },
      targets: [
        { targetKey: "memos", targetType: "memos" },
        { targetKey: "channel_pub", targetType: "telegram_channel" },
      ],
      maxAttempts: 2,
    });
    expect(j1.ok).toBe(true);
    if (!j1.ok) return;

    // Replay same payload -> replayed=true
    const j1Replay = await createDeliveryJob({
      db: cfgEnv.DB,
      serviceKey: "nexbridge_builtin",
      idempotencyKey: "sync:sess_1:PUBLIC",
      botId: mainBot.id,
      jobKind: "multi_target",
      payload: { text: "hello world" },
      targets: [
        { targetKey: "memos", targetType: "memos" },
        { targetKey: "channel_pub", targetType: "telegram_channel" },
      ],
      maxAttempts: 2,
    });
    expect(j1Replay.ok).toBe(true);
    if (j1Replay.ok) {
      expect(j1Replay.replayed).toBe(true);
      expect(j1Replay.jobId).toBe(j1.jobId);
    }

    // Same key with different payload -> IDEMPOTENCY_CONFLICT
    const j1Conflict = await createDeliveryJob({
      db: cfgEnv.DB,
      serviceKey: "nexbridge_builtin",
      idempotencyKey: "sync:sess_1:PUBLIC",
      botId: mainBot.id,
      jobKind: "multi_target",
      payload: { text: "different payload" },
    });
    expect(j1Conflict.ok).toBe(false);
    if (!j1Conflict.ok) expect(j1Conflict.code).toBe("IDEMPOTENCY_CONFLICT");

    // Attempt 1: memos succeeds, channel_pub returns retryable 429
    const calls: string[] = [];
    const res1 = await processDeliveryOutbox({
      db: cfgEnv.DB,
      env: cfgEnv,
      executor: async ({ target }) => {
        calls.push(target.target_key);
        if (target.target_key === "memos") return { status: "sent" };
        return { status: "retry", detail: "429 rate limited", retryAfterSeconds: 60 };
      },
    });
    expect(res1.retried).toBe(1);
    expect(calls).toEqual(["channel_pub", "memos"]);

    // Attempt 2 (after backoff window): memos MUST be skipped; channel_pub exhausts maxAttempts=2 -> partial!
    const future = new Date(Date.now() + 120 * 1000);
    const res2 = await processDeliveryOutbox({
      db: cfgEnv.DB,
      env: cfgEnv,
      now: future,
      executor: async ({ target }) => {
        calls.push(target.target_key);
        return { status: "retry", detail: "still failing" };
      },
    });
    expect(res2.partial).toBe(1);
    expect(calls).toEqual(["channel_pub", "memos", "channel_pub"]);

    const loaded = await getDeliveryJobWithTargets(cfgEnv.DB, j1.jobId);
    expect(loaded?.job.status).toBe("partial");
    expect(loaded?.targets.find((t) => t.target_key === "memos")?.status).toBe("sent");
    expect(loaded?.targets.find((t) => t.target_key === "channel_pub")?.status).toBe("failed");
  });

  it("recovers crashed creation leases to unknown (never auto-retried or auto-deleted) and edit leases to retry, with lease mutex protection", async () => {
    const { cfgEnv, mainBot } = await setupEnv();

    const createJob = await createDeliveryJob({
      db: cfgEnv.DB,
      serviceKey: "nexsub",
      idempotencyKey: "send:1",
      botId: mainBot.id,
      jobKind: "send",
      payload: { text: "bill" },
    });
    const editJob = await createDeliveryJob({
      db: cfgEnv.DB,
      serviceKey: "nexsub",
      idempotencyKey: "edit:1",
      botId: mainBot.id,
      jobKind: "edit",
      payload: { text: "bill updated" },
    });
    if (!createJob.ok || !editJob.ok) throw new Error("setup failed");

    // Simulate crashed workers holding expired leases
    const expiredIso = new Date(Date.now() - 10_000).toISOString();
    await cfgEnv.DB.prepare(
      `UPDATE delivery_jobs SET status = 'leased', lease_until = ? WHERE id IN (?, ?)`,
    )
      .bind(expiredIso, createJob.jobId, editJob.jobId)
      .run();

    const recovered = await recoverStaleLeasedJobs(cfgEnv.DB);
    expect(recovered.recoveredUnknown).toBe(1);
    expect(recovered.recoveredRetry).toBe(1);

    const cLoaded = await getDeliveryJobWithTargets(cfgEnv.DB, createJob.jobId);
    const eLoaded = await getDeliveryJobWithTargets(cfgEnv.DB, editJob.jobId);
    expect(cLoaded?.job.status).toBe("unknown");
    expect(eLoaded?.job.status).toBe("retry");

    // Verify lease mutex prevents concurrent outbox dispatch
    const acquired = await acquireJobLease({
      db: cfgEnv.DB,
      leaseKey: "outbox_dispatch",
      holderId: "other_worker",
      ttlSeconds: 60,
    });
    expect(acquired).toBe(true);
    let executed = 0;
    await processDeliveryOutbox({
      db: cfgEnv.DB,
      env: cfgEnv,
      executor: async () => {
        executed += 1;
        return { status: "sent" };
      },
    });
    expect(executed).toBe(0);
    await releaseJobLease(cfgEnv.DB, "outbox_dispatch", "other_worker");

    // Unresolved unknown job MUST NOT be deleted by retention cleanup even 90 days later
    const farFuture = new Date(Date.now() + 90 * 24 * 3600 * 1000);
    const cleaned = await cleanupExpiredDeliveryJobs({
      db: cfgEnv.DB,
      retentionDays: 30,
      now: farFuture,
    });
    expect(cleaned).toBe(0);
    expect((await getDeliveryJobWithTargets(cfgEnv.DB, createJob.jobId))?.job.status).toBe("unknown");

    // Manual resolve unknown -> sent
    const resolved = await manualTransitionDeliveryJob({
      db: cfgEnv.DB,
      jobId: createJob.jobId,
      nextStatus: "sent",
      note: "已人工核实群内已送达",
      requestId: "req_resolve",
    });
    expect(resolved.ok).toBe(true);
    expect((await getDeliveryJobWithTargets(cfgEnv.DB, createJob.jobId))?.job.status).toBe("sent");
  });
});

describe("NB-02 Integration: Per-Bot Media Isolation, Fallback Re-upload, Album & Ephemeral Cleanup", () => {
  it("isolates file_id per bot, falls back to source binary on fileIdInvalid, degrades long captions, and protects active-job ephemeral media", async () => {
    const { cfgEnv, mainBot, backupBot } = await setupEnv();
    const sampleBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

    const asset = await upsertInlineMediaAsset({
      db: cfgEnv.DB,
      serviceKey: "nexsub",
      mediaKey: "qr_01",
      bytes: sampleBytes,
      contentType: "image/png",
      filename: "qr.png",
      retention: "reusable",
    });

    // Seed stale cached file_id for mainBot only
    await setBotCachedFileId(cfgEnv.DB, asset.id, mainBot.id, "stale_main_fid");
    expect(await getBotCachedFileId(cfgEnv.DB, asset.id, backupBot.id)).toBeNull();

    const methodsCalled: string[] = [];
    let msgSeq = 100;
    const transport: TelegramTransport = {
      async callMethod(_token, method, body) {
        methodsCalled.push(method + (body instanceof FormData ? ":bytes" : ":json"));
        if (method === "sendPhoto" && !(body instanceof FormData)) {
          return {
            httpStatus: 400,
            json: { ok: false, error_code: 400, description: "Bad Request: wrong file identifier" },
          };
        }
        msgSeq += 1;
        if (method === "sendPhoto") {
          return {
            httpStatus: 200,
            json: {
              ok: true,
              result: { message_id: msgSeq, photo: [{ file_id: `fresh_fid_${msgSeq}` }] },
            },
          };
        }
        if (method === "sendMediaGroup") {
          return {
            httpStatus: 200,
            json: { ok: true, result: [{ message_id: msgSeq }, { message_id: msgSeq + 1 }] },
          };
        }
        return { httpStatus: 200, json: { ok: true, result: { message_id: msgSeq } } };
      },
    };

    const client = new TelegramApiClient({
      botToken: "111222333:AAFakeMainBotTokenForOutboxTests00001",
      transport,
    });

    // 1. Stale file_id -> falls back to sendPhotoByBytes and updates cache
    const photoRes = await sendPhotoAssetWithFallback({
      db: cfgEnv.DB,
      client,
      botId: mainBot.id,
      serviceKey: "nexsub",
      mediaKey: "qr_01",
      chatId: "-1001",
      caption: "短说明",
    });
    expect(photoRes.ok).toBe(true);
    expect(methodsCalled).toEqual(["sendPhoto:json", "sendPhoto:bytes"]);
    expect(await getBotCachedFileId(cfgEnv.DB, asset.id, mainBot.id)).toBe("fresh_fid_101");
    expect(await getBotCachedFileId(cfgEnv.DB, asset.id, backupBot.id)).toBeNull();

    // 2. Album + long text (>950 chars) -> sendMediaGroup first, then reply text chunks
    methodsCalled.length = 0;
    let persistedAlbumId: string | null = null;
    const albumRes = await dispatchRichTelegramMessage({
      db: cfgEnv.DB,
      client,
      botId: mainBot.id,
      serviceKey: "nexbridge_builtin",
      chatId: "-10099",
      text: "超长正文内容".repeat(200),
      photoFileIds: ["fid_a", "fid_b"],
      onMediaSent: async (mid) => {
        persistedAlbumId = mid;
      },
    });
    expect(albumRes.ok).toBe(true);
    expect(persistedAlbumId).not.toBeNull();
    expect(methodsCalled[0]).toBe("sendMediaGroup:json");
    expect(methodsCalled[1]).toBe("sendMessage:json");

    // 3. Ephemeral media referenced by pending/unknown job MUST NOT be cleaned up
    await upsertInlineMediaAsset({
      db: cfgEnv.DB,
      serviceKey: "nexsub",
      mediaKey: "backup_temp_01",
      bytes: sampleBytes,
      contentType: "application/octet-stream",
      filename: "backup.nxbk",
      retention: "ephemeral",
      ttlHours: 1,
    });
    await createDeliveryJob({
      db: cfgEnv.DB,
      serviceKey: "nexsub",
      idempotencyKey: "bkp:1",
      botId: mainBot.id,
      jobKind: "send",
      payload: { mediaKey: "backup_temp_01" },
    });

    const deletedProtected = await cleanupExpiredEphemeralMedia({
      db: cfgEnv.DB,
      now: new Date(Date.now() + 48 * 3600 * 1000),
    });
    expect(deletedProtected).toBe(0);
  });
});
