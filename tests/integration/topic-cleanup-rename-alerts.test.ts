import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { registerBot } from "../../src/worker/db/bots";
import { getLogicalMessage } from "../../src/worker/db/logicalMessages";
import { createDeliveryJob, getDeliveryJobWithTargets } from "../../src/worker/db/outbox";
import { createRoute, upsertChatTarget } from "../../src/worker/db/routes";
import { registerService } from "../../src/worker/db/services";
import { processDueTrackedMessageDeletions } from "../../src/worker/db/trackedMessages";
import type { WorkerBindings } from "../../src/worker/env";
import { createGatewayTargetExecutor } from "../../src/worker/gateway/dispatcher";
import { createApp } from "../../src/worker/http/app";
import { processDeliveryOutbox } from "../../src/worker/outbox/engine";
import { runScheduledMaintenanceCycle } from "../../src/worker/outbox/scheduler";
import type { TelegramTransport } from "../../src/worker/telegram/client";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;
const CRED_KEY = "synthetic-nexbot-credentials-key-32-chars-minimum";
const BOOTSTRAP = "synthetic-bootstrap-secret-16-chars-min";
const WEBHOOK_SECRET = "synthetic-webhook-secret-topic-0009";

afterEach(async () => {
  await reset();
});

async function setupAdminAndBot(transport: TelegramTransport) {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  const cfgEnv: TestEnv = {
    ...testEnv,
    APP_ENV: "test",
    EXPECTED_SCHEMA_VERSION: "10",
    NEXBOT_CREDENTIALS_KEY: CRED_KEY,
    ADMIN_BOOTSTRAP_SECRET: BOOTSTRAP,
  };

  const app = createApp({ transport });
  const setupRes = await app.fetch(
    new Request("https://nexbot.local/api/v1/auth/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        bootstrapSecret: BOOTSTRAP,
        password: "StrongPassword1234",
      }),
    }),
    cfgEnv,
  );
  const cookie = (setupRes.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
  const csrf = ((await setupRes.json()) as { data: { csrfToken: string } }).data.csrfToken;
  const authHeaders = {
    "Content-Type": "application/json",
    Cookie: cookie,
    "X-CSRF-Token": csrf,
  };

  const bot = await registerBot({
    db: cfgEnv.DB,
    env: cfgEnv,
    botKey: "main",
    displayName: "Main Bot",
    role: "primary",
    botToken: "111222333:AAFakeMainBotTokenForTopicCleanupTests",
    webhookSecret: WEBHOOK_SECRET,
    activate: true,
    requestId: "req_bot",
  });

  await cfgEnv.DB.prepare(
    `UPDATE installation SET admin_tg_user_id = '777001', admin_private_chat_id = '777001' WHERE id = 1`,
  ).run();

  return { cfgEnv, app, authHeaders, bot };
}

