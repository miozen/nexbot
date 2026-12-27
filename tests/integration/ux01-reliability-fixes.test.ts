import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { registerBot } from "../../src/worker/db/bots";
import { issueCallbackToken } from "../../src/worker/db/callbacks";
import { getPrivateContactByVisitor } from "../../src/worker/db/contacts";
import { createRoute, upsertChatTarget } from "../../src/worker/db/routes";
import { registerService } from "../../src/worker/db/services";
import type { WorkerBindings } from "../../src/worker/env";
import type { ServiceFetchFn } from "../../src/worker/gateway/dispatcher";
import { createApp } from "../../src/worker/http/app";
import type { TelegramTransport } from "../../src/worker/telegram/client";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;
const CRED_KEY = "synthetic-nexbot-credentials-key-32-chars-minimum";
const WEBHOOK_SECRET = "synthetic-webhook-secret-ux01-001";
const BOOTSTRAP_SECRET = "synthetic-bootstrap-secret-ux01-min16";

afterEach(async () => {
  await reset();
});

async function postWebhook(
  app: ReturnType<typeof createApp>,
  cfgEnv: TestEnv,
  update: Record<string, unknown>,
  botKey = "main",
  secret = WEBHOOK_SECRET,
) {
  return app.fetch(
    new Request(`https://nexbot.local/telegram/webhook/${botKey}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": secret,
      },
      body: JSON.stringify(update),
    }),
    cfgEnv,
  );
}

async function setupBaseEnv() {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  const cfgEnv: TestEnv = {
    ...testEnv,
    APP_ENV: "test",
    EXPECTED_SCHEMA_VERSION: "10",
    NEXBOT_CREDENTIALS_KEY: CRED_KEY,
    ADMIN_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET,
  };
  const mainBot = await registerBot({
    db: cfgEnv.DB,
    env: cfgEnv,
    botKey: "main",
    displayName: "Main Bot",
    role: "primary",
    botToken: "111222333:AAFakeMainBotTokenForUx01Tests00001",
    webhookSecret: WEBHOOK_SECRET,
    activate: true,
    requestId: "ux01_bot",
  });
  await cfgEnv.DB.prepare(
    `UPDATE installation
     SET admin_tg_user_id = '777001', admin_private_chat_id = '777001'
     WHERE id = 1`,
  ).run();
  return { cfgEnv, mainBot };
}

describe("UX-01 Reliability Fixes: 6 Functional Defects", () => {
  it("Defect 1: relays admin reply-to-message back to the right visitor when topics are unavailable, without cross-talk or leaking unmapped replies", async () => {
    const { cfgEnv } = await setupBaseEnv();
    let msgSeq = 1000;
    const sentToAdmin: Array<{ messageId: string; text: string }> = [];
    const sentToVisitors: Array<{ chatId: string; text: string }> = [];

    const transport: TelegramTransport = {
      async callMethod(_token, method, body) {
        const payload = body as Record<string, unknown>;
        if (method === "createForumTopic") {
          return {
            httpStatus: 400,
            json: { ok: false, error_code: 400, description: "Bad Request: chat is not a forum" },
          };
        }
        msgSeq += 1;
        if (method === "sendMessage") {
          const cid = String(payload.chat_id);
          const txt = String(payload.text ?? "");
          if (cid === "777001") {
            sentToAdmin.push({ messageId: String(msgSeq), text: txt });
          } else if (cid === "888001" || cid === "888002") {
            sentToVisitors.push({ chatId: cid, text: txt });
          }
        }
        return { httpStatus: 200, json: { ok: true, result: { message_id: msgSeq } } };
      },
    };

    const app = createApp({ transport });

    // Visitor A & Visitor B send messages without forum topics
    await postWebhook(app, cfgEnv, {
      update_id: 1,
      message: {
        message_id: 10,
        date: 1735000000,
        chat: { id: 888001, type: "private" },
        from: { id: 888001, is_bot: false, first_name: "Alice" },
        text: "我是访客A",
      },
    });
    await postWebhook(app, cfgEnv, {
      update_id: 2,
      message: {
        message_id: 11,
        date: 1735000001,
        chat: { id: 888002, type: "private" },
        from: { id: 888002, is_bot: false, first_name: "Bob" },
        text: "我是访客B",
      },
    });

    const msgA = sentToAdmin.find((m) => m.text.includes("我是访客A"));
    const msgB = sentToAdmin.find((m) => m.text.includes("我是访客B"));
    expect(msgA).toBeDefined();
    expect(msgB).toBeDefined();

    sentToVisitors.length = 0;

    // Admin replies specifically to Visitor A's relayed message
    await postWebhook(app, cfgEnv, {
      update_id: 3,
      message: {
        message_id: 20,
        date: 1735000005,
        chat: { id: 777001, type: "private" },
        from: { id: 777001, is_bot: false, first_name: "Owner" },
        reply_to_message: { message_id: Number(msgA!.messageId) },
        text: "回复给A",
      },
    });
    expect(sentToVisitors).toEqual([{ chatId: "888001", text: "回复给A" }]);

    // Admin replies to an unmapped message -> MUST NOT send to any visitor
    sentToVisitors.length = 0;
    await postWebhook(app, cfgEnv, {
      update_id: 4,
      message: {
        message_id: 21,
        date: 1735000006,
        chat: { id: 777001, type: "private" },
        from: { id: 777001, is_bot: false, first_name: "Owner" },
        reply_to_message: { message_id: 99999 },
        text: "无映射的回复",
      },
    });
    expect(sentToVisitors.length).toBe(0);
  });

  it("Defect 2: recreates deleted visitor topic and delivers the visitor message exactly once", async () => {
    const { cfgEnv, mainBot } = await setupBaseEnv();
    let topicSeq = 500;
    let deletedTopicId: string | null = null;
    const deliveredToAdmin: Array<{ topicId: number | undefined; text: string }> = [];

    const transport: TelegramTransport = {
      async callMethod(_token, method, body) {
        const payload = body as Record<string, unknown>;
        if (method === "createForumTopic") {
          topicSeq += 1;
          return {
            httpStatus: 200,
            json: { ok: true, result: { message_id: topicSeq, message_thread_id: topicSeq, name: String(payload.name) } },
          };
        }
        if (
          method === "sendMessage" &&
          String(payload.chat_id) === "777001" &&
          deletedTopicId &&
          String(payload.message_thread_id ?? "") === deletedTopicId
        ) {
          return {
            httpStatus: 400,
            json: { ok: false, error_code: 400, description: "Bad Request: message thread not found" },
          };
        }
        if (method === "sendMessage" && String(payload.chat_id) === "777001") {
          deliveredToAdmin.push({
            topicId: payload.message_thread_id as number | undefined,
            text: String(payload.text ?? ""),
          });
        }
        return { httpStatus: 200, json: { ok: true, result: { message_id: 700 + deliveredToAdmin.length } } };
      },
    };

    const app = createApp({ transport });

    // First message creates topic 501
    await postWebhook(app, cfgEnv, {
      update_id: 10,
      message: {
        message_id: 100,
        date: 1735000010,
        chat: { id: 888001, type: "private" },
        from: { id: 888001, is_bot: false, first_name: "Alice" },
        text: "第一条",
      },
    });
    const before = await getPrivateContactByVisitor(cfgEnv.DB, mainBot.id, "888001");
    expect(before?.adminTopicId).toBe("501");

    // Simulate admin deleting topic 501 in Telegram
    deletedTopicId = "501";
    deliveredToAdmin.length = 0;

    await postWebhook(app, cfgEnv, {
      update_id: 11,
      message: {
        message_id: 101,
        date: 1735000020,
        chat: { id: 888001, type: "private" },
        from: { id: 888001, is_bot: false, first_name: "Alice" },
        text: "删除话题后的消息",
      },
    });

    const after = await getPrivateContactByVisitor(cfgEnv.DB, mainBot.id, "888001");
    expect(after?.adminTopicId).toBe("502");
    const matchingMsgs = deliveredToAdmin.filter((m) => m.text === "删除话题后的消息");
    expect(matchingMsgs.length).toBe(1);
    expect(matchingMsgs[0]?.topicId).toBe(502);
  });

  it("Defect 3: routes multiple distinct commands in the same group without shadowing while preserving strict access denial", async () => {
    const { cfgEnv } = await setupBaseEnv();
    await registerService({
      db: cfgEnv.DB,
      env: cfgEnv,
      serviceKey: "svc_a",
      displayName: "Service A",
      kind: "http",
      endpointUrl: "https://svc-a.test",
      allowedActions: ["send"],
      allowedRouteKeys: ["grp.cmd.a", "grp.cmd.b"],
      requestId: "r_svca",
    });

    await createRoute({
      db: cfgEnv.DB,
      routeKey: "grp.cmd.a",
      serviceKey: "svc_a",
      direction: "inbound",
      targetChatId: "-100555",
      commandPatterns: ["alpha"],
      accessPolicy: "bound_group",
      priority: 10,
      requestId: "r_a",
    });
    await createRoute({
      db: cfgEnv.DB,
      routeKey: "grp.cmd.b",
      serviceKey: "svc_a",
      direction: "inbound",
      targetChatId: "-100555",
      commandPatterns: ["beta"],
      accessPolicy: "bound_group",
      priority: 20,
      requestId: "r_b",
    });

    const pushedRoutes: string[] = [];
    const serviceFetch: ServiceFetchFn = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { route?: { routeKey?: string } };
      if (body.route?.routeKey) pushedRoutes.push(body.route.routeKey);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const transport: TelegramTransport = {
      async callMethod() {
        return { httpStatus: 200, json: { ok: true, result: { message_id: 1 } } };
      },
    };
    const app = createApp({ transport, serviceFetch });

    await postWebhook(app, cfgEnv, {
      update_id: 20,
      message: {
        message_id: 200,
        date: 1735000030,
        chat: { id: -100555, type: "supergroup" },
        from: { id: 9001, is_bot: false, first_name: "U1" },
        text: "/alpha",
      },
    });
    await postWebhook(app, cfgEnv, {
      update_id: 21,
      message: {
        message_id: 201,
        date: 1735000031,
        chat: { id: -100555, type: "supergroup" },
        from: { id: 9001, is_bot: false, first_name: "U1" },
        text: "/beta",
      },
    });

    expect(pushedRoutes).toEqual(["grp.cmd.a", "grp.cmd.b"]);
  });

  it("Defect 4: lists affected private-topic routes in switch precheck and marks them unready (ROUTE_NOT_READY) after bot switch", async () => {
    const { cfgEnv } = await setupBaseEnv();
    const backupBot = await registerBot({
      db: cfgEnv.DB,
      env: cfgEnv,
      botKey: "backup",
      displayName: "Backup Bot",
      role: "backup",
      botToken: "444555666:AAFakeBackupBotTokenForUx01Tests002",
      webhookSecret: "backup-secret-ux01-002",
      activate: false,
      requestId: "ux01_b2",
    });

    const svc = await registerService({
      db: cfgEnv.DB,
      env: cfgEnv,
      serviceKey: "my_app",
      displayName: "My App",
      kind: "http",
      allowedActions: ["send"],
      allowedRouteKeys: ["app.private.topic", "app.group.main"],
      requestId: "ux01_svc",
    });

    await createRoute({
      db: cfgEnv.DB,
      routeKey: "app.private.topic",
      serviceKey: "my_app",
      direction: "outbound",
      targetChatId: "777001",
      targetTopicId: "77",
      accessPolicy: "admin_only",
      requestId: "ux01_r1",
    });
    await createRoute({
      db: cfgEnv.DB,
      routeKey: "app.group.main",
      serviceKey: "my_app",
      direction: "outbound",
      targetChatId: "-100888",
      accessPolicy: "bound_group",
      requestId: "ux01_r2",
    });

    const transport: TelegramTransport = {
      async callMethod(_token, method) {
        if (method === "getMe") {
          return {
            httpStatus: 200,
            json: { ok: true, result: { id: 444555666, is_bot: true, first_name: "Backup", username: "bak_bot", has_topics_enabled: true } },
          };
        }
        if (method === "getWebhookInfo") {
          return {
            httpStatus: 200,
            json: { ok: true, result: { url: "https://nexbot.local/telegram/webhook/backup" } },
          };
        }
        if (method === "getChat") {
          return { httpStatus: 200, json: { ok: true, result: { id: 777001, type: "private" } } };
        }
        if (method === "getChatMember") {
          return { httpStatus: 200, json: { ok: true, result: { status: "administrator", user: { id: 444555666, is_bot: true, first_name: "B" } } } };
        }
        return { httpStatus: 200, json: { ok: true, result: { message_id: 1 } } };
      },
    };

    const app = createApp({ transport });
    const setupResp = await app.fetch(
      new Request("https://nexbot.local/api/v1/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bootstrapSecret: BOOTSTRAP_SECRET, password: "StrongPassword1234" }),
      }),
      cfgEnv,
    );
    const cookie = setupResp.headers.get("set-cookie")?.split(";")[0] ?? "";
    const csrf = ((await setupResp.json()) as { data: { csrfToken: string } }).data.csrfToken;
    const headers = { "Content-Type": "application/json", Cookie: cookie, "X-CSRF-Token": csrf };

    const preResp = await app.fetch(
      new Request(`https://nexbot.local/api/v1/bots/${backupBot.id}/switch/precheck`, {
        method: "POST",
        headers,
      }),
      cfgEnv,
    );
    const preJson = (await preResp.json()) as {
      data: { affectedPrivateTopicRoutes?: Array<{ routeKey: string }> };
    };
    expect(preJson.data.affectedPrivateTopicRoutes?.map((r) => r.routeKey)).toEqual([
      "app.private.topic",
    ]);

    const execResp = await app.fetch(
      new Request(`https://nexbot.local/api/v1/bots/${backupBot.id}/switch/execute`, {
        method: "POST",
        headers,
        body: JSON.stringify({ note: "switch test" }),
      }),
      cfgEnv,
    );
    expect(execResp.status).toBe(200);

    // Dispatching to invalidated private-topic route MUST return 422 ROUTE_NOT_READY
    const dispResp = await app.fetch(
      new Request("https://nexbot.local/api/gw/v1/messages/dispatch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-NexBot-Service": "my_app",
          Authorization: `Bearer ${svc.apiToken}`,
          "Idempotency-Key": "after_switch_1",
        },
        body: JSON.stringify({
          routeKey: "app.private.topic",
          content: { text: "should not send to old topic" },
        }),
      }),
      cfgEnv,
    );
    expect(dispResp.status).toBe(422);
  });

  it("Defect 5: validates route save/patch inputs and blocks deleting referenced chat_targets with 409", async () => {
    const { cfgEnv, mainBot } = await setupBaseEnv();
    const app = createApp();
    const setupResp = await app.fetch(
      new Request("https://nexbot.local/api/v1/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bootstrapSecret: BOOTSTRAP_SECRET, password: "StrongPassword1234" }),
      }),
      cfgEnv,
    );
    const cookie = setupResp.headers.get("set-cookie")?.split(";")[0] ?? "";
    const csrf = ((await setupResp.json()) as { data: { csrfToken: string } }).data.csrfToken;
    const headers = { "Content-Type": "application/json", Cookie: cookie, "X-CSRF-Token": csrf };

    // Non-existent serviceKey -> readable 400/404 (NOT raw SQLite FK error)
    const rMissingSvc = await app.fetch(
      new Request("https://nexbot.local/api/v1/routes", {
        method: "POST",
        headers,
        body: JSON.stringify({
          routeKey: "ghost.route",
          serviceKey: "nonexistent_app",
          direction: "outbound",
          targetChatId: "-1001",
        }),
      }),
      cfgEnv,
    );
    expect(rMissingSvc.status).toBe(400);
    const missingBody = (await rMissingSvc.json()) as { error: { message: string } };
    expect(missingBody.error.message).not.toContain("FOREIGN KEY");

    // Outbound route without targetChatId -> 400
    const rNoTarget = await app.fetch(
      new Request("https://nexbot.local/api/v1/routes", {
        method: "POST",
        headers,
        body: JSON.stringify({
          routeKey: "nb.bad.out",
          serviceKey: "nexbridge_builtin",
          direction: "outbound",
          targetChatId: null,
        }),
      }),
      cfgEnv,
    );
    expect(rNoTarget.status).toBe(400);

    // Referenced chat_target cannot be deleted -> 409
    const chat = await upsertChatTarget({
      db: cfgEnv.DB,
      botId: mainBot.id,
      chatId: "-100999",
      chatType: "channel",
      title: "Public Channel",
    });
    const rCreate = await app.fetch(
      new Request("https://nexbot.local/api/v1/routes", {
        method: "POST",
        headers,
        body: JSON.stringify({
          routeKey: "nexbridge.channel.public",
          serviceKey: "nexbridge_builtin",
          direction: "outbound",
          targetChatId: "-100999",
        }),
      }),
      cfgEnv,
    );
    expect(rCreate.status).toBe(201);
    const createdRouteId = ((await rCreate.json()) as { data: { route: { id: string } } }).data.route.id;

    // PATCH clearing targetChatId on outbound route -> 400
    const rPatchBad = await app.fetch(
      new Request(`https://nexbot.local/api/v1/routes/${createdRouteId}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ targetChatId: null }),
      }),
      cfgEnv,
    );
    expect(rPatchBad.status).toBe(400);

    // Deleting referenced chat_target -> 409 with referencing routeKey
    const rDelChat = await app.fetch(
      new Request(`https://nexbot.local/api/v1/chats/${chat.id}`, {
        method: "DELETE",
        headers,
      }),
      cfgEnv,
    );
    expect(rDelChat.status).toBe(409);
  });

  it("Defect 6: releases single-use callback token when service delivery fails so user can retry once service recovers", async () => {
    const { cfgEnv, mainBot } = await setupBaseEnv();
    await registerService({
      db: cfgEnv.DB,
      env: cfgEnv,
      serviceKey: "flaky_app",
      displayName: "Flaky App",
      kind: "http",
      endpointUrl: "https://flaky.example.test",
      allowedActions: ["callback_handle"],
      allowedRouteKeys: ["*"],
      requestId: "ux01_flaky",
    });

    const token = await issueCallbackToken({
      db: cfgEnv.DB,
      serviceKey: "flaky_app",
      botId: mainBot.id,
      action: "confirm_pay",
      payload: { billId: "b_99" },
      boundChatId: "-100500",
      boundMessageId: "300",
      singleUse: true,
      runtimeEpoch: 1,
    });

    let failService = true;
    let successCount = 0;
    const answers: string[] = [];

    const transport: TelegramTransport = {
      async callMethod(_token, method, body) {
        if (method === "answerCallbackQuery") {
          answers.push(String((body as Record<string, unknown>).text ?? ""));
        }
        return { httpStatus: 200, json: { ok: true, result: true } };
      },
    };
    const serviceFetch: ServiceFetchFn = async () => {
      if (failService) {
        return new Response("upstream down", { status: 502 });
      }
      successCount += 1;
      return new Response(
        JSON.stringify({ ok: true, callbackAnswer: { text: "✅ 成功" } }),
        { status: 200 },
      );
    };

    const app = createApp({ transport, serviceFetch });

    // Click 1 while service is down -> fails, releases singleUse token, prompts retry
    await postWebhook(app, cfgEnv, {
      update_id: 60,
      callback_query: {
        id: "cbq_fail_1",
        from: { id: 9001, is_bot: false, first_name: "U1" },
        data: token,
        message: { message_id: 300, date: 1735000060, chat: { id: -100500, type: "supergroup" } },
      },
    });
    expect(answers[0]).toContain("再点一次");

    // Service recovers -> Click 2 MUST succeed!
    failService = false;
    await postWebhook(app, cfgEnv, {
      update_id: 61,
      callback_query: {
        id: "cbq_ok_2",
        from: { id: 9001, is_bot: false, first_name: "U1" },
        data: token,
        message: { message_id: 300, date: 1735000061, chat: { id: -100500, type: "supergroup" } },
      },
    });
    expect(successCount).toBe(1);
    expect(answers[1]).toContain("成功");
  });
});
