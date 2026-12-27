import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { registerBot } from "../../src/worker/db/bots";
import { createInboundMediaRef } from "../../src/worker/db/contacts";
import { getLogicalMessage } from "../../src/worker/db/logicalMessages";
import { createRoute } from "../../src/worker/db/routes";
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
const BOT_TOKEN = "111222333:AAFakeMainBotTokenForGatewayApiTests01";

afterEach(async () => {
  await reset();
});

async function setupGatewayEnv() {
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
    botToken: BOT_TOKEN,
    activate: true,
    requestId: "setup_bot",
  });

  const nexsub = await registerService({
    db: cfgEnv.DB,
    env: cfgEnv,
    serviceKey: "nexsub",
    displayName: "NexSub",
    kind: "http",
    endpointUrl: "https://nexsub.example.test",
    allowedActions: ["send", "edit", "pin", "media_write", "media_read"],
    allowedRouteKeys: ["nexsub.car.family_4k"],
    requestId: "setup_svc_1",
  });

  const otherSvc = await registerService({
    db: cfgEnv.DB,
    env: cfgEnv,
    serviceKey: "other_svc",
    displayName: "Other Service",
    kind: "http",
    endpointUrl: "https://other.example.test",
    allowedActions: ["send", "media_read"],
    allowedRouteKeys: ["other.notify"],
    requestId: "setup_svc_2",
  });

  await createRoute({
    db: cfgEnv.DB,
    routeKey: "nexsub.car.family_4k",
    serviceKey: "nexsub",
    direction: "bidirectional",
    targetChatId: "-100123456",
    targetTopicId: "42",
    accessPolicy: "bound_group",
    requestId: "setup_route",
  });

  return { cfgEnv, bot, nexsub, otherSvc };
}

