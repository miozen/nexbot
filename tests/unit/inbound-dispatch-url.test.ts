import { describe, expect, it } from "vitest";
import type { BotSummary, NormalizedInboundEvent } from "../../src/shared/api";
import type { ServiceRecord } from "../../src/worker/db/services";
import type { WorkerBindings } from "../../src/worker/env";
import { dispatchInboundEventToService } from "../../src/worker/gateway/dispatcher";

function makeEvent(): NormalizedInboundEvent {
  return {
    botId: "bot_1",
    botKey: "main",
    updateId: 1001,
    eventType: "message",
    occurredAt: "2026-12-29T15:00:00.000Z",
    chat: {
      chatId: "969033768",
      chatType: "private",
      title: null,
      topicId: "829484",
    },
    actor: {
      tgUserId: "969033768",
      tgUsername: "owner",
      tgDisplayName: "Owner",
      isBot: false,
    },
    message: {
      messageId: "55",
      replyToMessageId: null,
      text: "8000",
      command: null,
      commandArgs: "",
      mediaGroupId: null,
      media: [],
      migrateToChatId: null,
      migrateFromChatId: null,
    },
    callback: null,
  };
}

function makeBot(): BotSummary {
  return {
    id: "bot_1",
    botKey: "main",
    displayName: "NexBot",
    role: "primary",
    tgBotId: "123456",
    tgUsername: "nexbot_test",
    hasTopicsEnabled: true,
    webhookUrl: "https://nexbot.example/webhook/main",
    webhookVerifiedAt: "2026-12-29T00:00:00.000Z",
    status: "active",
    botTokenHint: "1234...abcd",
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
  };
}

function makeService(overrides: Partial<ServiceRecord>): ServiceRecord {
  return {
    id: "svc_1",
    serviceKey: "nexpos",
    displayName: "NexPOS",
    kind: "http",
    bindingName: null,
    endpointUrl: "https://nexpos.miozen.uk/api/v1/nexbot",
    apiTokenHash: "hash",
    callbackSecretEnc: null,
    allowedActions: ["send", "callback_handle"],
    allowedRouteKeys: ["*"],
    isEnabled: true,
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
    ...overrides,
  };
}

const stubDb = {
  prepare: () => ({
    bind: () => ({
      first: async () => null,
    }),
  }),
} as unknown as D1Database;

describe("dispatchInboundEventToService unified /api/v1/nexbot/inbound URL", () => {
  it("appends /inbound for standard /api/v1/nexbot HTTP endpoint", async () => {
    const calledUrls: string[] = [];
    const res = await dispatchInboundEventToService({
      db: stubDb,
      env: {} as WorkerBindings,
      service: makeService({ endpointUrl: "https://nexpos.miozen.uk/api/v1/nexbot/" }),
      bot: makeBot(),
      route: null,
      event: makeEvent(),
      eventId: "evt_http_1",
      isAdmin: true,
      serviceFetch: async (input) => {
        calledUrls.push(String(input));
        return Response.json({ ok: true });
      },
    });

    expect(res.ok).toBe(true);
    expect(calledUrls).toEqual(["https://nexpos.miozen.uk/api/v1/nexbot/inbound"]);
  });

  it("does not double-append /inbound when HTTP endpoint already ends with /inbound", async () => {
    const calledUrls: string[] = [];
    const res = await dispatchInboundEventToService({
      db: stubDb,
      env: {} as WorkerBindings,
      service: makeService({
        endpointUrl: "https://nexpos.miozen.uk/api/v1/nexbot/inbound/",
      }),
      bot: makeBot(),
      route: null,
      event: makeEvent(),
      eventId: "evt_http_2",
      isAdmin: true,
      serviceFetch: async (input) => {
        calledUrls.push(String(input));
        return Response.json({ ok: true });
      },
    });

    expect(res.ok).toBe(true);
    expect(calledUrls).toEqual(["https://nexpos.miozen.uk/api/v1/nexbot/inbound"]);
  });

  it("uses /api/v1/nexbot/inbound for Cloudflare Service Binding", async () => {
    const calledUrls: string[] = [];
    const envWithBinding = {
      NEXPOS_SERVICE: {
        fetch: async (input: RequestInfo | URL) => {
          calledUrls.push(String(input));
          return Response.json({ ok: true });
        },
      },
    } as unknown as WorkerBindings;

    const res = await dispatchInboundEventToService({
      db: stubDb,
      env: envWithBinding,
      service: makeService({
        kind: "service_binding",
        bindingName: "NEXPOS_SERVICE",
        endpointUrl: null,
      }),
      bot: makeBot(),
      route: null,
      event: makeEvent(),
      eventId: "evt_sb_1",
      isAdmin: true,
    });

    expect(res.ok).toBe(true);
    expect(calledUrls).toEqual(["https://service.internal/api/v1/nexbot/inbound"]);
  });
});