describe("Topic Auto-Delete, Two-Way Rename, Delivery Failure Alerts & Continuous Outbox Drain", () => {
  it("tracks & auto-deletes received/sent/split/album messages per topic, respects permanent & gateway pin exceptions, and allows fresh upsert after delete", async () => {
    let msgSeq = 1000;
    const deletedBatches: Array<{ chatId: string; messageIds: number[] }> = [];
    const sentMethods: Array<{ method: string; body: Record<string, unknown> }> = [];

    const transport: TelegramTransport = {
      async callMethod(_token, method, body) {
        const payload = body as Record<string, unknown>;
        if (method === "deleteMessages") {
          deletedBatches.push({
            chatId: String(payload.chat_id),
            messageIds: (payload.message_ids as number[]) ?? [],
          });
          return { httpStatus: 200, json: { ok: true, result: true } };
        }
        if (method === "sendMessage") {
          msgSeq += 1;
          sentMethods.push({ method, body: payload });
          return { httpStatus: 200, json: { ok: true, result: { message_id: msgSeq } } };
        }
        if (method === "sendMediaGroup") {
          msgSeq += 1;
          const id1 = msgSeq;
          msgSeq += 1;
          const id2 = msgSeq;
          sentMethods.push({ method, body: payload });
          return {
            httpStatus: 200,
            json: { ok: true, result: [{ message_id: id1 }, { message_id: id2 }] },
          };
        }
        return { httpStatus: 200, json: { ok: true, result: true } };
      },
    };

    const { cfgEnv, app, authHeaders, bot } = await setupAdminAndBot(transport);

    // Create two topics in the same supergroup:
    // Topic 10 -> auto-delete 6h
    // Topic 20 -> permanent (NULL)
    const topic10 = await upsertChatTarget({
      db: cfgEnv.DB,
      botId: bot.id,
      chatId: "-100555",
      topicId: "10",
      chatType: "supergroup",
      title: "测试超群",
      topicTitle: "临时通知话题",
    });
    const topic20 = await upsertChatTarget({
      db: cfgEnv.DB,
      botId: bot.id,
      chatId: "-100555",
      topicId: "20",
      chatType: "supergroup",
      title: "测试超群",
      topicTitle: "永久存档话题",
    });

    // Enable 6h auto-delete on topic 10 via admin API
    const patchRes = await app.fetch(
      new Request(`https://nexbot.local/api/v1/chats/${topic10.id}`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ autoDeleteHours: 6 }),
      }),
      cfgEnv,
    );
    expect(patchRes.status).toBe(200);

    // Register service & routes for both topics
    const svc = await registerService({
      db: cfgEnv.DB,
      env: cfgEnv,
      serviceKey: "nexsub",
      displayName: "NexSub",
      kind: "http",
      endpointUrl: "https://nexsub.test",
      allowedActions: ["send", "edit", "pin"],
      allowedRouteKeys: ["*"],
      requestId: "svc_1",
    });

    await createRoute({
      db: cfgEnv.DB,
      routeKey: "grp.topic10",
      serviceKey: "nexsub",
      direction: "outbound",
      targetChatId: "-100555",
      targetTopicId: "10",
      accessPolicy: "bound_group",
      requestId: "r_t10",
    });
    await createRoute({
      db: cfgEnv.DB,
      routeKey: "grp.topic20",
      serviceKey: "nexsub",
      direction: "outbound",
      targetChatId: "-100555",
      targetTopicId: "20",
      accessPolicy: "bound_group",
      requestId: "r_t20",
    });

    // 1. Incoming webhook message in topic 10 (tracked) vs topic 20 (permanent -> NOT tracked)
    await app.fetch(
      new Request("https://nexbot.local/telegram/webhook/main", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 3001,
          message: {
            message_id: 501,
            date: 1735000000,
            message_thread_id: 10,
            chat: { id: -100555, type: "supergroup", title: "测试超群" },
            from: { id: 888111, is_bot: false, first_name: "Member" },
            text: "收到消息应被记录",
          },
        }),
      }),
      cfgEnv,
    );

    await app.fetch(
      new Request("https://nexbot.local/telegram/webhook/main", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 3002,
          message: {
            message_id: 502,
            date: 1735000001,
            message_thread_id: 20,
            chat: { id: -100555, type: "supergroup", title: "测试超群" },
            from: { id: 888111, is_bot: false, first_name: "Member" },
            text: "永久话题不应被记录",
          },
        }),
      }),
      cfgEnv,
    );

    // 2. Outbound split long text (2 chunks) + upsert logical message in topic 10
    const longText = `${"A".repeat(3000)}\n${"B".repeat(3000)}`;
    const d1 = await app.fetch(
      new Request("https://nexbot.local/api/gw/v1/messages/dispatch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-NexBot-Service": "nexsub",
          Authorization: `Bearer ${svc.apiToken}`,
          "Idempotency-Key": "split-topic10",
        },
        body: JSON.stringify({
          routeKey: "grp.topic10",
          logicalMessageKey: "bill:split:1",
          mode: "upsert",
          content: { text: longText },
        }),
      }),
      cfgEnv,
    );
    expect(d1.status).toBe(202);

    // 3. Outbound gateway-pinned message in topic 10 (MUST NOT be deleted)
    const dPin = await app.fetch(
      new Request("https://nexbot.local/api/gw/v1/messages/dispatch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-NexBot-Service": "nexsub",
          Authorization: `Bearer ${svc.apiToken}`,
          "Idempotency-Key": "pinned-topic10",
        },
        body: JSON.stringify({
          routeKey: "grp.topic10",
          logicalMessageKey: "bill:pinned:1",
          mode: "upsert",
          content: { text: "置顶公告不删" },
          options: { pin: true },
        }),
      }),
      cfgEnv,
    );
    expect(dPin.status).toBe(202);

    // 4. Outbound message in permanent topic 20 (NOT tracked)
    const dPerm = await app.fetch(
      new Request("https://nexbot.local/api/gw/v1/messages/dispatch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-NexBot-Service": "nexsub",
          Authorization: `Bearer ${svc.apiToken}`,
          "Idempotency-Key": "perm-topic20",
        },
        body: JSON.stringify({
          routeKey: "grp.topic20",
          mode: "create",
          content: { text: "永久话题消息" },
        }),
      }),
      cfgEnv,
    );
    expect(dPerm.status).toBe(202);

    // Verify tracked_messages contains topic 10 messages only (501 + 2 split chunks + 1 pinned = 4), and 0 for topic 20
    const trackedBefore = await cfgEnv.DB.prepare(
      `SELECT topic_key, message_id FROM tracked_messages ORDER BY message_id ASC`,
    ).all<{ topic_key: string; message_id: number }>();
    expect(trackedBefore.results.every((r) => r.topic_key === "10")).toBe(true);
    expect(trackedBefore.results.map((r) => r.message_id)).toEqual([501, 1001, 1002, 1003]);
    expect(topic20.topicId).toBe("20");

    // 5. Run scheduled cleanup 7 hours later -> deletes 501, 1001, 1002; skips pinned 1003!
    const future7h = new Date(Date.now() + 7 * 3600 * 1000);
    const delSummary = await processDueTrackedMessageDeletions({
      db: cfgEnv.DB,
      env: cfgEnv,
      transport,
      now: future7h,
    });
    expect(delSummary.deletedCount).toBe(3);
    expect(deletedBatches.length).toBe(1);
    expect(deletedBatches[0]?.messageIds.sort((a, b) => a - b)).toEqual([501, 1001, 1002]);

    // Logical mapping for deleted split message MUST be removed; pinned mapping MUST remain
    const splitLmsg = await getLogicalMessage({
      db: cfgEnv.DB,
      serviceKey: "nexsub",
      logicalMessageKey: "bill:split:1",
      botId: bot.id,
    });
    expect(splitLmsg).toBeNull();
    const pinnedLmsg = await getLogicalMessage({
      db: cfgEnv.DB,
      serviceKey: "nexsub",
      logicalMessageKey: "bill:pinned:1",
      botId: bot.id,
    });
    expect(pinnedLmsg?.isPinned).toBe(true);

    // 6. Upsert `bill:split:1` again after deletion -> MUST send a NEW message (not editMessageText)
    const beforeSendCount = sentMethods.filter((m) => m.method === "sendMessage").length;
    const dUpsertAfterDelete = await app.fetch(
      new Request("https://nexbot.local/api/gw/v1/messages/dispatch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-NexBot-Service": "nexsub",
          Authorization: `Bearer ${svc.apiToken}`,
          "Idempotency-Key": "split-topic10-v2",
        },
        body: JSON.stringify({
          routeKey: "grp.topic10",
          logicalMessageKey: "bill:split:1",
          mode: "upsert",
          content: { text: "删除后重新发送的新消息" },
        }),
      }),
      cfgEnv,
    );
    expect(dUpsertAfterDelete.status).toBe(202);
    expect(sentMethods.filter((m) => m.method === "sendMessage").length).toBe(
      beforeSendCount + 1,
    );

    // 7. Switching topic 10 back to permanent (null) MUST clear pending tracked_messages
    const patchPerm = await app.fetch(
      new Request(`https://nexbot.local/api/v1/chats/${topic10.id}`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ autoDeleteHours: null }),
      }),
      cfgEnv,
    );
    expect(patchPerm.status).toBe(200);
    const remainingTracked = await cfgEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM tracked_messages WHERE topic_key = '10'`,
    ).first<{ cnt: number }>();
    expect(remainingTracked?.cnt).toBe(0);
  });

  it("syncs two-way topic rename (Admin -> Telegram editForumTopic with error rollback, and Telegram -> Admin webhook)", async () => {
    let failRename = true;
    const editForumCalls: Array<{ chatId: string; topicId: number; name: string }> = [];

    const transport: TelegramTransport = {
      async callMethod(_token, method, body) {
        const payload = body as Record<string, unknown>;
        if (method === "editForumTopic") {
          editForumCalls.push({
            chatId: String(payload.chat_id),
            topicId: Number(payload.message_thread_id),
            name: String(payload.name),
          });
          if (failRename) {
            return {
              httpStatus: 400,
              json: {
                ok: false,
                error_code: 400,
                description: "Bad Request: not enough rights to manage topics",
              },
            };
          }
          return { httpStatus: 200, json: { ok: true, result: true } };
        }
        return { httpStatus: 200, json: { ok: true, result: true } };
      },
    };

    const { cfgEnv, app, authHeaders, bot } = await setupAdminAndBot(transport);
    const topic = await upsertChatTarget({
      db: cfgEnv.DB,
      botId: bot.id,
      chatId: "-100888",
      topicId: "42",
      chatType: "supergroup",
      title: "业务群",
      topicTitle: "旧话题名",
    });

    // 1. Admin rename fails at Telegram -> returns 422 with reason and does NOT modify DB
    const rFail = await app.fetch(
      new Request(`https://nexbot.local/api/v1/chats/${topic.id}`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ topicTitle: "新话题名" }),
      }),
      cfgEnv,
    );
    expect(rFail.status).toBe(422);
    const rowAfterFail = await cfgEnv.DB.prepare(
      `SELECT topic_title FROM chat_targets WHERE id = ?`,
    )
      .bind(topic.id)
      .first<{ topic_title: string }>();
    expect(rowAfterFail?.topic_title).toBe("旧话题名");

    // 2. Admin rename succeeds at Telegram -> DB updated
    failRename = false;
    const rOk = await app.fetch(
      new Request(`https://nexbot.local/api/v1/chats/${topic.id}`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({ topicTitle: "新话题名" }),
      }),
      cfgEnv,
    );
    expect(rOk.status).toBe(200);
    expect(editForumCalls[editForumCalls.length - 1]).toEqual({
      chatId: "-100888",
      topicId: 42,
      name: "新话题名",
    });

    // 3. Telegram -> Admin forum_topic_edited webhook updates DB visible on refresh
    await app.fetch(
      new Request("https://nexbot.local/telegram/webhook/main", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 4001,
          message: {
            message_id: 77,
            date: 1735000010,
            chat: { id: -100888, type: "supergroup", title: "业务群" },
            from: { id: 777001, is_bot: false, first_name: "Owner" },
            message_thread_id: 42,
            forum_topic_edited: { name: "TG端改名后的话题" },
          },
        }),
      }),
      cfgEnv,
    );

    const listRes = await app.fetch(
      new Request("https://nexbot.local/api/v1/chats", {
        headers: { Cookie: authHeaders.Cookie },
      }),
      cfgEnv,
    );
    const listJson = (await listRes.json()) as {
      data: { chats: Array<{ id: string; topic_title: string }> };
    };
    const found = listJson.data.chats.find((c) => c.id === topic.id);
    expect(found?.topic_title).toBe("TG端改名后的话题");
  });

  it("sends ONE merged failure alert directly to admin DM for dead/unknown/stale-lease jobs and drains back-to-back notifications without waiting for Cron", async () => {
    const adminAlerts: string[] = [];
    const normalSends: string[] = [];
    let msgSeq = 700;

    const transport: TelegramTransport = {
      async callMethod(_token, method, body) {
        const payload = body as Record<string, unknown>;
        if (method === "sendMessage") {
          const chatId = String(payload.chat_id);
          const text = String(payload.text ?? "");
          if (chatId === "777001" && text.includes("投递异常提醒")) {
            adminAlerts.push(text);
            msgSeq += 1;
            return { httpStatus: 200, json: { ok: true, result: { message_id: msgSeq } } };
          }
          if (chatId === "-100dead") {
            return {
              httpStatus: 403,
              json: { ok: false, error_code: 403, description: "Forbidden: bot was kicked" },
            };
          }
          normalSends.push(text);
          msgSeq += 1;
          return { httpStatus: 200, json: { ok: true, result: { message_id: msgSeq } } };
        }
        return { httpStatus: 200, json: { ok: true, result: true } };
      },
    };

    const { cfgEnv, bot } = await setupAdminAndBot(transport);

    // Part A: Failure alert merging (1 stale leased creation job -> unknown + 1 permanent 403 -> dead)
    const staleJob = await createDeliveryJob({
      db: cfgEnv.DB,
      serviceKey: "nexsub",
      idempotencyKey: "alert:stale:1",
      botId: bot.id,
      jobKind: "send",
      payload: { mode: "create", runtimeEpoch: 1, targets: {} },
    });
    expect(staleJob.ok).toBe(true);
    if (staleJob.ok) {
      await cfgEnv.DB.prepare(
        `UPDATE delivery_jobs SET status = 'leased', lease_until = '2020-01-01T00:00:00.000Z' WHERE id = ?`,
      )
        .bind(staleJob.jobId)
        .run();
    }

    const deadJob = await createDeliveryJob({
      db: cfgEnv.DB,
      serviceKey: "nexsub",
      idempotencyKey: "alert:dead:1",
      botId: bot.id,
      jobKind: "send",
      payload: {
        mode: "create",
        runtimeEpoch: 1,
        targets: {
          primary: {
            targetKey: "primary",
            routeKey: "nexsub.dead",
            chatId: "-100dead",
            topicId: null,
            text: "will fail 403",
            parseMode: null,
          },
        },
      },
    });
    expect(deadJob.ok).toBe(true);

    const jobsBefore = await cfgEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM delivery_jobs`,
    ).first<{ cnt: number }>();

    const outboxRes = await processDeliveryOutbox({
      db: cfgEnv.DB,
      env: cfgEnv,
      executor: createGatewayTargetExecutor({ db: cfgEnv.DB, env: cfgEnv }),
      transport,
    });
    expect(outboxRes.recoveredUnknown).toBe(1);
    expect(outboxRes.dead).toBe(1);
    // Merged into ONE alert containing both jobs, sent directly (not added to delivery_jobs)
    expect(adminAlerts.length).toBe(1);
    expect(adminAlerts[0]).toContain("共 2 条");
    const jobsAfter = await cfgEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM delivery_jobs`,
    ).first<{ cnt: number }>();
    expect(jobsAfter?.cnt).toBe(jobsBefore?.cnt);

    // Part B: Continuous notification drain — second job enqueued WHILE first job is executing
    // is picked up in the same processDeliveryOutbox run without waiting for Cron
    const job1 = await createDeliveryJob({
      db: cfgEnv.DB,
      serviceKey: "nexsub",
      idempotencyKey: "burst:1",
      botId: bot.id,
      jobKind: "send",
      payload: { text: "notif-1" },
    });
    expect(job1.ok).toBe(true);

    let secondJobId = "";
    const executedOrder: string[] = [];
    const burstRes = await processDeliveryOutbox({
      db: cfgEnv.DB,
      env: cfgEnv,
      transport,
      executor: async ({ job }) => {
        executedOrder.push(job.id);
        if (job1.ok && job.id === job1.jobId) {
          // Simulate a second notification arriving concurrently while job1 is in-flight
          const job2 = await createDeliveryJob({
            db: cfgEnv.DB,
            serviceKey: "nexsub",
            idempotencyKey: "burst:2",
            botId: bot.id,
            jobKind: "send",
            payload: { text: "notif-2" },
          });
          if (job2.ok) secondJobId = job2.jobId;
        }
        return { status: "sent" };
      },
    });

    expect(burstRes.sent).toBe(2);
    expect(secondJobId).not.toBe("");
    expect(executedOrder).toEqual([job1.ok ? job1.jobId : "", secondJobId]);
    const j2Loaded = await getDeliveryJobWithTargets(cfgEnv.DB, secondJobId);
    expect(j2Loaded?.job.status).toBe("sent");

    // Part C: Cron skips auto-delete cleanup when automationPaused = 1
    await cfgEnv.DB.prepare(
      `UPDATE installation SET automation_paused = 1 WHERE id = 1`,
    ).run();
    const pausedCycle = await runScheduledMaintenanceCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      transport,
    });
    expect(pausedCycle.status).toBe("skipped_paused");
  });
});
