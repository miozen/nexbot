import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import {
  cleanupExpiredAdminSessions,
  createAdminSession,
} from "../../src/worker/admin/auth";
import { registerBot } from "../../src/worker/db/bots";
import {
  createDeliveryJob,
  getDeliveryJobWithTargets,
  manualTransitionDeliveryJob,
} from "../../src/worker/db/outbox";
import { createRoute } from "../../src/worker/db/routes";
import { registerService } from "../../src/worker/db/services";
import type { WorkerBindings } from "../../src/worker/env";
import {
  createGatewayTargetExecutor,
  type ServiceFetchFn,
} from "../../src/worker/gateway/dispatcher";
import { createApp } from "../../src/worker/http/app";
import {
  NEXBRIDGE_ROUTE_PUBLIC_CHANNEL,
  NEXBRIDGE_SERVICE_KEY,
} from "../../src/worker/modules/nexbridge/handler";
import { processDeliveryOutbox } from "../../src/worker/outbox/engine";
import type { TelegramTransport } from "../../src/worker/telegram/client";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;
const CRED_KEY = "synthetic-nexbot-credentials-key-32-chars-minimum";
const WEBHOOK_SECRET = "synthetic-webhook-secret-audit-fixes-01";
const BOOTSTRAP_SECRET = "synthetic-bootstrap-secret-16-chars-min";
const RECOVERY_SECRET = "synthetic-recovery-secret-16-chars-min";

afterEach(async () => {
  await reset();
});

