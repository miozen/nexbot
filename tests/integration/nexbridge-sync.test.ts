import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { registerBot } from "../../src/worker/db/bots";
import { createRoute } from "../../src/worker/db/routes";
import type { WorkerBindings } from "../../src/worker/env";
import {
  createGatewayTargetExecutor,
  type ServiceFetchFn,
} from "../../src/worker/gateway/dispatcher";
import { createApp } from "../../src/worker/http/app";
import {
  NEXBRIDGE_ROUTE_PRIVATE_CHANNEL,
  NEXBRIDGE_ROUTE_PUBLIC_CHANNEL,
  NEXBRIDGE_SERVICE_KEY,
} from "../../src/worker/modules/nexbridge/handler";
import {
  resolveNexBridgeMemosConfig,
  saveNexBridgeMemosConfig,
} from "../../src/worker/modules/nexbridge/config";
import { testMemosConnection } from "../../src/worker/modules/nexbridge/memos";
import { processDeliveryOutbox } from "../../src/worker/outbox/engine";
import type { TelegramTransport } from "../../src/worker/telegram/client";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;
const CRED_KEY = "synthetic-nexbot-credentials-key-32-chars-minimum";
const WEBHOOK_SECRET = "synthetic-webhook-secret-nexbridge-01";

afterEach(async () => {
  await reset();
});

