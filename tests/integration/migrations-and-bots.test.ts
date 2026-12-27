import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { ApiSuccess, HealthStatusData } from "../../src/shared/api";
import {
  getActiveBot,
  listBots,
  registerBot,
  resolveBotCredentialsById,
  setBotStatus,
} from "../../src/worker/db/bots";
import type { WorkerBindings } from "../../src/worker/env";
import { createApp } from "../../src/worker/http/app";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;
const CRED_KEY = "synthetic-nexbot-credentials-key-32-chars-minimum";
const TOKEN_MAIN = "111222333:AAFakeMainBotTokenForIntegrationTests01";
const TOKEN_BACKUP = "444555666:AAFakeBackupBotTokenForIntegration0002";

afterEach(async () => {
  await reset();
});

describe("NB-02 Integration: D1 Migrations, Health Check & Multi-Bot Credential Isolation", () => {
  it("applies D1 migrations cleanly, reports healthy schema, and enforces single active bot with encrypted secrets", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const configuredEnv: TestEnv = {
      ...testEnv,
      APP_ENV: "test",
      APP_VERSION: "0.1.0",
      EXPECTED_SCHEMA_VERSION: "10",
      NEXBOT_CREDENTIALS_KEY: CRED_KEY,
    };

    const app = createApp();
    const healthResp = await app.fetch(
      new Request("https://nexbot.local/api/v1/health"),
      configuredEnv,
    );
    expect(healthResp.status).toBe(200);
    const healthJson = (await healthResp.json()) as ApiSuccess<HealthStatusData>;
    expect(healthJson.ok).toBe(true);
    expect(healthJson.data.checks.schema).toBe("compatible");
    expect(healthJson.data.checks.schemaVersion).toBe(10);

    // Register primary active bot and backup standby bot
    const mainBot = await registerBot({
      db: configuredEnv.DB,
      env: configuredEnv,
      botKey: "main",
      displayName: "NexBot Primary",
      role: "primary",
      botToken: TOKEN_MAIN,
      webhookSecret: "main-webhook-secret-synthetic-001",
      activate: true,
      requestId: "req_1",
    });
    const backupBot = await registerBot({
      db: configuredEnv.DB,
      env: configuredEnv,
      botKey: "backup",
      displayName: "NexBot Backup",
      role: "backup",
      botToken: TOKEN_BACKUP,
      webhookSecret: "backup-webhook-secret-synthetic-002",
      activate: false,
      requestId: "req_2",
    });

    expect(mainBot.status).toBe("active");
    expect(backupBot.status).toBe("standby");
    expect(mainBot.botTokenHint).toBe("111222…ts01");

    // Verify raw D1 bot_secrets table NEVER stores plaintext tokens or secrets
    const rawSecrets = await configuredEnv.DB.prepare(
      `SELECT bot_token_enc, webhook_secret_enc FROM bot_secrets`,
    ).all<{ bot_token_enc: string; webhook_secret_enc: string }>();
    expect(rawSecrets.results.length).toBe(2);
    for (const row of rawSecrets.results) {
      expect(row.bot_token_enc.startsWith("v2:")).toBe(true);
      expect(row.bot_token_enc).not.toContain(TOKEN_MAIN);
      expect(row.bot_token_enc).not.toContain(TOKEN_BACKUP);
      expect(row.webhook_secret_enc).not.toContain("main-webhook-secret");
    }

    // Verify per-bot credential isolation
    const mainCreds = await resolveBotCredentialsById(configuredEnv.DB, configuredEnv, mainBot.id);
    const backupCreds = await resolveBotCredentialsById(configuredEnv.DB, configuredEnv, backupBot.id);
    expect(mainCreds?.botToken).toBe(TOKEN_MAIN);
    expect(backupCreds?.botToken).toBe(TOKEN_BACKUP);
    expect(mainCreds?.webhookSecret).not.toBe(backupCreds?.webhookSecret);

    // Activating backup bot atomically demotes previous active bot to standby
    await setBotStatus({
      db: configuredEnv.DB,
      botId: backupBot.id,
      status: "active",
      requestId: "req_3",
    });
    const active = await getActiveBot(configuredEnv.DB);
    expect(active?.id).toBe(backupBot.id);

    const allBots = await listBots(configuredEnv.DB);
    expect(allBots.filter((b) => b.status === "active").length).toBe(1);
    expect(allBots.find((b) => b.id === mainBot.id)?.status).toBe("standby");
  });
});
