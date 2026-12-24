import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { registerBot } from "../../src/worker/db/bots";
import {
  getPrivateContactByVisitor,
  setPrivateContactBlocked,
} from "../../src/worker/db/contacts";
import type { WorkerBindings } from "../../src/worker/env";
import { createApp } from "../../src/worker/http/app";
import type { TelegramTransport } from "../../src/worker/telegram/client";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;
const CRED_KEY = "synthetic-nexbot-credentials-key-32-chars-minimum";
const WEBHOOK_SECRET = "synthetic-webhook-secret-contact-tests-01";

afterEach(async () => {
  await reset();
});

async function postUpdate(
  app: ReturnType<typeof createApp>,
  cfgEnv: TestEnv,
  update: Record<string, unknown>,
) {
  return app.fetch(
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
}

describe("NB-03 Integration: Private Contact Two-Way Relay, Media, Rate Limit, Blacklist & Privacy", () => {
  it("relays visitor <-> admin topic across text/photo/voice, purges sensitive inbound text, enforces rate limit, blacklist & global switch", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const cfgEnv: TestEnv = {
      ...testEnv,
      APP_ENV: "test",
      EXPECTED_SCHEMA_VERSION: "4",
      NEXBOT_CREDENTIALS_KEY: CRED_KEY,
    };

    const bot = await registerBot({
      db: cfgEnv.DB,
      env: cfgEnv,
      botKey: "main",
      displayName: "Main Bot",
      role: "primary",
      botToken: "111222333:AAFakeMainBotTokenForContactTests01",
      webhookSecret: WEBHOOK_SECRET,
      activate: true,
      requestId: "init_bot",
    });

    // Bind admin directly in installation and set tight rate limit (2/min) for test
    await cfgEnv.DB.batch([
      cfgEnv.DB.prepare(
        `UPDATE installation
         SET admin_tg_user_id = '777001',
             admin_tg_username = 'secret_admin_handle',
             admin_private_chat_id = '777001'
         WHERE id = 1`,
      ),
      cfgEnv.DB.prepare(
        `UPDATE system_settings SET contact_rate_limit_per_min = 2 WHERE id = 1`,
      ),
    ]);

    const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
    let simulateVisitorBlocked = false;
    const transport: TelegramTransport = {
      async callMethod(_token, method, body) {
        const payload = body as Record<string, unknown>;
        calls.push({ method, body: payload });
        if (method === "createForumTopic") {
          return {
            httpStatus: 200,
            json: { ok: true, result: { message_thread_id: 555, name: String(payload.name) } },
          };
        }
        if (simulateVisitorBlocked && String(payload.chat_id) === "888001") {
          return {
            httpStatus: 403,
            json: { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" },
          };
        }
        return { httpStatus: 200, json: { ok: true, result: { message_id: 700 + calls.length } } };
      },
    };

    const app = createApp({ transport });

    // 1. Visitor's first text message -> welcome (no admin username leak) + createForumTopic + visitor card + relay
    await postUpdate(app, cfgEnv, {
      update_id: 101,
      message: {
        message_id: 1,
        date: 1735000000,
        chat: { id: 888001, type: "private" },
        from: { id: 888001, is_bot: false, first_name: "Bob", username: "bob_v" },
        text: "你好管理员，我有问题咨询",
      },
    });

    const welcomeCall = calls.find(
      (c) => c.method === "sendMessage" && String(c.body.chat_id) === "888001",
    );
    expect(welcomeCall).toBeDefined();
    expect(String(welcomeCall?.body.text)).toContain("联系管理员");
    expect(String(welcomeCall?.body.text)).not.toContain("secret_admin_handle");
    expect(String(welcomeCall?.body.text)).not.toContain("777001");

    expect(calls.some((c) => c.method === "createForumTopic")).toBe(true);
    const relayedToAdmin = calls.find(
      (c) =>
        c.method === "sendMessage" &&
        String(c.body.chat_id) === "777001" &&
        Number(c.body.message_thread_id) === 555 &&
        String(c.body.text) === "你好管理员，我有问题咨询",
    );
    expect(relayedToAdmin).toBeDefined();

    // Verify private contact mapping saved & sensitive text purged from inbound_events
    const contact = await getPrivateContactByVisitor(cfgEnv.DB, bot.id, "888001");
    expect(contact?.adminTopicId).toBe("555");

    const evtRow = await cfgEnv.DB.prepare(
      `SELECT payload_json, content_purged_at FROM inbound_events WHERE update_id = 101`,
    ).first<{ payload_json: string; content_purged_at: string | null }>();
    expect(evtRow?.content_purged_at).not.toBeNull();
    expect(evtRow?.payload_json).not.toContain("你好管理员");

    // 2. Visitor sends a voice message (2nd message in minute -> allowed, zero-copy file_id relay)
    calls.length = 0;
    await postUpdate(app, cfgEnv, {
      update_id: 102,
      message: {
        message_id: 2,
        date: 1735000001,
        chat: { id: 888001, type: "private" },
        from: { id: 888001, is_bot: false, first_name: "Bob" },
        voice: { file_id: "voice_fid_001", file_unique_id: "vu_1", duration: 3 },
      },
    });
    expect(
      calls.some(
        (c) =>
          c.method === "sendVoice" &&
          String(c.body.chat_id) === "777001" &&
          Number(c.body.message_thread_id) === 555 &&
          c.body.voice === "voice_fid_001",
      ),
    ).toBe(true);

    // 3. 3rd message within same minute -> rate limited!
    calls.length = 0;
    await postUpdate(app, cfgEnv, {
      update_id: 103,
      message: {
        message_id: 3,
        date: 1735000002,
        chat: { id: 888001, type: "private" },
        from: { id: 888001, is_bot: false, first_name: "Bob" },
        text: "第三条刷屏消息",
      },
    });
    expect(
      calls.some(
        (c) =>
          c.method === "sendMessage" &&
          String(c.body.chat_id) === "888001" &&
          String(c.body.text).includes("过于频繁"),
      ),
    ).toBe(true);
    expect(calls.some((c) => String(c.body.chat_id) === "777001")).toBe(false);

    // 4. Admin replies in topic 555 -> relayed to visitor 888001 (Level 4)
    calls.length = 0;
    await postUpdate(app, cfgEnv, {
      update_id: 104,
      message: {
        message_id: 10,
        date: 1735000005,
        message_thread_id: 555,
        chat: { id: 777001, type: "private" },
        from: { id: 777001, is_bot: false, first_name: "Owner" },
        text: "收到，马上为你处理",
      },
    });
    expect(
      calls.some(
        (c) =>
          c.method === "sendMessage" &&
          String(c.body.chat_id) === "888001" &&
          String(c.body.text) === "收到，马上为你处理",
      ),
    ).toBe(true);

    // 5. Visitor blocks bot (403) -> admin topic receives clear delivery failure notice
    calls.length = 0;
    simulateVisitorBlocked = true;
    await postUpdate(app, cfgEnv, {
      update_id: 105,
      message: {
        message_id: 11,
        date: 1735000006,
        message_thread_id: 555,
        chat: { id: 777001, type: "private" },
        from: { id: 777001, is_bot: false, first_name: "Owner" },
        text: "再发一条",
      },
    });
    simulateVisitorBlocked = false;
    expect(
      calls.some(
        (c) =>
          c.method === "sendMessage" &&
          String(c.body.chat_id) === "777001" &&
          String(c.body.text).includes("已屏蔽机器人"),
      ),
    ).toBe(true);

    // 6. Blacklisted visitor -> silently ignored
    await setPrivateContactBlocked({
      db: cfgEnv.DB,
      botId: bot.id,
      visitorTgUserId: "888001",
      blocked: true,
      reason: "spam",
      requestId: "req_blk",
    });
    calls.length = 0;
    await postUpdate(app, cfgEnv, {
      update_id: 106,
      message: {
        message_id: 12,
        date: 1735000099,
        chat: { id: 888001, type: "private" },
        from: { id: 888001, is_bot: false, first_name: "Bob" },
        text: "被拉黑后的消息",
      },
    });
    expect(calls.length).toBe(0);

    // 7. Global contact_enabled = 0 -> new visitor gets concise refusal
    await cfgEnv.DB.prepare(
      `UPDATE system_settings SET contact_enabled = 0 WHERE id = 1`,
    ).run();
    calls.length = 0;
    await postUpdate(app, cfgEnv, {
      update_id: 107,
      message: {
        message_id: 13,
        date: 1735000100,
        chat: { id: 888002, type: "private" },
        from: { id: 888002, is_bot: false, first_name: "Charlie" },
        text: "你好",
      },
    });
    expect(
      calls.some(
        (c) =>
          c.method === "sendMessage" &&
          String(c.body.chat_id) === "888002" &&
          String(c.body.text).includes("已关闭私人联络"),
      ),
    ).toBe(true);
    expect(calls.some((c) => String(c.body.chat_id) === "777001")).toBe(false);
  });
});
