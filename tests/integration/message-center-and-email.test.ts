import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { ApiSuccess } from "../../src/shared/api";
import { registerBot } from "../../src/worker/db/bots";
import {
  buildPrivateContactConversationKey,
  checkAndSendUnrepliedReminders,
  cleanupExpiredMessages,
  recordMessage,
  upsertConversation,
} from "../../src/worker/db/messages";
import { createDeliveryJob } from "../../src/worker/db/outbox";
import { createRoute } from "../../src/worker/db/routes";
import { registerService } from "../../src/worker/db/services";
import type { EmailSendPayload, EmailTransport } from "../../src/worker/email/client";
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
const BOOTSTRAP_SECRET = "synthetic-bootstrap-secret-123456";
const ADMIN_PASS = "SyntheticOwnerPass!2026";
const BOT_TOKEN = "111222333:AAFakeMainBotTokenForMsgCenterTests0001";
const WEBHOOK_SECRET = "webhook-secret-msg-center-test-001";

afterEach(async () => {
  await reset();
});

async function setupAuthenticatedAdmin(app: ReturnType<typeof createApp>, cfgEnv: TestEnv) {
  const setupResp = await app.fetch(
    new Request("https://nexbot.local/api/v1/auth/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        bootstrapSecret: BOOTSTRAP_SECRET,
        password: ADMIN_PASS,
      }),
    }),
    cfgEnv,
  );
  expect(setupResp.status).toBe(200);
  const cookie = (setupResp.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const setupJson = (await setupResp.json()) as ApiSuccess<{ csrfToken: string }>;
  return { cookie, csrfToken: setupJson.data.csrfToken };
}