describe("Code Audit Regression Fixes", () => {
  it("keeps concurrent non-NexBridge jobs alive during NexBridge publish and updates result message with committed target status", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const cfgEnv: TestEnv = {
      ...testEnv,
      APP_ENV: "test",
      EXPECTED_SCHEMA_VERSION: "11",
      NEXBOT_CREDENTIALS_KEY: CRED_KEY,
      MEMOS_BASE_URL: "https://memos.example.test",
      MEMOS_TOKEN: "synthetic-memos-token-audit",
    };

    const bot = await registerBot({
      db: cfgEnv.DB,
      env: cfgEnv,
      botKey: "main",
      displayName: "Main Bot",
      role: "primary",
      botToken: "111222333:AAFakeMainBotTokenForAuditFixesTests1",
      webhookSecret: WEBHOOK_SECRET,
      activate: true,
      requestId: "audit_bot",
    });

    await cfgEnv.DB.prepare(
      `UPDATE installation SET admin_tg_user_id = '777001', admin_private_chat_id = '777001' WHERE id = 1`,
    ).run();

    await createRoute({
      db: cfgEnv.DB,
      routeKey: "nexbridge.inbox",
      serviceKey: NEXBRIDGE_SERVICE_KEY,
      direction: "inbound",
      targetChatId: "777001",
      targetTopicId: "888",
      accessPolicy: "admin_only",
      requestId: "audit_nb_in",
    });
    await createRoute({
      db: cfgEnv.DB,
      routeKey: NEXBRIDGE_ROUTE_PUBLIC_CHANNEL,
      serviceKey: NEXBRIDGE_SERVICE_KEY,
      direction: "outbound",
      targetChatId: "-1009001",
      accessPolicy: "admin_only",
      requestId: "audit_nb_pub",
    });

    // Queue a pending non-NexBridge job BEFORE NexBridge publish triggers outbox
    const otherJob = await createDeliveryJob({
      db: cfgEnv.DB,
      serviceKey: "nexsub",
      idempotencyKey: "audit:other:1",
      botId: bot.id,
      jobKind: "send",
      payload: {
        mode: "create",
        runtimeEpoch: 1,
        targets: {
          primary: {
            targetKey: "primary",
            routeKey: "nexsub.admin.dm",
            chatId: "777001",
            topicId: null,
            text: "NexSub 账单提醒",
            parseMode: null,
          },
        },
      },
    });
    expect(otherJob.ok).toBe(true);

    let msgSeq = 100;
    const editedTexts: string[] = [];
    const sentChats: string[] = [];
    const transport: TelegramTransport = {
      async callMethod(_token, method, body) {
        const payload = body as Record<string, unknown>;
        if (method === "sendMessage") {
          sentChats.push(String(payload.chat_id));
          msgSeq += 1;
          return { httpStatus: 200, json: { ok: true, result: { message_id: msgSeq } } };
        }
        if (method === "editMessageText") {
          editedTexts.push(String(payload.text ?? ""));
          return { httpStatus: 200, json: { ok: true, result: true } };
        }
        return { httpStatus: 200, json: { ok: true, result: true } };
      },
    };

    const serviceFetch: ServiceFetchFn = async () =>
      new Response(JSON.stringify({ name: "memos/audit_1" }), { status: 200 });

    const app = createApp({ transport, serviceFetch });

    // Stage a text note in NexBridge inbox
    await app.fetch(
      new Request("https://nexbot.local/telegram/webhook/main", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 901,
          message: {
            message_id: 10,
            date: 1735000001,
            message_thread_id: 888,
            chat: { id: 777001, type: "private" },
            from: { id: 777001, is_bot: false, first_name: "Owner" },
            text: "测试同步内容",
          },
        }),
      }),
      cfgEnv,
    );

    const pubToken = await cfgEnv.DB.prepare(
      `SELECT token, bound_message_id FROM callback_tokens
       WHERE service_key = ? AND action = 'nb_publish' AND payload_json LIKE '%"PUBLIC"%' LIMIT 1`,
    )
      .bind(NEXBRIDGE_SERVICE_KEY)
      .first<{ token: string; bound_message_id: string }>();
    expect(pubToken).toBeTruthy();

    // Trigger PUBLIC publish
    await app.fetch(
      new Request("https://nexbot.local/telegram/webhook/main", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 902,
          callback_query: {
            id: "cbq_audit_pub",
            from: { id: 777001, is_bot: false, first_name: "Owner" },
            data: pubToken!.token,
            message: {
              message_id: Number(pubToken!.bound_message_id),
              message_thread_id: 888,
              date: 1735000002,
              chat: { id: 777001, type: "private" },
            },
          },
        }),
      }),
      cfgEnv,
    );

    // 1. Concurrent NexSub job MUST be delivered (sent), NOT killed as dead
    if (otherJob.ok) {
      const loadedOther = await getDeliveryJobWithTargets(cfgEnv.DB, otherJob.jobId);
      expect(loadedOther?.job.status).toBe("sent");
    }

    // 2. Final edited result message MUST reflect committed success for both targets
    const lastEdit = editedTexts[editedTexts.length - 1] ?? "";
    expect(lastEdit).toContain("Memos：成功");
    expect(lastEdit).toContain("TG频道：成功");
  });

  it("supports idempotent replay with buttons (no 409 / no orphan tokens), prefix wildcard route scope, multi-photo rejection, and D1 media 700KB cap", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const cfgEnv: TestEnv = {
      ...testEnv,
      APP_ENV: "test",
      EXPECTED_SCHEMA_VERSION: "11",
      NEXBOT_CREDENTIALS_KEY: CRED_KEY,
    };

    await registerBot({
      db: cfgEnv.DB,
      env: cfgEnv,
      botKey: "main",
      displayName: "Main Bot",
      role: "primary",
      botToken: "111222333:AAFakeMainBotTokenForAuditFixesTests2",
      activate: true,
      requestId: "audit_bot_2",
    });

    const nexsub = await registerService({
      db: cfgEnv.DB,
      env: cfgEnv,
      serviceKey: "nexsub",
      displayName: "NexSub",
      kind: "http",
      endpointUrl: "https://nexsub.example.test",
      allowedActions: ["send", "edit", "media_write"],
      allowedRouteKeys: ["nexsub.car.*"], // Prefix wildcard!
      requestId: "audit_svc_1",
    });

    await createRoute({
      db: cfgEnv.DB,
      routeKey: "nexsub.car.group_a",
      serviceKey: "nexsub",
      direction: "outbound",
      targetChatId: "-100123456",
      accessPolicy: "bound_group",
      requestId: "audit_rt_1",
    });

    let msgSeq = 200;
    const transport: TelegramTransport = {
      async callMethod() {
        msgSeq += 1;
        return { httpStatus: 200, json: { ok: true, result: { message_id: msgSeq } } };
      },
    };
    const app = createApp({ transport });

    const bodyWithButtons = {
      routeKey: "nexsub.car.group_a",
      mode: "create",
      content: { text: "账单通知" },
      buttons: [[{ text: "确认", action: "confirm", payload: { id: 1 } }]],
    };

    // 1. First request succeeds via prefix wildcard `nexsub.car.*`
    const r1 = await app.fetch(
      new Request("https://nexbot.local/api/gw/v1/messages/dispatch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-NexBot-Service": "nexsub",
          Authorization: `Bearer ${nexsub.apiToken}`,
          "Idempotency-Key": "btn-idem-001",
        },
        body: JSON.stringify(bodyWithButtons),
      }),
      cfgEnv,
    );
    expect(r1.status).toBe(202);
    const j1 = (await r1.json()) as { data: { jobId: string; replayed: boolean } };
    expect(j1.data.replayed).toBe(false);

    const tokenCountAfterFirst = await cfgEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM callback_tokens`,
    ).first<{ cnt: number }>();
    expect(tokenCountAfterFirst?.cnt).toBe(1);

    // 2. Identical retry with same Idempotency-Key MUST replay 202 (NOT 409) and issue 0 new tokens
    const r2 = await app.fetch(
      new Request("https://nexbot.local/api/gw/v1/messages/dispatch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-NexBot-Service": "nexsub",
          Authorization: `Bearer ${nexsub.apiToken}`,
          "Idempotency-Key": "btn-idem-001",
        },
        body: JSON.stringify(bodyWithButtons),
      }),
      cfgEnv,
    );
    expect(r2.status).toBe(202);
    const j2 = (await r2.json()) as { data: { jobId: string; replayed: boolean } };
    expect(j2.data.replayed).toBe(true);
    expect(j2.data.jobId).toBe(j1.data.jobId);

    const tokenCountAfterReplay = await cfgEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM callback_tokens`,
    ).first<{ cnt: number }>();
    expect(tokenCountAfterReplay?.cnt).toBe(1);

    // 3. Multiple photo mediaKeys rejected cleanly with 400
    const rMultiPhoto = await app.fetch(
      new Request("https://nexbot.local/api/gw/v1/messages/dispatch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-NexBot-Service": "nexsub",
          Authorization: `Bearer ${nexsub.apiToken}`,
          "Idempotency-Key": "multi-photo-001",
        },
        body: JSON.stringify({
          routeKey: "nexsub.car.group_a",
          content: {
            text: "多图",
            media: [
              { type: "photo", mediaKey: "p1" },
              { type: "photo", mediaKey: "p2" },
            ],
          },
        }),
      }),
      cfgEnv,
    );
    expect(rMultiPhoto.status).toBe(400);

    // 4. Media upload > 700 KB without R2 rejected with 413
    const bigBytes = new Uint8Array(750 * 1024);
    const rBigMedia = await app.fetch(
      new Request("https://nexbot.local/api/gw/v1/media/too_big", {
        method: "PUT",
        headers: {
          "X-NexBot-Service": "nexsub",
          Authorization: `Bearer ${nexsub.apiToken}`,
          "Content-Type": "image/png",
        },
        body: bigBytes,
      }),
      cfgEnv,
    );
    expect(rBigMedia.status).toBe(413);
  });

  it("guards empty-target outbox jobs, syncs target status on manual resolve, enforces recovery expiry NaN check, blocks direct active status, rate-limits login, and cleans expired sessions", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const cfgEnv: TestEnv = {
      ...testEnv,
      APP_ENV: "test",
      EXPECTED_SCHEMA_VERSION: "11",
      NEXBOT_CREDENTIALS_KEY: CRED_KEY,
      ADMIN_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET,
      ADMIN_RECOVERY_SECRET: RECOVERY_SECRET,
      ADMIN_RECOVERY_EXPIRES_AT: "not-a-valid-date",
    };

    const bot = await registerBot({
      db: cfgEnv.DB,
      env: cfgEnv,
      botKey: "main",
      displayName: "Main Bot",
      role: "primary",
      botToken: "111222333:AAFakeMainBotTokenForAuditFixesTests3",
      activate: false,
      requestId: "audit_bot_3",
    });

    // 1. Outbox job with 0 targets older than 10s MUST become `dead`, never `sent`
    const oldTime = new Date(Date.now() - 60_000).toISOString();
    await cfgEnv.DB.prepare(
      `INSERT INTO delivery_jobs (
         id, service_key, idempotency_key, request_hash, bot_id, job_kind,
         status, attempts, max_attempts, next_attempt_at, payload_json, created_at, updated_at
       ) VALUES ('job_no_targets', 'nexsub', 'k_empty', 'h_empty', ?, 'send', 'pending', 0, 5, ?, '{}', ?, ?)`,
    )
      .bind(bot.id, oldTime, oldTime, oldTime)
      .run();

    const outboxSummary = await processDeliveryOutbox({
      db: cfgEnv.DB,
      env: cfgEnv,
      executor: createGatewayTargetExecutor({ db: cfgEnv.DB, env: cfgEnv }),
    });
    expect(outboxSummary.sent).toBe(0);
    expect(outboxSummary.dead).toBe(1);

    // 2. Manual transition to `sent` also marks pending/unknown targets as `sent`
    const unkJob = await createDeliveryJob({
      db: cfgEnv.DB,
      serviceKey: "nexsub",
      idempotencyKey: "k_manual_sync",
      botId: bot.id,
      jobKind: "send",
      payload: {},
    });
    expect(unkJob.ok).toBe(true);
    if (unkJob.ok) {
      await cfgEnv.DB.prepare(
        `UPDATE delivery_jobs SET status = 'unknown' WHERE id = ?`,
      )
        .bind(unkJob.jobId)
        .run();
      await cfgEnv.DB.prepare(
        `UPDATE delivery_targets SET status = 'unknown' WHERE job_id = ?`,
      )
        .bind(unkJob.jobId)
        .run();
      const res = await manualTransitionDeliveryJob({
        db: cfgEnv.DB,
        jobId: unkJob.jobId,
        nextStatus: "sent",
        requestId: "req_manual",
      });
      expect(res.ok).toBe(true);
      const after = await getDeliveryJobWithTargets(cfgEnv.DB, unkJob.jobId);
      expect(after?.job.status).toBe("sent");
      expect(after?.targets[0]?.status).toBe("sent");
    }

    const app = createApp();

    // 3. Invalid ADMIN_RECOVERY_EXPIRES_AT MUST reject (401), not bypass
    const rRecoverBadDate = await app.fetch(
      new Request("https://nexbot.local/api/v1/auth/recover", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          recoverySecret: RECOVERY_SECRET,
          newPassword: "NewStrongPassword1234",
        }),
      }),
      cfgEnv,
    );
    expect(rRecoverBadDate.status).toBe(401);

    // 4. Setup admin, then verify /bots/:botId/status rejects `active`
    const rSetup = await app.fetch(
      new Request("https://nexbot.local/api/v1/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bootstrapSecret: BOOTSTRAP_SECRET,
          password: "StrongPassword1234",
        }),
      }),
      cfgEnv,
    );
    expect(rSetup.status).toBe(200);
    const cookie = (rSetup.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const csrf = ((await rSetup.json()) as { data: { csrfToken: string } }).data.csrfToken;

    const rDirectActive = await app.fetch(
      new Request(`https://nexbot.local/api/v1/bots/${bot.id}/status`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          "X-CSRF-Token": csrf,
        },
        body: JSON.stringify({ status: "active" }),
      }),
      cfgEnv,
    );
    expect(rDirectActive.status).toBe(400);

    // 5. Login rate limit kicks in on 11th attempt within 1 minute -> 429
    let lastStatus = 0;
    for (let i = 0; i < 11; i += 1) {
      const resp = await app.fetch(
        new Request("https://nexbot.local/api/v1/auth/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "203.0.113.10",
          },
          body: JSON.stringify({ password: "WrongPassword1234" }),
        }),
        cfgEnv,
      );
      lastStatus = resp.status;
    }
    expect(lastStatus).toBe(429);

    // 6. Expired admin sessions cleaned up by cleanupExpiredAdminSessions
    const s = await createAdminSession({ db: cfgEnv.DB, rememberMe: false });
    await cfgEnv.DB.prepare(
      `UPDATE admin_sessions SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`,
    )
      .bind(s.session.sessionId)
      .run();
    const cleaned = await cleanupExpiredAdminSessions({ db: cfgEnv.DB });
    expect(cleaned).toBe(1);
  });
});
