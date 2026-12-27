import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { registerBot, updateBotIdentityMetadata } from "../../src/worker/db/bots";
import { registerService } from "../../src/worker/db/services";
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
const BOOTSTRAP = "ux04-bootstrap-secret-123456";
const WEBHOOK_SECRET = "ux04-webhook-secret-999";

afterEach(async () => {
  await reset();
});

function makeEnv(): TestEnv {
  return {
    ...testEnv,
    APP_ENV: "test",
    APP_VERSION: "0.1.0-test",
    EXPECTED_SCHEMA_VERSION: "10",
    NEXBOT_CREDENTIALS_KEY: CRED_KEY,
    ADMIN_BOOTSTRAP_SECRET: BOOTSTRAP,
  };
}

describe("UX-04 Integration: App Catalog Bindings, Conflict Guard & Test Endpoints", () => {
  it("binds fixed and repeatable app purposes, auto-extends allowedRouteKeys, blocks cross-app conflict, and supports inbound/outbound test", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const cfgEnv = makeEnv();
    const sentMessages: Array<{ chatId: string; text: string }> = [];

    const transport: TelegramTransport = {
      async callMethod(_token, method, body) {
        if (method === "sendMessage") {
          const payload = body as Record<string, unknown>;
          sentMessages.push({
            chatId: String(payload.chat_id),
            text: String(payload.text),
          });
        }
        return {
          httpStatus: 200,
          json: { ok: true, result: { message_id: 501 } },
        };
      },
    };
    const app = createApp({ transport });

    // 1. Setup owner auth
    const setupRes = await app.fetch(
      new Request("https://nexbot.example/api/v1/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bootstrapSecret: BOOTSTRAP,
          password: "Ux04StrongPassword!2026",
        }),
      }),
      cfgEnv,
    );
    expect(setupRes.status).toBe(200);
    const cookie = (setupRes.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
    const setupJson = (await setupRes.json()) as { data: { csrfToken: string } };
    const authHeaders = {
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-CSRF-Token": setupJson.data.csrfToken,
    };

    // 2. Register active bot and NexSub service with restricted allowedRouteKeys
    const bot = await registerBot({
      db: cfgEnv.DB,
      env: cfgEnv,
      botKey: "main",
      displayName: "Main Bot",
      role: "primary",
      botToken: "999222333:AAFakeBotTokenForUx04Tests000001",
      webhookSecret: WEBHOOK_SECRET,
      activate: true,
      requestId: "ux04_bot",
    });
    await updateBotIdentityMetadata({
      db: cfgEnv.DB,
      botId: bot.id,
      tgBotId: "999222333",
      tgUsername: "ux04_bot",
      hasTopicsEnabled: true,
      webhookUrl: "https://nexbot.example/telegram/webhook/main",
      webhookVerifiedAt: new Date().toISOString(),
    });
    await registerService({
      db: cfgEnv.DB,
      env: cfgEnv,
      serviceKey: "nexsub",
      displayName: "NexSub 合租管理",
      kind: "http",
      endpointUrl: "https://nexsub.example/api/v1/nexbot/inbound",
      allowedActions: ["send", "edit", "callback_handle"],
      allowedRouteKeys: ["nexsub.admin.dm"],
      requestId: "ux04_svc",
    });

    // 3. Initial bindings for nexbridge_builtin -> missing 1 required slot (nexbridge.inbox)
    const nbInit = (await (
      await app.fetch(
        new Request("https://nexbot.example/api/v1/apps/nexbridge_builtin/bindings", {
          headers: { Cookie: cookie },
        }),
        cfgEnv,
      )
    ).json()) as {
      data: { summary: { missingRequired: number; status: string } };
    };
    expect(nbInit.data.summary.missingRequired).toBe(1);
    expect(nbInit.data.summary.status).toBe("incomplete");

    // 4. Bind nexbridge.inbox -> becomes ready; test endpoint returns inbound_check without sending TG message
    const putInbox = await app.fetch(
      new Request(
        "https://nexbot.example/api/v1/apps/nexbridge_builtin/bindings/nexbridge.inbox",
        {
          method: "PUT",
          headers: authHeaders,
          body: JSON.stringify({
            targetChatId: "777001",
            targetTopicId: "42",
          }),
        },
      ),
      cfgEnv,
    );
    expect(putInbox.status).toBe(200);

    const testInbox = (await (
      await app.fetch(
        new Request(
          "https://nexbot.example/api/v1/apps/nexbridge_builtin/bindings/nexbridge.inbox/test",
          { method: "POST", headers: authHeaders },
        ),
        cfgEnv,
      )
    ).json()) as { data: { mode: string } };
    expect(testInbox.data.mode).toBe("inbound_check");
    expect(sentMessages.length).toBe(0);

    // 5. Cross-app conflict: nexsub cannot steal nexbridge.inbox
    const stealRes = await app.fetch(
      new Request(
        "https://nexbot.example/api/v1/apps/nexsub/bindings/nexbridge.inbox",
        {
          method: "PUT",
          headers: authHeaders,
          body: JSON.stringify({ targetChatId: "-100999" }),
        },
      ),
      cfgEnv,
    );
    expect(stealRes.status).toBe(409);

    // 6. Bind repeatable NexSub car group -> auto-adds to allowedRouteKeys & sends test message
    const putCar = await app.fetch(
      new Request(
        "https://nexbot.example/api/v1/apps/nexsub/bindings/nexsub.car.netflix1",
        {
          method: "PUT",
          headers: authHeaders,
          body: JSON.stringify({ targetChatId: "-1008881" }),
        },
      ),
      cfgEnv,
    );
    expect(putCar.status).toBe(200);
    const putCarJson = (await putCar.json()) as {
      data: { addedToAllowedRouteKeys: boolean };
    };
    expect(putCarJson.data.addedToAllowedRouteKeys).toBe(true);

    const testCar = (await (
      await app.fetch(
        new Request(
          "https://nexbot.example/api/v1/apps/nexsub/bindings/nexsub.car.netflix1/test",
          { method: "POST", headers: authHeaders },
        ),
        cfgEnv,
      )
    ).json()) as { data: { mode: string; messageId: string } };
    expect(testCar.data.mode).toBe("outbound_sent");
    expect(sentMessages.length).toBe(1);
    expect(sentMessages[0]?.chatId).toBe("-1008881");

    // 7. Delete binding works cleanly
    const delCar = await app.fetch(
      new Request(
        "https://nexbot.example/api/v1/apps/nexsub/bindings/nexsub.car.netflix1",
        { method: "DELETE", headers: authHeaders },
      ),
      cfgEnv,
    );
    expect(delCar.status).toBe(200);

    // 8. Builtin module cannot be deleted
    const delBuiltin = await app.fetch(
      new Request("https://nexbot.example/api/v1/services/nexbridge_builtin", {
        method: "DELETE",
        headers: authHeaders,
      }),
      cfgEnv,
    );
    expect(delBuiltin.status).toBe(400);

    // 9. Re-bind a route under nexsub, then delete nexsub -> cascades routes & allows recreating nexsub
    await app.fetch(
      new Request("https://nexbot.example/api/v1/apps/nexsub/bindings/nexsub.admin.dm", {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({ targetChatId: "777001" }),
      }),
      cfgEnv,
    );
    const delNexsub = await app.fetch(
      new Request("https://nexbot.example/api/v1/services/nexsub", {
        method: "DELETE",
        headers: authHeaders,
      }),
      cfgEnv,
    );
    expect(delNexsub.status).toBe(200);
    const delNexsubJson = (await delNexsub.json()) as {
      data: { deleted: boolean; removedRoutesCount: number };
    };
    expect(delNexsubJson.data.deleted).toBe(true);
    expect(delNexsubJson.data.removedRoutesCount).toBe(1);

    const recreateNexsub = await app.fetch(
      new Request("https://nexbot.example/api/v1/services", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          serviceKey: "nexsub",
          displayName: "NexSub 订阅管理（重建）",
          kind: "http",
        }),
      }),
      cfgEnv,
    );
    expect(recreateNexsub.status).toBe(201);
  });
});