describe("NB-03 Contract & Integration: /api/gw/v1/* Auth, Scope, Upsert Logical Messages, Pin & Media Proxy", () => {
  it("enforces auth, scope, idempotency, upsert in-place edit, opaque callback tokens, pin, lookup-member and media isolation", async () => {
    const { cfgEnv, bot, nexsub, otherSvc } = await setupGatewayEnv();

    const calledMethods: Array<{ method: string; body: unknown }> = [];
    let msgSeq = 500;

    const transport: TelegramTransport = {
      async callMethod(_token, method, body) {
        calledMethods.push({ method, body });
        if (method === "sendMessage") {
          msgSeq += 1;
          return { httpStatus: 200, json: { ok: true, result: { message_id: msgSeq } } };
        }
        if (method === "editMessageText") {
          return { httpStatus: 200, json: { ok: true, result: true } };
        }
        if (method === "pinChatMessage" || method === "unpinChatMessage") {
          return { httpStatus: 200, json: { ok: true, result: true } };
        }
        if (method === "getChatMember") {
          return {
            httpStatus: 200,
            json: {
              ok: true,
              result: {
                status: "member",
                user: { id: 90001, is_bot: false, first_name: "Alice", username: "alice_tg" },
              },
            },
          };
        }
        if (method === "getFile") {
          return {
            httpStatus: 200,
            json: { ok: true, result: { file_id: "tg_in_fid_1", file_path: "photos/pic.jpg", file_size: 12 } },
          };
        }
        return { httpStatus: 200, json: { ok: true, result: true } };
      },
      async downloadFile() {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("fake-img-bin"));
            controller.close();
          },
        });
        return { httpStatus: 200, contentType: "image/jpeg", body: stream, contentLength: 12 };
      },
    };

    const app = createApp({ transport });

    // 1. Missing auth -> 401
    const rUnauth = await app.fetch(
      new Request("https://nexbot.local/api/gw/v1/messages/dispatch", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "k0" },
        body: JSON.stringify({ routeKey: "nexsub.car.family_4k", content: { text: "hi" } }),
      }),
      cfgEnv,
    );
    expect(rUnauth.status).toBe(401);

    // 2. Forbidden routeKey scope -> 403 FORBIDDEN_SCOPE
    const rForbidden = await app.fetch(
      new Request("https://nexbot.local/api/gw/v1/messages/dispatch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-NexBot-Service": "other_svc",
          Authorization: `Bearer ${otherSvc.apiToken}`,
          "Idempotency-Key": "k_forbid",
        },
        body: JSON.stringify({ routeKey: "nexsub.car.family_4k", content: { text: "hack" } }),
      }),
      cfgEnv,
    );
    expect(rForbidden.status).toBe(403);

    // 3. First upsert -> creates message, binds opaque <=64B callback token to message_id, pins message
    const firstPayload = {
      routeKey: "nexsub.car.family_4k",
      logicalMessageKey: "nexsub:batch:bb_123",
      mode: "upsert",
      content: { text: "<b>账单 #1</b>" },
      buttons: [
        [
          {
            text: "✅ 我已付款",
            action: "pay_bill",
            payload: { billId: "bill_01", batchId: "bb_123" },
          },
        ],
      ],
      options: { pin: true },
    };

    const r1 = await app.fetch(
      new Request("https://nexbot.local/api/gw/v1/messages/dispatch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-NexBot-Service": "nexsub",
          Authorization: `Bearer ${nexsub.apiToken}`,
          "Idempotency-Key": "dispatch:bb_123:v1",
        },
        body: JSON.stringify(firstPayload),
      }),
      cfgEnv,
    );
    expect(r1.status).toBe(202);
    const j1 = (await r1.json()) as { data: { jobId: string; replayed: boolean } };
    expect(j1.data.replayed).toBe(false);

    // Verify logical_messages created & pinned
    const lmsg = await getLogicalMessage({
      db: cfgEnv.DB,
      serviceKey: "nexsub",
      logicalMessageKey: "nexsub:batch:bb_123",
      botId: bot.id,
    });
    expect(lmsg?.primaryMessageId).toBe("501");
    expect(lmsg?.isPinned).toBe(true);

    // Verify callback token was bound to actual message_id 501 and <=64B
    const tokenRow = await cfgEnv.DB.prepare(
      `SELECT token, bound_chat_id, bound_topic_id, bound_message_id FROM callback_tokens LIMIT 1`,
    ).first<{
      token: string;
      bound_chat_id: string;
      bound_topic_id: string;
      bound_message_id: string;
    }>();
    expect(tokenRow?.token.length).toBeLessThanOrEqual(64);
    expect(tokenRow?.bound_chat_id).toBe("-100123456");
    expect(tokenRow?.bound_topic_id).toBe("42");
    expect(tokenRow?.bound_message_id).toBe("501");

    // 4. Same Idempotency-Key with different payload -> 409 IDEMPOTENCY_CONFLICT
    const rConflict = await app.fetch(
      new Request("https://nexbot.local/api/gw/v1/messages/dispatch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-NexBot-Service": "nexsub",
          Authorization: `Bearer ${nexsub.apiToken}`,
          "Idempotency-Key": "dispatch:bb_123:v1",
        },
        body: JSON.stringify({
          ...firstPayload,
          content: { text: "changed text" },
        }),
      }),
      cfgEnv,
    );
    expect(rConflict.status).toBe(409);

    // 5. Second upsert -> edits message 501 in-place and unpins on update
    const r2 = await app.fetch(
      new Request("https://nexbot.local/api/gw/v1/messages/dispatch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-NexBot-Service": "nexsub",
          Authorization: `Bearer ${nexsub.apiToken}`,
          "Idempotency-Key": "dispatch:bb_123:v2",
        },
        body: JSON.stringify({
          routeKey: "nexsub.car.family_4k",
          logicalMessageKey: "nexsub:batch:bb_123",
          mode: "upsert",
          content: { text: "<b>账单 #1 已结清</b>" },
          options: { unpinOnUpdate: true },
        }),
      }),
      cfgEnv,
    );
    expect(r2.status).toBe(202);
    expect(calledMethods.some((c) => c.method === "editMessageText")).toBe(true);
    expect(calledMethods.some((c) => c.method === "unpinChatMessage")).toBe(true);

    const lmsgAfter = await getLogicalMessage({
      db: cfgEnv.DB,
      serviceKey: "nexsub",
      logicalMessageKey: "nexsub:batch:bb_123",
      botId: bot.id,
    });
    expect(lmsgAfter?.isPinned).toBe(false);

    // 6. GET /api/gw/v1/jobs/:jobId (owner succeeds, other_svc gets 404)
    const rJobOwn = await app.fetch(
      new Request(`https://nexbot.local/api/gw/v1/jobs/${j1.data.jobId}`, {
        headers: {
          "X-NexBot-Service": "nexsub",
          Authorization: `Bearer ${nexsub.apiToken}`,
        },
      }),
      cfgEnv,
    );
    expect(rJobOwn.status).toBe(200);
    const jobJson = (await rJobOwn.json()) as { data: { status: string } };
    expect(jobJson.data.status).toBe("sent");

    const rJobOther = await app.fetch(
      new Request(`https://nexbot.local/api/gw/v1/jobs/${j1.data.jobId}`, {
        headers: {
          "X-NexBot-Service": "other_svc",
          Authorization: `Bearer ${otherSvc.apiToken}`,
        },
      }),
      cfgEnv,
    );
    expect(rJobOther.status).toBe(404);

    // 7. GET /api/gw/v1/targets/lookup-member
    const rLookup = await app.fetch(
      new Request(
        "https://nexbot.local/api/gw/v1/targets/lookup-member?tgUserId=90001&routeKey=nexsub.car.family_4k",
        {
          headers: {
            "X-NexBot-Service": "nexsub",
            Authorization: `Bearer ${nexsub.apiToken}`,
          },
        },
      ),
      cfgEnv,
    );
    expect(rLookup.status).toBe(200);
    const lookupJson = (await rLookup.json()) as {
      data: { status: string; user: { username: string } };
    };
    expect(lookupJson.data.status).toBe("member");
    expect(lookupJson.data.user.username).toBe("alice_tg");

    // 8. PUT /api/gw/v1/media/:mediaKey & GET /api/gw/v1/media/inbound/:mediaRefId isolation
    const rPutMedia = await app.fetch(
      new Request("https://nexbot.local/api/gw/v1/media/qr_01", {
        method: "PUT",
        headers: {
          "X-NexBot-Service": "nexsub",
          Authorization: `Bearer ${nexsub.apiToken}`,
          "Content-Type": "image/png",
          "X-NexBot-Filename": "qr.png",
          "X-NexBot-Retention": "reusable",
        },
        body: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
      }),
      cfgEnv,
    );
    expect(rPutMedia.status).toBe(200);

    const mediaRefId = await createInboundMediaRef({
      db: cfgEnv.DB,
      eventId: "evt_media_1",
      botId: bot.id,
      serviceKey: "nexsub",
      fileId: "tg_in_fid_1",
      fileUniqueId: "uniq_1",
      kind: "photo",
      mimeType: "image/jpeg",
      filename: "pic.jpg",
      fileSize: 12,
    });

    const rDlOther = await app.fetch(
      new Request(`https://nexbot.local/api/gw/v1/media/inbound/${mediaRefId}`, {
        headers: {
          "X-NexBot-Service": "other_svc",
          Authorization: `Bearer ${otherSvc.apiToken}`,
        },
      }),
      cfgEnv,
    );
    expect(rDlOther.status).toBe(403);

    const rDlOwn = await app.fetch(
      new Request(`https://nexbot.local/api/gw/v1/media/inbound/${mediaRefId}`, {
        headers: {
          "X-NexBot-Service": "nexsub",
          Authorization: `Bearer ${nexsub.apiToken}`,
        },
      }),
      cfgEnv,
    );
    expect(rDlOwn.status).toBe(200);
    expect(new TextDecoder().decode(await rDlOwn.arrayBuffer())).toBe("fake-img-bin");

    // 9. Dispatch directly by targetChatId (matches bound route without manual routeKey suffix)
    const rByChatOk = await app.fetch(
      new Request("https://nexbot.local/api/gw/v1/messages/dispatch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-NexBot-Service": "nexsub",
          Authorization: `Bearer ${nexsub.apiToken}`,
          "Idempotency-Key": "idem_by_chat_ok",
        },
        body: JSON.stringify({
          targetChatId: "-100123456",
          mode: "create",
          content: { text: "直接按群 ID 派发成功" },
        }),
      }),
      cfgEnv,
    );
    expect(rByChatOk.status).toBe(202);

    // Unbound targetChatId must be rejected with 422 ROUTE_NOT_READY
    const rByChatUnbound = await app.fetch(
      new Request("https://nexbot.local/api/gw/v1/messages/dispatch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-NexBot-Service": "nexsub",
          Authorization: `Bearer ${nexsub.apiToken}`,
          "Idempotency-Key": "idem_by_chat_unbound",
        },
        body: JSON.stringify({
          targetChatId: "-100777666",
          mode: "create",
          content: { text: "未绑定群应被拦截" },
        }),
      }),
      cfgEnv,
    );
    expect(rByChatUnbound.status).toBe(422);
  });
});
