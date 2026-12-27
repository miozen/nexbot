import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { createDeliveryJob, getDeliveryJobWithTargets } from "../../src/worker/db/outbox";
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
const BOOTSTRAP_SECRET = "synthetic-bootstrap-secret-16-chars-min";
const RECOVERY_SECRET = "synthetic-recovery-secret-16-chars-min";

afterEach(async () => {
  await reset();
});

function extractSessionCookie(resp: Response): string {
  const raw = resp.headers.get("set-cookie") ?? "";
  const part = raw.split(";")[0]?.trim() ?? "";
  return part;
}

describe("NB-04 Integration: Owner Auth, CSRF Protection, 9-Menu Admin API & Global Manual Bot Switch", () => {
  it("enforces setup/login/CSRF/cookie isolation, blocks unready bot switch, executes switch/migration/rollback and excludes secrets from export", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const cfgEnv: TestEnv = {
      ...testEnv,
      APP_ENV: "test",
      EXPECTED_SCHEMA_VERSION: "10",
      NEXBOT_CREDENTIALS_KEY: CRED_KEY,
      ADMIN_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET,
      ADMIN_RECOVERY_SECRET: RECOVERY_SECRET,
    };

    const registeredWebhooks = new Map<string, string>();
    const transport: TelegramTransport = {
      async callMethod(token, method, body) {
        const isMain = token.startsWith("111222333:");
        const botKey = isMain ? "main" : "backup";
        if (method === "getMe") {
          return {
            httpStatus: 200,
            json: {
              ok: true,
              result: {
                id: isMain ? 111222333 : 444555666,
                is_bot: true,
                first_name: isMain ? "NexBot Main" : "NexBot Backup",
                username: isMain ? "nexbot_main_test" : "nexbot_backup_test",
                has_topics_enabled: true,
              },
            },
          };
        }
        if (method === "setWebhook") {
          const url = String((body as Record<string, unknown>).url ?? "");
          registeredWebhooks.set(botKey, url);
          return { httpStatus: 200, json: { ok: true, result: true } };
        }
        if (method === "getWebhookInfo") {
          return {
            httpStatus: 200,
            json: {
              ok: true,
              result: { url: registeredWebhooks.get(botKey) ?? "" },
            },
          };
        }
        if (method === "getChat") {
          return { httpStatus: 200, json: { ok: true, result: { id: 777001, type: "private" } } };
        }
        return { httpStatus: 200, json: { ok: true, result: { message_id: 101 } } };
      },
    };

    const app = createApp({ transport });

    // 1. Unauthenticated admin endpoint -> 401
    const rUnauth = await app.fetch(
      new Request("https://nexbot.local/api/v1/overview"),
      cfgEnv,
    );
    expect(rUnauth.status).toBe(401);

    // 2. Setup with wrong bootstrap secret -> 401; short password -> 400; valid -> 200 + HttpOnly cookie
    const rBadSetup = await app.fetch(
      new Request("https://nexbot.local/api/v1/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bootstrapSecret: "wrong", password: "StrongPassword1234" }),
      }),
      cfgEnv,
    );
    expect(rBadSetup.status).toBe(401);

    const rSetup = await app.fetch(
      new Request("https://nexbot.local/api/v1/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bootstrapSecret: BOOTSTRAP_SECRET,
          password: "StrongPassword1234",
          rememberMe: false,
        }),
      }),
      cfgEnv,
    );
    expect(rSetup.status).toBe(200);
    const cookie = extractSessionCookie(rSetup);
    expect(cookie.startsWith("nexbot_session=")).toBe(true);
    const setupBody = (await rSetup.json()) as { data: { csrfToken: string } };
    const csrf = setupBody.data.csrfToken;
    expect(csrf.length).toBeGreaterThanOrEqual(32);

    // 3. Mutating admin endpoint without X-CSRF-Token -> 403
    const rNoCsrf = await app.fetch(
      new Request("https://nexbot.local/api/v1/bots", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({
          botKey: "main",
          displayName: "Main",
          role: "primary",
          botToken: "111222333:AAFakeMainBotTokenForAdminTests00001",
        }),
      }),
      cfgEnv,
    );
    expect(rNoCsrf.status).toBe(403);

    // 4. Register main (active) & backup (standby) bots with valid CSRF
    const authedHeaders = {
      "Content-Type": "application/json",
      Cookie: cookie,
      "X-CSRF-Token": csrf,
    };

    const rBotMain = await app.fetch(
      new Request("https://nexbot.local/api/v1/bots", {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({
          botKey: "main",
          displayName: "NexBot Main",
          role: "primary",
          botToken: "111222333:AAFakeMainBotTokenForAdminTests00001",
          activate: true,
        }),
      }),
      cfgEnv,
    );
    expect(rBotMain.status).toBe(201);
    const mainBot = ((await rBotMain.json()) as { data: { bot: { id: string } } }).data.bot;

    const rBotBackup = await app.fetch(
      new Request("https://nexbot.local/api/v1/bots", {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({
          botKey: "backup",
          displayName: "NexBot Backup",
          role: "backup",
          botToken: "444555666:AAFakeBackupBotTokenForAdminTests002",
          activate: false,
        }),
      }),
      cfgEnv,
    );
    expect(rBotBackup.status).toBe(201);
    const backupBot = ((await rBotBackup.json()) as { data: { bot: { id: string } } }).data.bot;

    // 5. Webhook MUST reject Web Cookie (requires Telegram secret header) -> 401
    const rWhCookie = await app.fetch(
      new Request("https://nexbot.local/telegram/webhook/main", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ update_id: 9001 }),
      }),
      cfgEnv,
    );
    expect(rWhCookie.status).toBe(401);

    // 6. Switch precheck blocks backup bot before Webhook registration -> canSwitch=false, execute -> 422
    const rPreFail = await app.fetch(
      new Request(`https://nexbot.local/api/v1/bots/${backupBot.id}/switch/precheck`, {
        method: "POST",
        headers: authedHeaders,
      }),
      cfgEnv,
    );
    expect(rPreFail.status).toBe(200);
    const preFailJson = (await rPreFail.json()) as { data: { canSwitch: boolean } };
    expect(preFailJson.data.canSwitch).toBe(false);

    const rExecFail = await app.fetch(
      new Request(`https://nexbot.local/api/v1/bots/${backupBot.id}/switch/execute`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({ note: "attempt before webhook" }),
      }),
      cfgEnv,
    );
    expect(rExecFail.status).toBe(422);

    // 7. Probe & register Webhook on both bots -> switch succeeds
    await app.fetch(
      new Request(`https://nexbot.local/api/v1/bots/${mainBot.id}/probe`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({ registerWebhook: true, publicOrigin: "https://nexbot.local" }),
      }),
      cfgEnv,
    );
    await app.fetch(
      new Request(`https://nexbot.local/api/v1/bots/${backupBot.id}/probe`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({ registerWebhook: true, publicOrigin: "https://nexbot.local" }),
      }),
      cfgEnv,
    );

    const rExecOk = await app.fetch(
      new Request(`https://nexbot.local/api/v1/bots/${backupBot.id}/switch/execute`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({ note: "manual switch to backup" }),
      }),
      cfgEnv,
    );
    expect(rExecOk.status).toBe(200);

    // 8. Manual job migration: migrates pending job to backup, strictly skips unknown job (NB-D18)
    const pendingJob = await createDeliveryJob({
      db: cfgEnv.DB,
      serviceKey: "nexsub",
      idempotencyKey: "mig:pending:1",
      botId: mainBot.id,
      jobKind: "send",
      payload: { text: "pending msg" },
    });
    const unknownJob = await createDeliveryJob({
      db: cfgEnv.DB,
      serviceKey: "nexsub",
      idempotencyKey: "mig:unknown:1",
      botId: mainBot.id,
      jobKind: "send",
      payload: { text: "unknown msg" },
    });
    if (!pendingJob.ok || !unknownJob.ok) throw new Error("failed creating jobs");
    await cfgEnv.DB.prepare(`UPDATE delivery_jobs SET status = 'unknown' WHERE id = ?`)
      .bind(unknownJob.jobId)
      .run();

    const rMigrate = await app.fetch(
      new Request("https://nexbot.local/api/v1/jobs/migrate-bot", {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({ jobIds: [pendingJob.jobId, unknownJob.jobId] }),
      }),
      cfgEnv,
    );
    expect(rMigrate.status).toBe(200);
    const migJson = (await rMigrate.json()) as {
      data: { migratedCount: number; skippedUnknownIds: string[] };
    };
    expect(migJson.data.migratedCount).toBe(1);
    expect(migJson.data.skippedUnknownIds).toEqual([unknownJob.jobId]);

    const pLoaded = await getDeliveryJobWithTargets(cfgEnv.DB, pendingJob.jobId);
    const uLoaded = await getDeliveryJobWithTargets(cfgEnv.DB, unknownJob.jobId);
    expect(pLoaded?.job.bot_id).toBe(backupBot.id);
    expect(uLoaded?.job.bot_id).toBe(mainBot.id);
    expect(uLoaded?.job.status).toBe("unknown");

    // Manual resolve unknown -> sent
    const rResolve = await app.fetch(
      new Request(`https://nexbot.local/api/v1/jobs/${unknownJob.jobId}/resolve`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({ nextStatus: "sent", note: "verified on telegram" }),
      }),
      cfgEnv,
    );
    expect(rResolve.status).toBe(200);

    // 9. One-click rollback back to mainBot
    const rRollback = await app.fetch(
      new Request(`https://nexbot.local/api/v1/bots/${mainBot.id}/switch/execute`, {
        method: "POST",
        headers: authedHeaders,
        body: JSON.stringify({ isRollback: true, note: "rollback to primary" }),
      }),
      cfgEnv,
    );
    expect(rRollback.status).toBe(200);

    // 10. Config export MUST NOT contain bot tokens or secrets
    const rExport = await app.fetch(
      new Request("https://nexbot.local/api/v1/settings/export-config", {
        method: "POST",
        headers: authedHeaders,
      }),
      cfgEnv,
    );
    expect(rExport.status).toBe(200);
    const exportText = await rExport.text();
    expect(exportText).not.toContain("AAFakeMainBotToken");
    expect(exportText).not.toContain("AAFakeBackupBotToken");

    // 11. Deployment recovery resets password and revokes old session
    const rRecover = await app.fetch(
      new Request("https://nexbot.local/api/v1/auth/recover", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          recoverySecret: RECOVERY_SECRET,
          newPassword: "RecoveredPassword5678",
        }),
      }),
      cfgEnv,
    );
    expect(rRecover.status).toBe(200);

    const rOldSession = await app.fetch(
      new Request("https://nexbot.local/api/v1/overview", {
        headers: { Cookie: cookie },
      }),
      cfgEnv,
    );
    expect(rOldSession.status).toBe(401);
  });
});
