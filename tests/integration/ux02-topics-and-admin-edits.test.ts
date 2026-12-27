import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { registerBot, updateBotIdentityMetadata } from "../../src/worker/db/bots";
import { upsertPrivateContact } from "../../src/worker/db/contacts";
import { upsertChatTarget } from "../../src/worker/db/routes";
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
const BOOTSTRAP = "ux02-bootstrap-secret-123456";
const WEBHOOK_SECRET = "ux02-webhook-secret-999";

afterEach(async () => {
  await reset();
});

function makeEnv(): TestEnv {
  return {
    ...testEnv,
    APP_ENV: "test",
    APP_VERSION: "0.1.0-test",
    EXPECTED_SCHEMA_VERSION: "11",
    NEXBOT_CREDENTIALS_KEY: CRED_KEY,
    ADMIN_BOOTSTRAP_SECRET: BOOTSTRAP,
  };
}

describe("UX-02 Integration: Topic Auto-Capture, Visitor Source Badge & Admin Edit APIs", () => {
  it("auto-captures forum_topic_created/edited, tags visitor vs business topics, and supports PATCH chats/routes", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const cfgEnv = makeEnv();

    const transport: TelegramTransport = {
      async callMethod() {
        return {
          httpStatus: 200,
          json: { ok: true, result: { message_id: 1 } },
        };
      },
    };
    const app = createApp({ transport });

    // 1. Setup owner session
    const setupRes = await app.fetch(
      new Request("https://nexbot.example/api/v1/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bootstrapSecret: BOOTSTRAP,
          password: "Ux02StrongPassword!2026",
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

    // 2. Register active bot
    const bot = await registerBot({
      db: cfgEnv.DB,
      env: cfgEnv,
      botKey: "main",
      displayName: "Main Bot",
      role: "primary",
      botToken: "999111222:AAFakeBotTokenForUx02Tests000001",
      webhookSecret: WEBHOOK_SECRET,
      activate: true,
      requestId: "ux02_reg_bot",
    });
    await updateBotIdentityMetadata({
      db: cfgEnv.DB,
      botId: bot.id,
      tgBotId: "999111",
      tgUsername: "ux02_bot",
      hasTopicsEnabled: true,
      webhookUrl: "https://nexbot.example/telegram/webhook/main",
      webhookVerifiedAt: new Date().toISOString(),
    });

    // 3. forum_topic_created auto-captures topic title in chat_targets
    const createdWebhook = await app.fetch(
      new Request("https://nexbot.example/telegram/webhook/main", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 2001,
          message: {
            message_id: 50,
            date: 1735001000,
            chat: { id: -1007777, type: "supergroup", title: "测试超群" },
            from: { id: 10001, is_bot: false, first_name: "Admin" },
            message_thread_id: 88,
            forum_topic_created: { name: "公告频道话题", icon_color: 7322096 },
          },
        }),
      }),
      cfgEnv,
    );
    expect(createdWebhook.status).toBe(200);

    // 4. forum_topic_edited updates topic title in place
    const editedWebhook = await app.fetch(
      new Request("https://nexbot.example/telegram/webhook/main", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 2002,
          message: {
            message_id: 51,
            date: 1735001010,
            chat: { id: -1007777, type: "supergroup", title: "测试超群" },
            from: { id: 10001, is_bot: false, first_name: "Admin" },
            message_thread_id: 88,
            forum_topic_edited: { name: "合租通知专区" },
          },
        }),
      }),
      cfgEnv,
    );
    expect(editedWebhook.status).toBe(200);

    // 5. Seed a visitor private_contact topic in chat_targets + private_contacts
    await upsertPrivateContact({
      db: cfgEnv.DB,
      botId: bot.id,
      visitorTgUserId: "555888",
      visitorDisplayName: "访客小王",
      adminTopicId: "777",
    });
    await upsertChatTarget({
      db: cfgEnv.DB,
      botId: bot.id,
      chatId: "10001",
      topicId: "777",
      chatType: "private_topic",
      title: "管理员私聊",
      topicTitle: "访客小王",
    });

    // 6. GET /api/v1/chats returns source badges & updated topic_title
    const chatsRes = await app.fetch(
      new Request("https://nexbot.example/api/v1/chats", {
        method: "GET",
        headers: { Cookie: cookie },
      }),
      cfgEnv,
    );
    expect(chatsRes.status).toBe(200);
    const chatsJson = (await chatsRes.json()) as {
      data: {
        chats: Array<{
          id: string;
          chat_id: string;
          topic_id: string | null;
          title: string;
          topic_title: string;
          source: string;
          visitor_display_name: string | null;
        }>;
      };
    };

    const bizTopic = chatsJson.data.chats.find(
      (c) => c.chat_id === "-1007777" && c.topic_id === "88",
    );
    expect(bizTopic).toBeDefined();
    expect(bizTopic?.topic_title).toBe("合租通知专区");
    expect(bizTopic?.source).toBe("business");

    const visitorTopic = chatsJson.data.chats.find(
      (c) => c.chat_id === "10001" && c.topic_id === "777",
    );
    expect(visitorTopic).toBeDefined();
    expect(visitorTopic?.source).toBe("visitor_contact");
    expect(visitorTopic?.visitor_display_name).toBe("访客小王");

    // 7. PATCH /api/v1/chats/:id edits title & topicTitle
    const patchChatRes = await app.fetch(
      new Request(`https://nexbot.example/api/v1/chats/${bizTopic!.id}`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({
          title: "合租核心群",
          topicTitle: "续费提醒话题",
        }),
      }),
      cfgEnv,
    );
    expect(patchChatRes.status).toBe(200);

    const chatsAfterPatch = (await (
      await app.fetch(
        new Request("https://nexbot.example/api/v1/chats", {
          method: "GET",
          headers: { Cookie: cookie },
        }),
        cfgEnv,
      )
    ).json()) as {
      data: { chats: Array<{ id: string; title: string; topic_title: string }> };
    };
    const renamed = chatsAfterPatch.data.chats.find((c) => c.id === bizTopic!.id);
    expect(renamed?.title).toBe("合租核心群");
    expect(renamed?.topic_title).toBe("续费提醒话题");

    // 8. Create and PATCH route including direction change
    const createRouteRes = await app.fetch(
      new Request("https://nexbot.example/api/v1/routes", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          routeKey: "nexbridge.test.edit",
          serviceKey: "nexbridge_builtin",
          direction: "outbound",
          targetChatId: "-1007777",
          targetTopicId: "88",
          accessPolicy: "admin_only",
        }),
      }),
      cfgEnv,
    );
    expect(createRouteRes.status).toBe(201);
    const createdRoute = (await createRouteRes.json()) as {
      data: { route: { id: string } };
    };

    const patchRouteRes = await app.fetch(
      new Request(`https://nexbot.example/api/v1/routes/${createdRoute.data.route.id}`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({
          direction: "bidirectional",
          commandPatterns: ["sync", "status"],
          priority: 50,
        }),
      }),
      cfgEnv,
    );
    expect(patchRouteRes.status).toBe(200);

    const routesAfter = (await (
      await app.fetch(
        new Request("https://nexbot.example/api/v1/routes", {
          method: "GET",
          headers: { Cookie: cookie },
        }),
        cfgEnv,
      )
    ).json()) as {
      data: {
        routes: Array<{
          id: string;
          direction: string;
          commandPatterns: string[];
          priority: number;
        }>;
      };
    };
    const editedRoute = routesAfter.data.routes.find(
      (r) => r.id === createdRoute.data.route.id,
    );
    expect(editedRoute?.direction).toBe("bidirectional");
    expect(editedRoute?.commandPatterns).toEqual(["sync", "status"]);
    expect(editedRoute?.priority).toBe(50);

    // 9. GET /api/v1/overview returns accurate setup checklist counts (excluding visitor topic)
    const overviewRes = await app.fetch(
      new Request("https://nexbot.example/api/v1/overview", {
        method: "GET",
        headers: { Cookie: cookie },
      }),
      cfgEnv,
    );
    expect(overviewRes.status).toBe(200);
    const overviewJson = (await overviewRes.json()) as {
      data: {
        setup: {
          hasActiveBot: boolean;
          webhookVerified: boolean;
          adminBound: boolean;
          businessChatCount: number;
          enabledRouteCount: number;
        };
      };
    };
    expect(overviewJson.data.setup.hasActiveBot).toBe(true);
    expect(overviewJson.data.setup.webhookVerified).toBe(true);
    expect(overviewJson.data.setup.businessChatCount).toBe(1);
    expect(overviewJson.data.setup.enabledRouteCount).toBe(1);

    // 10. PATCH /api/v1/chats/:id edits chatId/topicId/chatType and syncs bound route
    const moveChatRes = await app.fetch(
      new Request(`https://nexbot.example/api/v1/chats/${bizTopic!.id}`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({
          chatId: "-1009999",
          topicId: "99",
          chatType: "supergroup",
          title: "新合租群",
          topicTitle: "新提醒话题",
        }),
      }),
      cfgEnv,
    );
    expect(moveChatRes.status).toBe(200);

    const routesAfterMove = (await (
      await app.fetch(
        new Request("https://nexbot.example/api/v1/routes", {
          method: "GET",
          headers: { Cookie: cookie },
        }),
        cfgEnv,
      )
    ).json()) as {
      data: {
        routes: Array<{
          id: string;
          targetChatId: string | null;
          targetTopicId: string | null;
        }>;
      };
    };
    const syncedRoute = routesAfterMove.data.routes.find(
      (r) => r.id === createdRoute.data.route.id,
    );
    expect(syncedRoute?.targetChatId).toBe("-1009999");
    expect(syncedRoute?.targetTopicId).toBe("99");

    // 11. PATCH /api/v1/bots/:botId edits displayName, role, botKey & optional token
    const patchBotRes = await app.fetch(
      new Request(`https://nexbot.example/api/v1/bots/${bot.id}`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({
          displayName: "主用网关机器人",
          role: "primary",
          botKey: "main_v2",
          botToken: "999111222:AAUpdatedBotTokenForUx02Test00002",
        }),
      }),
      cfgEnv,
    );
    expect(patchBotRes.status).toBe(200);
    const patchBotJson = (await patchBotRes.json()) as {
      data: {
        bot: {
          displayName: string;
          botKey: string;
          webhookUrl: string | null;
        };
      };
    };
    expect(patchBotJson.data.bot.displayName).toBe("主用网关机器人");
    expect(patchBotJson.data.bot.botKey).toBe("main_v2");
    expect(patchBotJson.data.bot.webhookUrl).toBeNull();
  });
});
