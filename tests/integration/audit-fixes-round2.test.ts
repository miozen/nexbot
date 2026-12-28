import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerBot } from "../../src/worker/db/bots";
import { upsertLogicalMessage } from "../../src/worker/db/logicalMessages";
import { upsertChatTarget } from "../../src/worker/db/routes";
import {
  createDeliveryJob,
  getDeliveryJobWithTargets,
} from "../../src/worker/db/outbox";
import { registerService } from "../../src/worker/db/services";
import {
  processDueTrackedMessageDeletions,
  trackMessagesIfConfigured,
} from "../../src/worker/db/trackedMessages";
import { classifyEmailError } from "../../src/worker/email/client";
import type { WorkerBindings } from "../../src/worker/env";
import { createGatewayTargetExecutor } from "../../src/worker/gateway/dispatcher";
import { createApp } from "../../src/worker/http/app";
import { processDeliveryOutbox } from "../../src/worker/outbox/engine";
import {
  TelegramApiClient,
  type TelegramTransport,
} from "../../src/worker/telegram/client";
import { dispatchRichTelegramMessage } from "../../src/worker/telegram/media";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;
const CRED_KEY = "synthetic-nexbot-credentials-key-32-chars-minimum";
const WEBHOOK_SECRET = "synthetic-webhook-secret-audit-round2-01";

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe("Audit Fixes Round 2", () => {
  it("preserves explicit parseMode: null in sendMediaGroup without coercing to HTML", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const cfgEnv: TestEnv = {
      ...testEnv,
      APP_ENV: "test",
      EXPECTED_SCHEMA_VERSION: "11",
      NEXBOT_CREDENTIALS_KEY: CRED_KEY,
    };

    const bot = await registerBot({
      db: cfgEnv.DB,
      env: cfgEnv,
      botKey: "main",
      displayName: "Main Bot",
      role: "primary",
      botToken: "111222333:AAFakeMainBotTokenForAuditFixesRound2",
      webhookSecret: WEBHOOK_SECRET,
      requestId: "req_media_null",
    });

    let capturedMediaGroupPayload: Record<string, unknown> | null = null;
    const transport: TelegramTransport = {
      async callMethod(_botToken, method, body) {
        if (method === "sendMediaGroup" && !(body instanceof FormData)) {
          capturedMediaGroupPayload = body;
          return {
            httpStatus: 200,
            json: {
              ok: true,
              result: [{ message_id: 701 }, { message_id: 702 }],
            },
          };
        }
        return { httpStatus: 200, json: { ok: true, result: true } };
      },
    };

    const client = new TelegramApiClient({
      botToken: "111222333:AAFakeMainBotTokenForAuditFixesRound2",
      transport,
    });

    const res = await dispatchRichTelegramMessage({
      db: cfgEnv.DB,
      client,
      botId: bot.id,
      serviceKey: "weather",
      chatId: "-100999",
      text: "风力 <3级（微风）",
      parseMode: null,
      photoFileIds: ["fid_1", "fid_2"],
    });

    expect(res.ok).toBe(true);
    expect(capturedMediaGroupPayload).not.toBeNull();
    const mediaArr = (
      capturedMediaGroupPayload as unknown as {
        media: Array<Record<string, unknown>>;
      }
    ).media;
    expect(mediaArr[0]?.caption).toBe("风力 <3级（微风）");
    expect("parse_mode" in (mediaArr[0] ?? {})).toBe(false);
  });

  it("folds private contact album items into 1 logical rate-limit unit and preserves visitor prefix on document/voice in no-topic mode", async () => {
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
      botToken: "111222333:AAFakeMainBotTokenForAuditFixesRound2",
      webhookSecret: WEBHOOK_SECRET,
      requestId: "req_contact_fix",
    });

    await cfgEnv.DB
      .prepare(
        `UPDATE installation
         SET admin_tg_user_id = '999001', admin_private_chat_id = '999001'
         WHERE id = 1`,
      )
      .run();

    // Set strict minute limit = 2 so an album of 4 photos would fail without folding
    await cfgEnv.DB
      .prepare(
        `UPDATE system_settings
         SET contact_enabled = 1, contact_rate_limit_per_min = 2, contact_rate_limit_per_hour = 30
         WHERE id = 1`,
      )
      .run();

    let nextMsgId = 800;
    const sentDocs: Array<Record<string, unknown>> = [];
    const sentPhotos: Array<Record<string, unknown>> = [];
    const sentTexts: Array<Record<string, unknown>> = [];

    const transport: TelegramTransport = {
      async callMethod(_botToken, method, rawBody) {
        const body = rawBody instanceof FormData ? {} : rawBody;
        if (method === "createForumTopic") {
          return {
            httpStatus: 400,
            json: {
              ok: false,
              error_code: 400,
              description: "Bad Request: chat is not a forum",
            },
          };
        }
        if (method === "sendDocument") {
          sentDocs.push(body);
          return {
            httpStatus: 200,
            json: { ok: true, result: { message_id: ++nextMsgId } },
          };
        }
        if (method === "sendPhoto") {
          sentPhotos.push(body);
          return {
            httpStatus: 200,
            json: { ok: true, result: { message_id: ++nextMsgId } },
          };
        }
        if (method === "sendMessage") {
          sentTexts.push(body);
          return {
            httpStatus: 200,
            json: { ok: true, result: { message_id: ++nextMsgId } },
          };
        }
        return { httpStatus: 200, json: { ok: true, result: true } };
      },
    };

    const app = createApp({ transport });
    const postUpdate = (update: Record<string, unknown>) =>
      app.fetch(
        new Request("https://nexbot.local/telegram/webhook/main", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
          },
          body: JSON.stringify(update),
        }),
        cfgEnv,
      );

    // 1. Visitor sends a 4-photo album (all share media_group_id = "mg_album_1")
    for (let i = 1; i <= 4; i++) {
      const res = await postUpdate({
        update_id: 9000 + i,
        message: {
          message_id: 100 + i,
          date: 1735300000 + i,
          chat: { id: 555001, type: "private" },
          from: { id: 555001, is_bot: false, first_name: "Alice" },
          media_group_id: "mg_album_1",
          photo: [
            {
              file_id: `photo_fid_${i}`,
              file_unique_id: `u_${i}`,
              width: 100,
              height: 100,
            },
          ],
          caption: i === 1 ? "相册说明" : undefined,
        },
      });
      expect(res.status).toBe(200);
    }

    // All 4 photos should be relayed without hitting the 2/min limit
    expect(sentPhotos.length).toBe(4);
    expect(
      sentTexts.some((m) => String(m.text ?? "").includes("发送过于频繁")),
    ).toBe(false);

    // 2. Visitor sends a document (consumes 2nd of 2/min quota) -> should carry visitor prefix in no-topic mode
    const docRes = await postUpdate({
      update_id: 9010,
      message: {
        message_id: 110,
        date: 1735300010,
        chat: { id: 555001, type: "private" },
        from: { id: 555001, is_bot: false, first_name: "Alice" },
        document: {
          file_id: "doc_fid_1",
          file_unique_id: "du_1",
          file_name: "invoice.pdf",
        },
        caption: "附件 <1>",
      },
    });
    expect(docRes.status).toBe(200);
    expect(sentDocs.length).toBe(1);
    expect(String(sentDocs[0]?.caption ?? "")).toContain("Alice");
    expect(String(sentDocs[0]?.caption ?? "")).toContain("附件 &lt;1&gt;");
    expect(sentDocs[0]?.parse_mode).toBe("HTML");
  });

  it("removes gateway-pinned messages from tracked_messages so they are not repeatedly scanned", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const cfgEnv: TestEnv = {
      ...testEnv,
      APP_ENV: "test",
      EXPECTED_SCHEMA_VERSION: "11",
      NEXBOT_CREDENTIALS_KEY: CRED_KEY,
    };

    const bot = await registerBot({
      db: cfgEnv.DB,
      env: cfgEnv,
      botKey: "main",
      displayName: "Main Bot",
      role: "primary",
      botToken: "111222333:AAFakeMainBotTokenForAuditFixesRound2",
      webhookSecret: WEBHOOK_SECRET,
      requestId: "req_track_pin",
    });

    await upsertChatTarget({
      db: cfgEnv.DB,
      botId: bot.id,
      chatId: "-100888",
      topicId: null,
      chatType: "supergroup",
      title: "Test Group",
    });
    await cfgEnv.DB
      .prepare(
        `UPDATE chat_targets SET auto_delete_hours = 6 WHERE bot_id = ? AND chat_id = '-100888'`,
      )
      .bind(bot.id)
      .run();

    const sentAt = new Date("2026-12-28T00:00:00.000Z");
    await trackMessagesIfConfigured({
      db: cfgEnv.DB,
      botId: bot.id,
      chatId: "-100888",
      messageIds: [501, 502],
      sentAt,
    });

    await upsertLogicalMessage({
      db: cfgEnv.DB,
      serviceKey: "nexsub",
      logicalMessageKey: "pinned_notice",
      botId: bot.id,
      chatId: "-100888",
      topicId: null,
      primaryMessageId: "501",
      chunkMessageIds: ["501"],
      mediaMessageId: null,
      renderMode: "text",
      isPinned: true,
      runtimeEpoch: 1,
    });

    const deletedIds: number[] = [];
    const transport: TelegramTransport = {
      async callMethod(_botToken, method, body) {
        if (method === "deleteMessages" && !(body instanceof FormData)) {
          const ids = (body.message_ids as number[]) ?? [];
          deletedIds.push(...ids);
        }
        return { httpStatus: 200, json: { ok: true, result: true } };
      },
    };

    const summary = await processDueTrackedMessageDeletions({
      db: cfgEnv.DB,
      env: cfgEnv,
      transport,
      now: new Date("2026-12-28T07:00:00.000Z"),
    });

    // 501 is pinned -> skipped from Telegram deletion, but removed from tracked_messages; 502 deleted normally
    expect(deletedIds).toEqual([502]);
    expect(summary.deletedCount).toBe(1);

    const remaining = await cfgEnv.DB
      .prepare(`SELECT COUNT(*) AS cnt FROM tracked_messages`)
      .first<{ cnt: number }>();
    expect(remaining?.cnt).toBe(0);
  });

  it("classifies ambiguous email errors as unknown and avoids blind Outbox retry", async () => {
    expect(classifyEmailError(new Error("Recipient address not verified")).outcome).toBe("permanent");
    expect(classifyEmailError(new Error("429 Too Many Requests: rate limit exceeded")).outcome).toBe("retryable");
    expect(classifyEmailError(new Error("Request timed out while waiting for SMTP response")).outcome).toBe("unknown");

    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const cfgEnv: TestEnv = {
      ...testEnv,
      APP_ENV: "test",
      EXPECTED_SCHEMA_VERSION: "11",
      NEXBOT_CREDENTIALS_KEY: CRED_KEY,
    };

    await cfgEnv.DB
      .prepare(
        `UPDATE system_settings
         SET email_enabled = 1, email_from = 'bot@example.test', email_to = 'owner@example.test'
         WHERE id = 1`,
      )
      .run();

    await registerService({
      db: cfgEnv.DB,
      env: cfgEnv,
      serviceKey: "alerts",
      displayName: "Alerts",
      kind: "http",
      endpointUrl: "https://alerts.example.test/hook",
      allowedActions: ["send"],
      allowedRouteKeys: ["*"],
      requestId: "req_email_unknown",
    });

    const created = await createDeliveryJob({
      db: cfgEnv.DB,
      botId: null,
      idempotencyKey: "idem_email_unknown_1",
      serviceKey: "alerts",
      jobKind: "send",
      payload: {
        mode: "send",
        runtimeEpoch: 1,
        targets: {},
        emailTargets: {
          email: {
            to: "owner@example.test",
            subject: "Alert",
            text: "Test body",
          },
        },
      },
      targets: [
        {
          targetKey: "email",
          targetType: "email",
        },
      ],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const executor = createGatewayTargetExecutor({
      db: cfgEnv.DB,
      env: cfgEnv,
      emailTransport: async () => ({
        ok: false,
        outcome: "unknown",
        description: "SMTP gateway timed out",
      }),
    });

    const summary = await processDeliveryOutbox({
      db: cfgEnv.DB,
      env: cfgEnv,
      executor,
    });

    expect(summary.unknown).toBe(1);
    const loaded = await getDeliveryJobWithTargets(cfgEnv.DB, created.jobId);
    expect(loaded?.job.status).toBe("unknown");
    expect(loaded?.targets[0]?.status).toBe("unknown");
  });

  it("logs afterPersist hook failures without breaking committed sent status", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const cfgEnv: TestEnv = {
      ...testEnv,
      APP_ENV: "test",
      EXPECTED_SCHEMA_VERSION: "11",
      NEXBOT_CREDENTIALS_KEY: CRED_KEY,
    };

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const created = await createDeliveryJob({
      db: cfgEnv.DB,
      botId: null,
      idempotencyKey: "idem_after_persist_log",
      serviceKey: "alerts",
      jobKind: "send",
      payload: {},
      targets: [
        {
          targetKey: "primary",
          targetType: "email",
        },
      ],
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const summary = await processDeliveryOutbox({
      db: cfgEnv.DB,
      env: cfgEnv,
      executor: async () => ({
        status: "sent",
        externalRef: { ok: true },
        afterPersist: async () => {
          throw new Error("mirror sync failed");
        },
      }),
    });

    expect(summary.sent).toBe(1);
    const loaded = await getDeliveryJobWithTargets(cfgEnv.DB, created.jobId);
    expect(loaded?.job.status).toBe("sent");
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining(`[outbox] afterPersist hook failed for job ${created.jobId}:`),
      expect.stringContaining("mirror sync failed"),
    );
  });
});