async function postWebhook(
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

describe("NB-05 Equivalence Integration: Built-in NexBridge Sync, Multi-Photo, Tag Dedupe & Partial Failure Recovery", () => {
  it("stages album, toggles tags via opaque tokens, syncs PUBLIC to Memos + channel, skips succeeded Memos on retry, and rejects unauthorized users", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const cfgEnv: TestEnv = {
      ...testEnv,
      APP_ENV: "test",
      EXPECTED_SCHEMA_VERSION: "10",
      NEXBOT_CREDENTIALS_KEY: CRED_KEY,
      MEMOS_BASE_URL: "https://memos.example.test",
      MEMOS_TOKEN: "synthetic-memos-token-nb05",
    };

    await registerBot({
      db: cfgEnv.DB,
      env: cfgEnv,
      botKey: "main",
      displayName: "Main Bot",
      role: "primary",
      botToken: "111222333:AAFakeMainBotTokenForNexBridgeTests01",
      webhookSecret: WEBHOOK_SECRET,
      activate: true,
      requestId: "nb_bot",
    });

    await cfgEnv.DB.prepare(
      `UPDATE installation SET admin_tg_user_id = '777001', admin_private_chat_id = '777001' WHERE id = 1`,
    ).run();

    // Configure NexBridge inbox topic + PUBLIC/PRIVATE channel logical routes
    await createRoute({
      db: cfgEnv.DB,
      routeKey: "nexbridge.inbox",
      serviceKey: NEXBRIDGE_SERVICE_KEY,
      direction: "inbound",
      targetChatId: "777001",
      targetTopicId: "888",
      accessPolicy: "admin_only",
      requestId: "r_nb_in",
    });
    await createRoute({
      db: cfgEnv.DB,
      routeKey: NEXBRIDGE_ROUTE_PUBLIC_CHANNEL,
      serviceKey: NEXBRIDGE_SERVICE_KEY,
      direction: "outbound",
      targetChatId: "-1009001",
      accessPolicy: "admin_only",
      requestId: "r_nb_pub",
    });
    await createRoute({
      db: cfgEnv.DB,
      routeKey: NEXBRIDGE_ROUTE_PRIVATE_CHANNEL,
      serviceKey: NEXBRIDGE_SERVICE_KEY,
      direction: "outbound",
      targetChatId: "-1009002",
      accessPolicy: "admin_only",
      requestId: "r_nb_prv",
    });

    let failChannelOnce = true;
    let msgSeq = 300;
    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];

    const transport: TelegramTransport = {
      async callMethod(_token, method, body) {
        const payload = body as Record<string, unknown>;
        tgCalls.push({ method, body: payload });
        if (method === "getFile") {
          return {
            httpStatus: 200,
            json: { ok: true, result: { file_id: String(payload.file_id), file_path: "photos/p.jpg", file_size: 8 } },
          };
        }
        if (method === "sendMediaGroup" && failChannelOnce) {
          failChannelOnce = false;
          return {
            httpStatus: 429,
            json: { ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 5 } },
          };
        }
        msgSeq += 1;
        if (method === "sendMediaGroup") {
          return {
            httpStatus: 200,
            json: { ok: true, result: [{ message_id: msgSeq }, { message_id: msgSeq + 1 }] },
          };
        }
        return { httpStatus: 200, json: { ok: true, result: { message_id: msgSeq } } };
      },
      async downloadFile() {
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array([1, 2, 3, 4]));
            c.close();
          },
        });
        return { httpStatus: 200, contentType: "image/jpeg", body: stream, contentLength: 4 };
      },
    };

    const memosCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const serviceFetch: ServiceFetchFn = async (input, init) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      memosCalls.push({ url, body });
      if (url.endsWith("/api/v1/attachments")) {
        return new Response(JSON.stringify({ name: `attachments/${memosCalls.length}` }), { status: 200 });
      }
      return new Response(JSON.stringify({ name: "memos/note_001" }), { status: 200 });
    };

    const app = createApp({ transport, serviceFetch });

    // 1. Unauthorized user attempting to send into admin inbox topic -> strictly rejected
    await postWebhook(app, cfgEnv, {
      update_id: 500,
      message: {
        message_id: 1,
        date: 1735000000,
        message_thread_id: 888,
        chat: { id: 777001, type: "private" },
        from: { id: 999999, is_bot: false, first_name: "Intruder" },
        text: "unauthorized sync",
      },
    });
    expect(tgCalls.length).toBe(0);

    // 2. Admin sends 2-photo media_group with existing #技术 tag
    await postWebhook(app, cfgEnv, {
      update_id: 501,
      message: {
        message_id: 10,
        date: 1735000001,
        message_thread_id: 888,
        media_group_id: "mg_01",
        chat: { id: 777001, type: "private" },
        from: { id: 777001, is_bot: false, first_name: "Owner" },
        caption: "今日架构记录 #技术",
        photo: [{ file_id: "photo_fid_1", file_unique_id: "u1", width: 100, height: 100 }],
      },
    });
    await postWebhook(app, cfgEnv, {
      update_id: 502,
      message: {
        message_id: 11,
        date: 1735000002,
        message_thread_id: 888,
        media_group_id: "mg_01",
        chat: { id: 777001, type: "private" },
        from: { id: 777001, is_bot: false, first_name: "Owner" },
        photo: [{ file_id: "photo_fid_2", file_unique_id: "u2", width: 100, height: 100 }],
      },
    });

    // Find issued opaque tokens for tag index 1 (#灵感), tag index 4 (#技术), and PUBLIC publish
    const tokens = await cfgEnv.DB.prepare(
      `SELECT token, action, payload_json, bound_message_id FROM callback_tokens WHERE service_key = ?`,
    )
      .bind(NEXBRIDGE_SERVICE_KEY)
      .all<{ token: string; action: string; payload_json: string; bound_message_id: string }>();

    const tag1Token = tokens.results.find(
      (t) => t.action === "nb_tag" && JSON.parse(t.payload_json).tagIndex === 1,
    );
    const tag4Token = tokens.results.find(
      (t) => t.action === "nb_tag" && JSON.parse(t.payload_json).tagIndex === 4,
    );
    const pubToken = tokens.results.find(
      (t) => t.action === "nb_publish" && JSON.parse(t.payload_json).visibility === "PUBLIC",
    );
    expect(tag1Token).toBeDefined();
    expect(tag4Token).toBeDefined();
    expect(pubToken).toBeDefined();

    // 3. Admin clicks #灵感 and #技术 tags
    await postWebhook(app, cfgEnv, {
      update_id: 503,
      callback_query: {
        id: "cbq_t1",
        from: { id: 777001, is_bot: false, first_name: "Owner" },
        data: tag1Token!.token,
        message: {
          message_id: Number(tag1Token!.bound_message_id),
          message_thread_id: 888,
          date: 1735000003,
          chat: { id: 777001, type: "private" },
        },
      },
    });
    await postWebhook(app, cfgEnv, {
      update_id: 504,
      callback_query: {
        id: "cbq_t4",
        from: { id: 777001, is_bot: false, first_name: "Owner" },
        data: tag4Token!.token,
        message: {
          message_id: Number(tag4Token!.bound_message_id),
          message_thread_id: 888,
          date: 1735000004,
          chat: { id: 777001, type: "private" },
        },
      },
    });

    // 4. Admin clicks PUBLIC publish -> Memos succeeds (2 attachments + 1 memo with deduplicated #技术 + #灵感),
    //    TG channel hits 429 -> job enters `retry`!
    await postWebhook(app, cfgEnv, {
      update_id: 505,
      callback_query: {
        id: "cbq_pub",
        from: { id: 777001, is_bot: false, first_name: "Owner" },
        data: pubToken!.token,
        message: {
          message_id: Number(pubToken!.bound_message_id),
          message_thread_id: 888,
          date: 1735000005,
          chat: { id: 777001, type: "private" },
        },
      },
    });

    const memoCreatesBefore = memosCalls.filter((c) => c.url.endsWith("/api/v1/memos"));
    expect(memoCreatesBefore.length).toBe(1);
    expect(memoCreatesBefore[0]?.body.visibility).toBe("PUBLIC");
    // #技术 was already in caption, so ONLY #灵感 is appended!
    expect(memoCreatesBefore[0]?.body.content).toBe("今日架构记录 #技术\n\n#灵感");
    expect((memoCreatesBefore[0]?.body.attachments as unknown[]).length).toBe(2);

    // 5. Outbox retry after backoff -> MUST skip already-sent Memos target and deliver TG channel album!
    const retryRes = await processDeliveryOutbox({
      db: cfgEnv.DB,
      env: cfgEnv,
      executor: createGatewayTargetExecutor({ db: cfgEnv.DB, env: cfgEnv, serviceFetch }),
      transport,
      now: new Date(Date.now() + 120 * 1000),
    });
    expect(retryRes.sent).toBe(1);

    // Memos createMemo count MUST remain 1 (zero duplicate note!)
    const memoCreatesAfter = memosCalls.filter((c) => c.url.endsWith("/api/v1/memos"));
    expect(memoCreatesAfter.length).toBe(1);
  });

  it("prevents duplicate keyboards on concurrent multi-photo media_group, reuses tag tokens without new D1 inserts, and encrypts admin-managed Memos config", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const cfgEnv: TestEnv = {
      ...testEnv,
      APP_ENV: "test",
      EXPECTED_SCHEMA_VERSION: "10",
      NEXBOT_CREDENTIALS_KEY: CRED_KEY,
      MEDIA_GROUP_SETTLE_MS: "25",
    };

    await registerBot({
      db: cfgEnv.DB,
      env: cfgEnv,
      botKey: "main",
      displayName: "Main Bot",
      role: "primary",
      botToken: "111222333:AAFakeMainBotTokenForNexBridgeTests02",
      webhookSecret: WEBHOOK_SECRET,
      activate: true,
      requestId: "nb_bot_2",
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
      requestId: "r_nb_in_2",
    });

    let msgSeq = 600;
    let sendMsgCount = 0;
    const transport: TelegramTransport = {
      async callMethod(_token, method) {
        if (method === "sendMessage") sendMsgCount += 1;
        msgSeq += 1;
        return { httpStatus: 200, json: { ok: true, result: { message_id: msgSeq } } };
      },
    };

    const app = createApp({ transport });

    // 1. Fire 3 photos in the same media_group concurrently -> MUST send strictly ONE control message
    await Promise.all([
      postWebhook(app, cfgEnv, {
        update_id: 601,
        message: {
          message_id: 21,
          date: 1735000010,
          message_thread_id: 888,
          media_group_id: "mg_concurrent",
          chat: { id: 777001, type: "private" },
          from: { id: 777001, is_bot: false, first_name: "Owner" },
          caption: "三图并发测试",
          photo: [{ file_id: "f1", file_unique_id: "u1", width: 100, height: 100 }],
        },
      }),
      postWebhook(app, cfgEnv, {
        update_id: 602,
        message: {
          message_id: 22,
          date: 1735000010,
          message_thread_id: 888,
          media_group_id: "mg_concurrent",
          chat: { id: 777001, type: "private" },
          from: { id: 777001, is_bot: false, first_name: "Owner" },
          photo: [{ file_id: "f2", file_unique_id: "u2", width: 100, height: 100 }],
        },
      }),
      postWebhook(app, cfgEnv, {
        update_id: 603,
        message: {
          message_id: 23,
          date: 1735000010,
          message_thread_id: 888,
          media_group_id: "mg_concurrent",
          chat: { id: 777001, type: "private" },
          from: { id: 777001, is_bot: false, first_name: "Owner" },
          photo: [{ file_id: "f3", file_unique_id: "u3", width: 100, height: 100 }],
        },
      }),
    ]);

    expect(sendMsgCount).toBe(1);

    // 2. Verify exactly 14 tokens issued once, and toggling a tag issues 0 new tokens
    const beforeTokens = await cfgEnv.DB.prepare(
      `SELECT token, action, payload_json, bound_message_id FROM callback_tokens WHERE service_key = ?`,
    )
      .bind(NEXBRIDGE_SERVICE_KEY)
      .all<{ token: string; action: string; payload_json: string; bound_message_id: string }>();
    expect(beforeTokens.results.length).toBe(14);

    const tag0 = beforeTokens.results.find(
      (t) => t.action === "nb_tag" && JSON.parse(t.payload_json).tagIndex === 0,
    );
    expect(tag0).toBeDefined();

    await postWebhook(app, cfgEnv, {
      update_id: 604,
      callback_query: {
        id: "cbq_fast_tag",
        from: { id: 777001, is_bot: false, first_name: "Owner" },
        data: tag0!.token,
        message: {
          message_id: Number(tag0!.bound_message_id),
          message_thread_id: 888,
          date: 1735000011,
          chat: { id: 777001, type: "private" },
        },
      },
    });

    const afterCount = await cfgEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM callback_tokens WHERE service_key = ?`,
    )
      .bind(NEXBRIDGE_SERVICE_KEY)
      .first<{ cnt: number }>();
    expect(afterCount?.cnt).toBe(14);

    // 3. Admin-managed encrypted Memos config stored in D1 (no plaintext) & connectivity check
    const rawToken = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.synthetic-memos-secret";
    const saved = await saveNexBridgeMemosConfig({
      db: cfgEnv.DB,
      env: cfgEnv,
      memosBaseUrl: "https://memos.admin.test/api/v1/",
      memosToken: `Bearer ${rawToken}`,
      requestId: "req_memos_save",
    });
    expect(saved.source).toBe("db");
    expect(saved.baseUrl).toBe("https://memos.admin.test");
    expect(saved.token).toBe(rawToken);

    const rawRow = await cfgEnv.DB.prepare(
      `SELECT memos_token_enc FROM nb_module_config WHERE id = 1`,
    ).first<{ memos_token_enc: string }>();
    expect(rawRow?.memos_token_enc.startsWith("v2:")).toBe(true);
    expect(rawRow?.memos_token_enc).not.toContain(rawToken);

    const resolved = await resolveNexBridgeMemosConfig(cfgEnv.DB, cfgEnv);
    expect(resolved.token).toBe(rawToken);

    const conn = await testMemosConnection({
      baseUrl: resolved.baseUrl!,
      token: resolved.token!,
      serviceFetch: async (url, init) => {
        expect(String(url)).toBe("https://memos.admin.test/api/v1/memos?pageSize=1");
        expect((init?.headers as Record<string, string>)?.Authorization).toBe(`Bearer ${rawToken}`);
        return new Response(JSON.stringify({ memos: [] }), { status: 200 });
      },
    });
    expect(conn.ok).toBe(true);
  });
});