describe("Unified Message Center, Multi-Channel Email & Unreplied Reminders", () => {
  it("migrates cleanly from v9 to v10 when nb_sync_jobs and delivery_targets already have rows", async () => {
    const pre10 = testEnv.TEST_MIGRATIONS.filter(
      (m) => !m.name.startsWith("0010_") && !m.name.startsWith("0011_"),
    );
    const m10Plus = testEnv.TEST_MIGRATIONS.filter(
      (m) => m.name.startsWith("0010_") || m.name.startsWith("0011_"),
    );
    expect(m10Plus.length).toBe(2);

    await applyD1Migrations(testEnv.DB, pre10);
    const nowIso = new Date().toISOString();
    await testEnv.DB.batch([
      testEnv.DB
        .prepare(
          `INSERT INTO bots (id, bot_key, display_name, role, status, created_at, updated_at)
           VALUES ('bot_1', 'main', 'Main', 'primary', 'active', ?, ?)`,
        )
        .bind(nowIso, nowIso),
      testEnv.DB
        .prepare(
          `INSERT INTO delivery_jobs (id, service_key, idempotency_key, request_hash, bot_id, job_kind, status, attempts, max_attempts, next_attempt_at, payload_json, created_at, updated_at)
           VALUES ('job_1', 'nexbridge_builtin', 'idem_1', 'hash_1', 'bot_1', 'multi_target', 'sent', 1, 5, ?, '{}', ?, ?)`,
        )
        .bind(nowIso, nowIso, nowIso),
      testEnv.DB
        .prepare(
          `INSERT INTO delivery_targets (id, job_id, target_key, target_type, status, attempts, external_ref_json, updated_at)
           VALUES ('dtg_1', 'job_1', 'memos', 'memos', 'sent', 1, '{}', ?)`,
        )
        .bind(nowIso),
      testEnv.DB
        .prepare(
          `INSERT INTO nb_sync_sessions (session_id, bot_id, chat_id, actor_tg_user_id, source_message_id, content, expires_at, created_at, updated_at)
           VALUES ('sess_1', 'bot_1', '90001', '90001', '10', 'hello', ?, ?, ?)`,
        )
        .bind(nowIso, nowIso, nowIso),
      testEnv.DB
        .prepare(
          `INSERT INTO nb_sync_jobs (id, session_id, delivery_job_id, visibility, selected_tags_json, result_chat_id, result_message_id, created_at)
           VALUES ('nbj_1', 'sess_1', 'job_1', 'PUBLIC', '[]', '90001', '11', ?)`,
        )
        .bind(nowIso),
    ]);

    await applyD1Migrations(testEnv.DB, m10Plus);

    const [jobRow, targetRow, nbRow] = await Promise.all([
      testEnv.DB.prepare(`SELECT id, bot_id FROM delivery_jobs WHERE id = 'job_1'`).first(),
      testEnv.DB.prepare(`SELECT id, target_type FROM delivery_targets WHERE id = 'dtg_1'`).first(),
      testEnv.DB.prepare(`SELECT id, delivery_job_id FROM nb_sync_jobs WHERE id = 'nbj_1'`).first(),
    ]);
    expect(jobRow).toEqual({ id: "job_1", bot_id: "bot_1" });
    expect(targetRow).toEqual({ id: "dtg_1", target_type: "memos" });
    expect(nbRow).toEqual({ id: "nbj_1", delivery_job_id: "job_1" });
  });

  it("dispatches pure Email without Telegram bot, isolates Telegram/Email failures, and sends Email failure fallback", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const cfgEnv: TestEnv = {
      ...testEnv,
      APP_ENV: "test",
      APP_VERSION: "0.1.0",
      EXPECTED_SCHEMA_VERSION: "11",
      NEXBOT_CREDENTIALS_KEY: CRED_KEY,
      ADMIN_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET,
    };

    const sentEmails: EmailSendPayload[] = [];
    const emailTransport: EmailTransport = async (payload) => {
      sentEmails.push(payload);
      return { ok: true, messageId: `em_${sentEmails.length}` };
    };

    const tgTransport: TelegramTransport = {
      async callMethod(_token, method) {
        if (method === "sendMessage") {
          return {
            httpStatus: 400,
            json: {
              ok: false,
              error_code: 400,
              description: "Bad Request: chat not found",
            },
          };
        }
        return { httpStatus: 200, json: { ok: true, result: { message_id: 1 } } };
      },
    };

    const app = createApp({ transport: tgTransport, emailTransport });
    const { cookie, csrfToken } = await setupAuthenticatedAdmin(app, cfgEnv);

    // Configure Email settings via Admin API
    const patchRes = await app.fetch(
      new Request("https://nexbot.local/api/v1/settings", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({
          emailEnabled: true,
          emailFrom: "nexbot@example.com",
          emailTo: "owner@example.com",
          failureAlertEmailEnabled: true,
        }),
      }),
      cfgEnv,
    );
    expect(patchRes.status).toBe(200);

    // Register external service
    const svc = await registerService({
      db: cfgEnv.DB,
      env: cfgEnv,
      serviceKey: "nexsub",
      displayName: "NexSub",
      kind: "http",
      endpointUrl: "https://nexsub.example.com",
      allowedActions: ["send"],
      allowedRouteKeys: ["nexsub.*"],
      requestId: "req_svc",
    });

    // 1) Pure Email dispatch WITHOUT any Telegram bot configured!
    const emailOnlyResp = await app.fetch(
      new Request("https://nexbot.local/api/gw/v1/messages/dispatch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-NexBot-Service": "nexsub",
          Authorization: `Bearer ${svc.apiToken}`,
          "Idempotency-Key": "pure-email-001",
        },
        body: JSON.stringify({
          email: {
            subject: "账单提醒",
            text: "您的服务将于明日到期。",
          },
        }),
      }),
      cfgEnv,
    );
    expect(emailOnlyResp.status).toBe(202);
    const emailOnlyData = (await emailOnlyResp.json()) as ApiSuccess<{ jobId: string }>;
    expect(sentEmails.length).toBe(1);
    expect(sentEmails[0]!.to).toBe("owner@example.com");
    expect(sentEmails[0]!.subject).toBe("账单提醒");

    const jobRow = await cfgEnv.DB.prepare(`SELECT bot_id, status FROM delivery_jobs WHERE id = ?`)
      .bind(emailOnlyData.data.jobId)
      .first<{ bot_id: string | null; status: string }>();
    expect(jobRow?.bot_id).toBeNull();
    expect(jobRow?.status).toBe("sent");

    // 2) Dual Telegram + Email dispatch: Telegram fails, Email succeeds independently -> job 'partial' + Email failure fallback
    await registerBot({
      db: cfgEnv.DB,
      env: cfgEnv,
      botKey: "main",
      displayName: "Main Bot",
      role: "primary",
      botToken: BOT_TOKEN,
      webhookSecret: WEBHOOK_SECRET,
      activate: true,
      requestId: "req_bot",
    });
    await createRoute({
      db: cfgEnv.DB,
      routeKey: "nexsub.notify",
      serviceKey: "nexsub",
      direction: "outbound",
      targetChatId: "-100999",
      targetTopicId: null,
      accessPolicy: "admin_only",
      requestId: "req_route",
    });

    const dualResp = await app.fetch(
      new Request("https://nexbot.local/api/gw/v1/messages/dispatch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-NexBot-Service": "nexsub",
          Authorization: `Bearer ${svc.apiToken}`,
          "Idempotency-Key": "dual-channel-001",
        },
        body: JSON.stringify({
          routeKey: "nexsub.notify",
          content: { text: "双渠道通知正文" },
          email: { subject: "双渠道通知" },
        }),
      }),
      cfgEnv,
    );
    expect(dualResp.status).toBe(202);
    const dualData = (await dualResp.json()) as ApiSuccess<{ jobId: string }>;

    const dualJob = await cfgEnv.DB.prepare(`SELECT status FROM delivery_jobs WHERE id = ?`)
      .bind(dualData.data.jobId)
      .first<{ status: string }>();
    expect(dualJob?.status).toBe("partial");

    const targets = await cfgEnv.DB.prepare(
      `SELECT target_type, status FROM delivery_targets WHERE job_id = ? ORDER BY target_type ASC`,
    )
      .bind(dualData.data.jobId)
      .all<{ target_type: string; status: string }>();
    expect(targets.results).toEqual([
      { target_type: "email", status: "sent" },
      { target_type: "telegram_chat", status: "failed" },
    ]);

    // Email #2 is the dual-channel target, Email #3 is the failure fallback alert
    expect(sentEmails.length).toBe(3);
    expect(sentEmails[2]!.subject).toContain("投递异常提醒");
  });

  it("enforces admin auth on Web Message Center, syncs visitor <-> Web replies to admin topic, and protects pinned/in-flight messages on 90-day cleanup", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const cfgEnv: TestEnv = {
      ...testEnv,
      APP_ENV: "test",
      APP_VERSION: "0.1.0",
      EXPECTED_SCHEMA_VERSION: "11",
      NEXBOT_CREDENTIALS_KEY: CRED_KEY,
      ADMIN_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET,
    };

    const tgSent: Array<{ chatId: string; topicId?: string | number; text?: string }> = [];
    let nextMsgId = 500;
    const tgTransport: TelegramTransport = {
      async callMethod(_token, method, body) {
        const rec = body instanceof FormData ? {} : body;
        if (method === "createForumTopic") {
          return {
            httpStatus: 200,
            json: { ok: true, result: { message_thread_id: 777 } },
          };
        }
        if (method === "sendMessage") {
          nextMsgId += 1;
          tgSent.push({
            chatId: String(rec.chat_id ?? ""),
            topicId: rec.message_thread_id as string | number | undefined,
            text: typeof rec.text === "string" ? rec.text : undefined,
          });
          return {
            httpStatus: 200,
            json: { ok: true, result: { message_id: nextMsgId } },
          };
        }
        return { httpStatus: 200, json: { ok: true, result: true } };
      },
    };

    const app = createApp({ transport: tgTransport });

    // Unauthenticated access MUST be rejected
    const unauthRes = await app.fetch(
      new Request("https://nexbot.local/api/v1/conversations"),
      cfgEnv,
    );
    expect(unauthRes.status).toBe(401);

    const { cookie, csrfToken } = await setupAuthenticatedAdmin(app, cfgEnv);
    const bot = await registerBot({
      db: cfgEnv.DB,
      env: cfgEnv,
      botKey: "main",
      displayName: "Main Bot",
      role: "primary",
      botToken: BOT_TOKEN,
      webhookSecret: WEBHOOK_SECRET,
      activate: true,
      requestId: "req_bot",
    });

    // Bind admin chat
    await cfgEnv.DB.prepare(
      `UPDATE installation SET admin_tg_user_id = '90001', admin_private_chat_id = '90001' WHERE id = 1`,
    ).run();

    // Visitor sends a private message via Webhook
    const whRes = await app.fetch(
      new Request("https://nexbot.local/telegram/webhook/main", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-telegram-bot-api-secret-token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 10001,
          message: {
            message_id: 42,
            date: Math.floor(Date.now() / 1000),
            chat: { id: 88801, type: "private" },
            from: { id: 88801, is_bot: false, first_name: "Alice", username: "alice_tg" },
            text: "你好，请问如何续费？",
          },
        }),
      }),
      cfgEnv,
    );
    expect(whRes.status).toBe(200);

    // Admin fetches conversations from Web Message Center
    const convRes = await app.fetch(
      new Request("https://nexbot.local/api/v1/conversations?q=续费", {
        headers: { Cookie: cookie },
      }),
      cfgEnv,
    );
    expect(convRes.status).toBe(200);
    const convJson = (await convRes.json()) as ApiSuccess<{
      conversations: Array<{ id: string; title: string; isUnreplied: boolean }>;
    }>;
    expect(convJson.data.conversations.length).toBe(1);
    const conv = convJson.data.conversations[0]!;
    expect(conv.title).toBe("Alice");
    expect(conv.isUnreplied).toBe(true);

    // Admin replies directly from Web Message Center
    tgSent.length = 0;
    const replyRes = await app.fetch(
      new Request(`https://nexbot.local/api/v1/conversations/${conv.id}/reply`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ text: "您好，请直接发账单号给我。" }),
      }),
      cfgEnv,
    );
    expect(replyRes.status).toBe(200);

    // Verify reply was sent to visitor AND mirrored to admin Telegram topic
    expect(tgSent.some((s) => s.chatId === "88801" && s.text === "您好，请直接发账单号给我。")).toBe(true);
    expect(
      tgSent.some(
        (s) =>
          s.chatId === "90001" &&
          String(s.topicId) === "777" &&
          s.text?.includes("[Web 回复]"),
      ),
    ).toBe(true);

    // Verify conversation is now marked replied
    const msgRes = await app.fetch(
      new Request(`https://nexbot.local/api/v1/conversations/${conv.id}/messages`, {
        headers: { Cookie: cookie },
      }),
      cfgEnv,
    );
    const msgJson = (await msgRes.json()) as ApiSuccess<{
      conversation: { isUnreplied: boolean };
      messages: Array<{ id: string; sourceChannel: string; delivery: { status: string } | null }>;
    }>;
    expect(msgJson.data.conversation.isUnreplied).toBe(false);
    expect(msgJson.data.messages.length).toBe(2);
    expect(msgJson.data.messages[1]!.sourceChannel).toBe("web");
    expect(msgJson.data.messages[1]!.delivery?.status).toBe("sent");

    // Pin first message for long-term retention
    const firstMsgId = msgJson.data.messages[0]!.id;
    const pinRes = await app.fetch(
      new Request(`https://nexbot.local/api/v1/messages/${firstMsgId}/retention`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ pinned: true }),
      }),
      cfgEnv,
    );
    expect(pinRes.status).toBe(200);

    // Create an old message backed by an unfinished ('retry') delivery job
    const oldDate = new Date(Date.now() - 120 * 24 * 3600 * 1000).toISOString();
    const pendingJob = await createDeliveryJob({
      db: cfgEnv.DB,
      serviceKey: "web_console",
      idempotencyKey: "inflight-msg-001",
      botId: bot.id,
      jobKind: "send",
      payload: {},
    });
    expect(pendingJob.ok).toBe(true);
    const inflightMsgId = await recordMessage({
      db: cfgEnv.DB,
      conversationId: conv.id,
      direction: "outbound",
      sourceChannel: "web",
      senderType: "admin",
      senderName: "Admin",
      bodyText: "未完成投递的老消息",
      deliveryJobId: pendingJob.ok ? pendingJob.jobId : null,
      nowIso: oldDate,
    });

    // Backdate all messages to 120 days ago:
    // 1) Default conversation retentionDays is NULL (permanent) -> cleanup deletes 0 messages
    await cfgEnv.DB.prepare(`UPDATE messages SET created_at = ?`).bind(oldDate).run();
    const deletedPermanent = await cleanupExpiredMessages({
      db: cfgEnv.DB,
      limit: 50,
    });
    expect(deletedPermanent).toBe(0);

    // 2) Set per-conversation retention to 90 days via Admin API -> cleans old unpinned completed message ONLY
    const setConvRetRes = await app.fetch(
      new Request(`https://nexbot.local/api/v1/conversations/${conv.id}/retention`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          "X-CSRF-Token": csrfToken,
        },
        body: JSON.stringify({ retentionDays: 90 }),
      }),
      cfgEnv,
    );
    expect(setConvRetRes.status).toBe(200);

    const deleted = await cleanupExpiredMessages({
      db: cfgEnv.DB,
      limit: 50,
    });

    // Only the 1 unpinned, completed message should be deleted; pinned + in-flight MUST remain
    expect(deleted).toBe(1);
    const remaining = await cfgEnv.DB.prepare(`SELECT id FROM messages ORDER BY id ASC`).all<{
      id: string;
    }>();
    const remainingIds = remaining.results.map((r) => r.id);
    expect(remainingIds).toContain(firstMsgId);
    expect(remainingIds).toContain(inflightMsgId);
    expect(remainingIds.length).toBe(2);
  });

  it("merges overdue unreplied private messages into one Email reminder, avoids duplicates, and degrades safely when unconfigured", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const cfgEnv: TestEnv = {
      ...testEnv,
      APP_ENV: "test",
      APP_VERSION: "0.1.0",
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
      webhookSecret: WEBHOOK_SECRET,
      activate: true,
      requestId: "req_bot",
    });

    const now = new Date("2026-12-27T12:00:00.000Z");
    const twentyMinAgo = new Date(now.getTime() - 20 * 60 * 1000).toISOString();

    const c1 = await upsertConversation({
      db: cfgEnv.DB,
      botId: bot.id,
      channelType: "telegram_private",
      conversationKey: buildPrivateContactConversationKey(bot.id, "7001"),
      peerUserId: "7001",
      peerUsername: "bob",
      title: "Bob",
      nowIso: twentyMinAgo,
    });
    await recordMessage({
      db: cfgEnv.DB,
      conversationId: c1,
      direction: "inbound",
      sourceChannel: "telegram",
      senderType: "visitor",
      senderId: "7001",
      senderName: "Bob",
      bodyText: "请问在吗？",
      marksUnrepliedInbound: true,
      nowIso: twentyMinAgo,
    });

    const c2 = await upsertConversation({
      db: cfgEnv.DB,
      botId: bot.id,
      channelType: "telegram_private",
      conversationKey: buildPrivateContactConversationKey(bot.id, "7002"),
      peerUserId: "7002",
      title: "Carol",
      nowIso: twentyMinAgo,
    });
    await recordMessage({
      db: cfgEnv.DB,
      conversationId: c2,
      direction: "inbound",
      sourceChannel: "telegram",
      senderType: "visitor",
      senderId: "7002",
      senderName: "Carol",
      bodyText: "想咨询一下服务。",
      marksUnrepliedInbound: true,
      nowIso: twentyMinAgo,
    });

    const sentEmails: EmailSendPayload[] = [];
    const emailTransport: EmailTransport = async (payload) => {
      sentEmails.push(payload);
      return { ok: true, messageId: `rem_${sentEmails.length}` };
    };

    // 1) Disabled by default -> sends nothing
    const disabledRes = await checkAndSendUnrepliedReminders({
      db: cfgEnv.DB,
      env: cfgEnv,
      emailTransport,
      now,
    });
    expect(disabledRes.emailSent).toBe(false);
    expect(disabledRes.skippedReason).toBe("reminder_disabled");

    // 2) Enable reminder & email -> sends ONE merged email for both Bob & Carol
    await cfgEnv.DB.prepare(
      `UPDATE system_settings
       SET email_enabled = 1,
           email_from = 'nexbot@example.com',
           email_to = 'owner@example.com',
           unreplied_remind_enabled = 1,
           unreplied_remind_minutes = 15
       WHERE id = 1`,
    ).run();

    const firstRes = await checkAndSendUnrepliedReminders({
      db: cfgEnv.DB,
      env: cfgEnv,
      emailTransport,
      now,
    });
    expect(firstRes.emailSent).toBe(true);
    expect(firstRes.remindedConversations).toBe(2);
    expect(sentEmails.length).toBe(1);
    expect(sentEmails[0]!.text).toContain("Bob (@bob)");
    expect(sentEmails[0]!.text).toContain("Carol");
    expect(sentEmails[0]!.text).toContain("请问在吗？");

    // 3) Second run in same unreplied round -> NO duplicate email
    const secondRes = await checkAndSendUnrepliedReminders({
      db: cfgEnv.DB,
      env: cfgEnv,
      emailTransport,
      now: new Date(now.getTime() + 5 * 60 * 1000),
    });
    expect(secondRes.emailSent).toBe(false);
    expect(sentEmails.length).toBe(1);
  });
});
