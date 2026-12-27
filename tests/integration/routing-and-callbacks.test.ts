import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { verifyHmacSha256Hex } from "../../src/domain/auth/crypto";
import { registerBot, setBotStatus } from "../../src/worker/db/bots";
import { issueCallbackToken } from "../../src/worker/db/callbacks";
import { createAdminBindCode } from "../../src/worker/db/contacts";
import { readInstallationState } from "../../src/worker/db/installation";
import { createRoute, getRouteByKey } from "../../src/worker/db/routes";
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
const WEBHOOK_SECRET = "synthetic-webhook-secret-routing-tests-01";

afterEach(async () => {
  await reset();
});

async function sendWebhook(
  app: ReturnType<typeof createApp>,
  cfgEnv: TestEnv,
  botKey: string,
  secret: string,
  update: Record<string, unknown>,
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

describe("NB-03 Integration: 8-Level Inbound Routing, Bind Codes, Callback Security & HMAC Push", () => {
  it("handles admin bind, group migration, strict callback verification, HMAC signature, timeout fallback & standby compat", async () => {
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
      botToken: "111222333:AAFakeMainBotTokenForRoutingTests0001",
      webhookSecret: WEBHOOK_SECRET,
      activate: true,
      requestId: "r_bot1",
    });

    const backupBot = await registerBot({
      db: cfgEnv.DB,
      env: cfgEnv,
      botKey: "backup",
      displayName: "Backup Bot",
      role: "backup",
      botToken: "444555666:AAFakeBackupBotTokenForRoutingTests02",
      webhookSecret: "backup-secret-routing-002",
      activate: false,
      requestId: "r_bot2",
    });

    const nexsub = await registerService({
      db: cfgEnv.DB,
      env: cfgEnv,
      serviceKey: "nexsub",
      displayName: "NexSub",
      kind: "http",
      endpointUrl: "https://nexsub.example.test",
      allowedActions: ["send", "callback_handle"],
      allowedRouteKeys: ["nexsub.private.ops", "nexsub.group.main"],
      requestId: "r_svc",
    });

    await createRoute({
      db: cfgEnv.DB,
      routeKey: "nexsub.private.ops",
      serviceKey: "nexsub",
      direction: "inbound",
      targetChatId: "777001",
      targetTopicId: "88",
      accessPolicy: "admin_only",
      requestId: "r_rt1",
    });

    await createRoute({
      db: cfgEnv.DB,
      routeKey: "nexsub.group.main",
      serviceKey: "nexsub",
      direction: "bidirectional",
      targetChatId: "-5001",
      commandPatterns: ["register"],
      accessPolicy: "bound_group",
      requestId: "r_rt2",
    });

    await createRoute({
      db: cfgEnv.DB,
      routeKey: "nexsub.allowlist.empty",
      serviceKey: "nexsub",
      direction: "inbound",
      commandPatterns: ["secretcmd"],
      accessPolicy: "allowlist",
      allowlistTgIds: [], // Empty allowlist MUST deny non-admins
      requestId: "r_rt3",
    });

    const tgCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const transport: TelegramTransport = {
      async callMethod(_token, method, body) {
        tgCalls.push({ method, body: body as Record<string, unknown> });
        return { httpStatus: 200, json: { ok: true, result: { message_id: 999 } } };
      },
    };

    const servicePushes: Array<{ headers: Headers; body: string }> = [];
    let simulateSlowService = false;
    const serviceFetch: ServiceFetchFn = async (_input, init) => {
      const headers = new Headers(init?.headers);
      const body = String(init?.body ?? "");
      servicePushes.push({ headers, body });

      if (simulateSlowService) {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 500);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }

      return new Response(
        JSON.stringify({
          ok: true,
          callbackAnswer: { text: "✅ 已确认付款", showAlert: false },
          consumeToken: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const app = createApp({ transport, serviceFetch, syncTimeoutMs: 60 });

    // 1. Admin bind via /bind <code> in private chat (Level 2)
    const bindCode = await createAdminBindCode({
      db: cfgEnv.DB,
      requestId: "req_bind",
    });
    const rBindGroup = await sendWebhook(app, cfgEnv, "main", WEBHOOK_SECRET, {
      update_id: 1,
      message: {
        message_id: 1,
        date: 1735000000,
        chat: { id: -5001, type: "group" },
        from: { id: 777001, is_bot: false, first_name: "Owner" },
        text: `/bind ${bindCode.code}`,
      },
    });
    expect(rBindGroup.status).toBe(200);
    // Group /bind MUST NOT succeed
    const instBefore = await readInstallationState(cfgEnv.DB);
    expect(instBefore.installation?.adminTgUserId).toBeNull();

    const rBindPriv = await sendWebhook(app, cfgEnv, "main", WEBHOOK_SECRET, {
      update_id: 2,
      message: {
        message_id: 2,
        date: 1735000001,
        chat: { id: 777001, type: "private" },
        from: { id: 777001, is_bot: false, first_name: "Owner", username: "owner_admin" },
        text: `/bind ${bindCode.code}`,
      },
    });
    expect(rBindPriv.status).toBe(200);
    const instAfter = await readInstallationState(cfgEnv.DB);
    expect(instAfter.installation?.adminTgUserId).toBe("777001");
    expect(instAfter.installation?.adminPrivateChatId).toBe("777001");

    // 2. Empty allowlist denies non-admin (Level 6 default-deny)
    await sendWebhook(app, cfgEnv, "main", WEBHOOK_SECRET, {
      update_id: 3,
      message: {
        message_id: 3,
        date: 1735000002,
        chat: { id: 999002, type: "private" },
        from: { id: 999002, is_bot: false, first_name: "Stranger" },
        text: "/secretcmd",
      },
    });
    expect(servicePushes.length).toBe(0);

    // 3. Forged callback token is rejected (Level 3)
    tgCalls.length = 0;
    await sendWebhook(app, cfgEnv, "main", WEBHOOK_SECRET, {
      update_id: 4,
      callback_query: {
        id: "cbq_forged",
        from: { id: 999002, is_bot: false, first_name: "Attacker" },
        data: "cb_forged_token_xyz",
        message: { message_id: 10, date: 1735000000, chat: { id: -5001, type: "group" } },
      },
    });
    expect(servicePushes.length).toBe(0);
    expect(tgCalls[0]?.method).toBe("answerCallbackQuery");

    // 4. Valid single-use callback token -> HMAC verified push, consumed on first click, second click rejected
    const token = await issueCallbackToken({
      db: cfgEnv.DB,
      serviceKey: "nexsub",
      botId: mainBot.id,
      action: "pay_bill",
      payload: { billId: "b_1" },
      boundChatId: "-5001",
      boundMessageId: "100",
      boundActorTgUserId: "999002",
      singleUse: true,
      runtimeEpoch: 1,
    });

    await sendWebhook(app, cfgEnv, "main", WEBHOOK_SECRET, {
      update_id: 5,
      callback_query: {
        id: "cbq_ok_1",
        from: { id: 999002, is_bot: false, first_name: "Member" },
        data: token,
        message: { message_id: 100, date: 1735000000, chat: { id: -5001, type: "group" } },
      },
    });
    expect(servicePushes.length).toBe(1);
    const push = servicePushes[0]!;
    const ts = push.headers.get("X-NexBot-Timestamp") ?? "";
    const sig = (push.headers.get("X-NexBot-Signature") ?? "").replace(/^sha256=/, "");
    expect(
      await verifyHmacSha256Hex(nexsub.callbackSecret, `${ts}.${push.body}`, sig),
    ).toBe(true);

    // Second click on same single-use token -> rejected
    await sendWebhook(app, cfgEnv, "main", WEBHOOK_SECRET, {
      update_id: 6,
      callback_query: {
        id: "cbq_dup_2",
        from: { id: 999002, is_bot: false, first_name: "Member" },
        data: token,
        message: { message_id: 100, date: 1735000000, chat: { id: -5001, type: "group" } },
      },
    });
    expect(servicePushes.length).toBe(1);

    // 5. Slow service callback -> 3s (60ms in test) timeout fallback answerCallbackQuery
    const slowToken = await issueCallbackToken({
      db: cfgEnv.DB,
      serviceKey: "nexsub",
      botId: mainBot.id,
      action: "slow_action",
      payload: {},
      runtimeEpoch: 1,
    });
    simulateSlowService = true;
    tgCalls.length = 0;
    await sendWebhook(app, cfgEnv, "main", WEBHOOK_SECRET, {
      update_id: 7,
      callback_query: {
        id: "cbq_slow",
        from: { id: 777001, is_bot: false, first_name: "Owner" },
        data: slowToken,
        message: { message_id: 101, date: 1735000000, chat: { id: 777001, type: "private" } },
      },
    });
    simulateSlowService = false;
    expect(tgCalls.some((c) => c.method === "answerCallbackQuery" && String(c.body.text).includes("提交未确认"))).toBe(true);

    // 6. Standby old bot limited compatibility (NB-D18)
    await setBotStatus({
      db: cfgEnv.DB,
      botId: backupBot.id,
      status: "active",
      requestId: "switch_to_backup",
    });
    const oldBotToken = await issueCallbackToken({
      db: cfgEnv.DB,
      serviceKey: "nexsub",
      botId: mainBot.id,
      action: "old_btn",
      payload: {},
      runtimeEpoch: 1,
    });
    const pushesBefore = servicePushes.length;
    await sendWebhook(app, cfgEnv, "main", WEBHOOK_SECRET, {
      update_id: 8,
      callback_query: {
        id: "cbq_standby",
        from: { id: 777001, is_bot: false, first_name: "Owner" },
        data: oldBotToken,
        message: { message_id: 102, date: 1735000000, chat: { id: 777001, type: "private" } },
      },
    });
    expect(servicePushes.length).toBe(pushesBefore + 1);

    // 7. Group -> Supergroup migration (Level 1) updates routes.target_chat_id
    await sendWebhook(app, cfgEnv, "backup", "backup-secret-routing-002", {
      update_id: 9,
      message: {
        message_id: 103,
        date: 1735000000,
        chat: { id: -5001, type: "group" },
        migrate_to_chat_id: -1005001,
      },
    });
    const migratedRoute = await getRouteByKey(cfgEnv.DB, "nexsub.group.main");
    expect(migratedRoute?.targetChatId).toBe("-1005001");
  });
});
