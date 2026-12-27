import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { registerBot, setBotStatus } from "../../src/worker/db/bots";
import type { WorkerBindings } from "../../src/worker/env";
import { createApp } from "../../src/worker/http/app";
import { runScheduledMaintenanceCycle } from "../../src/worker/outbox/scheduler";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;
const CRED_KEY = "synthetic-nexbot-credentials-key-32-chars-minimum";
const WEBHOOK_SECRET = "synthetic-webhook-secret-header-token-xyz";

afterEach(async () => {
  await reset();
});

async function setupEnvWithBot() {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  const cfgEnv: TestEnv = {
    ...testEnv,
    APP_ENV: "test",
    EXPECTED_SCHEMA_VERSION: "10",
    NEXBOT_CREDENTIALS_KEY: CRED_KEY,
  };
  const bot = await registerBot({
    db: cfgEnv.DB,
    env: cfgEnv,
    botKey: "main",
    displayName: "NexBot Main",
    role: "primary",
    botToken: "111222333:AAFakeMainBotTokenForWebhookTests0001",
    webhookSecret: WEBHOOK_SECRET,
    activate: true,
    requestId: "init",
  });
  return { cfgEnv, bot };
}

describe("NB-02 Integration: Webhook Auth, Inbound Persistence, Deduplication & Cron Recovery", () => {
  it("enforces mandatory Webhook Secret, rejects unknown/disabled bots, deduplicates by (bot_id, update_id), and recovers interrupted events via Cron", async () => {
    const { cfgEnv, bot } = await setupEnvWithBot();
    const app = createApp({ inboundProcessor: null });

    // 1. Missing secret -> 401
    const rMissing = await app.fetch(
      new Request("https://nexbot.local/telegram/webhook/main", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ update_id: 1001 }),
      }),
      cfgEnv,
    );
    expect(rMissing.status).toBe(401);

    // 2. Wrong secret -> 401
    const rWrong = await app.fetch(
      new Request("https://nexbot.local/telegram/webhook/main", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "wrong-secret",
        },
        body: JSON.stringify({ update_id: 1001 }),
      }),
      cfgEnv,
    );
    expect(rWrong.status).toBe(401);

    // 3. Unknown botKey -> 404
    const rUnknown = await app.fetch(
      new Request("https://nexbot.local/telegram/webhook/ghost", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({ update_id: 1001 }),
      }),
      cfgEnv,
    );
    expect(rUnknown.status).toBe(404);

    // 4. Valid update with topicId -> persisted BEFORE 200 response
    const validUpdate = {
      update_id: 2001,
      message: {
        message_id: 55,
        date: 1735000000,
        message_thread_id: 909,
        chat: { id: 12345, type: "private" },
        from: { id: 12345, is_bot: false, first_name: "Mio", username: "miozen" },
        text: "/start hello",
      },
    };
    const rOk = await app.fetch(
      new Request("https://nexbot.local/telegram/webhook/main", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify(validUpdate),
      }),
      cfgEnv,
    );
    expect(rOk.status).toBe(200);
    const body1 = (await rOk.json()) as { data: { duplicate: boolean; eventId: string } };
    expect(body1.data.duplicate).toBe(false);

    // 5. Duplicate update_id -> idempotently acknowledged, no second DB row
    const rDup = await app.fetch(
      new Request("https://nexbot.local/telegram/webhook/main", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify(validUpdate),
      }),
      cfgEnv,
    );
    expect(rDup.status).toBe(200);
    const body2 = (await rDup.json()) as { data: { duplicate: boolean; eventId: string } };
    expect(body2.data.duplicate).toBe(true);
    expect(body2.data.eventId).toBe(body1.data.eventId);

    const countRow = await cfgEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM inbound_events WHERE bot_id = ? AND update_id = 2001`,
    )
      .bind(bot.id)
      .first<{ cnt: number }>();
    expect(countRow?.cnt).toBe(1);

    // 6. Cron recovers pending inbound event when waitUntil didn't process it, and purges sensitive text
    const handledIds: string[] = [];
    const cronRes = await runScheduledMaintenanceCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      inboundProcessor: async (evt, eventId) => {
        expect(evt.eventType).toBe("command");
        expect(evt.chat?.topicId).toBe("909");
        expect(evt.message?.command).toBe("start");
        handledIds.push(eventId);
        return { status: "done", purgeSensitiveText: true };
      },
    });
    expect(cronRes.inboundRecovered).toBe(1);
    expect(handledIds).toEqual([body1.data.eventId]);

    const afterRow = await cfgEnv.DB.prepare(
      `SELECT status, payload_json, content_purged_at FROM inbound_events WHERE id = ?`,
    )
      .bind(body1.data.eventId)
      .first<{ status: string; payload_json: string; content_purged_at: string | null }>();
    expect(afterRow?.status).toBe("done");
    expect(afterRow?.content_purged_at).not.toBeNull();
    expect(afterRow?.payload_json).not.toContain("/start hello");

    // 7. Disabled bot rejects webhook -> 503
    await setBotStatus({
      db: cfgEnv.DB,
      botId: bot.id,
      status: "disabled",
      requestId: "dis",
    });
    const rDisabled = await app.fetch(
      new Request("https://nexbot.local/telegram/webhook/main", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({ update_id: 2002 }),
      }),
      cfgEnv,
    );
    expect(rDisabled.status).toBe(503);
  });
});
