import { describe, expect, it } from "vitest";
import {
  decryptCredential,
  encryptCredential,
  maskSecretHint,
  sanitizeSensitiveMessage,
  timingSafeEqualStrings,
} from "../../src/domain/auth/crypto";
import {
  computeRetryBackoffSeconds,
  escapeTelegramHtml,
  shouldDegradeCaptionToSplit,
  splitTelegramTextSafe,
  validateMediaConstraints,
} from "../../src/domain/telegram/formatting";
import { isLegalJobStatusTransition } from "../../src/worker/db/outbox";
import {
  TelegramApiClient,
  type TelegramTransport,
} from "../../src/worker/telegram/client";

const SYNTHETIC_KEY = "synthetic-credentials-key-32-chars-minimum-1234";
const SYNTHETIC_TOKEN = "999888777:AAFakeSyntheticBotTokenForUnitTests0001";

describe("NB-02 Unit: Crypto, Sanitization, Formatting & State Transitions", () => {
  it("encrypts and decrypts credentials with AES-GCM and rejects short keys or wrong keys", async () => {
    await expect(encryptCredential("too-short", SYNTHETIC_TOKEN)).rejects.toThrow();

    const enc = await encryptCredential(SYNTHETIC_KEY, SYNTHETIC_TOKEN);
    expect(enc.startsWith("v2:")).toBe(true);
    expect(enc).not.toContain(SYNTHETIC_TOKEN);

    const dec = await decryptCredential(SYNTHETIC_KEY, enc);
    expect(dec).toBe(SYNTHETIC_TOKEN);

    const wrong = await decryptCredential(
      "different-synthetic-key-at-least-32-characters",
      enc,
    );
    expect(wrong).toBeNull();
    expect(maskSecretHint(SYNTHETIC_TOKEN)).toBe("999888…0001");
    expect(await timingSafeEqualStrings("abc", "abc")).toBe(true);
    expect(await timingSafeEqualStrings("abc", "abd")).toBe(false);
  });

  it("redacts bot tokens and bearer secrets from error messages", () => {
    const raw = `Fetch failed for https://api.telegram.org/bot${SYNTHETIC_TOKEN}/sendMessage with Bearer super-secret-jwt`;
    const clean = sanitizeSensitiveMessage(raw, [SYNTHETIC_TOKEN]);
    expect(clean).not.toContain(SYNTHETIC_TOKEN);
    expect(clean).not.toContain("super-secret-jwt");
    expect(clean).toContain("Bearer [REDACTED]");
  });

  it("splits long text without truncating lines and validates media constraints", () => {
    expect(escapeTelegramHtml("<b>&\"'</b>")).toBe("&lt;b&gt;&amp;&quot;&#39;&lt;/b&gt;");
    const lines = Array.from({ length: 40 }, (_, i) => `Line ${i + 1}: 1234567890`);
    const full = lines.join("\n");
    const chunks = splitTelegramTextSafe(full, 200);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.join("\n")).toBe(full);

    expect(shouldDegradeCaptionToSplit("a".repeat(950))).toBe(false);
    expect(shouldDegradeCaptionToSplit("a".repeat(951))).toBe(true);

    expect(validateMediaConstraints({ kind: "photo", contentType: "image/png", byteSize: 1024 }).ok).toBe(true);
    expect(validateMediaConstraints({ kind: "photo", contentType: "application/pdf", byteSize: 1024 }).ok).toBe(false);
    expect(validateMediaConstraints({ kind: "photo", contentType: "image/jpeg", byteSize: 11 * 1024 * 1024 }).ok).toBe(false);
    expect(validateMediaConstraints({ kind: "document", contentType: "application/octet-stream", byteSize: 16 * 1024 * 1024 }).ok).toBe(false);
  });

  it("honors Telegram retry_after in backoff and enforces legal job status transitions", () => {
    expect(computeRetryBackoffSeconds(1)).toBe(60);
    expect(computeRetryBackoffSeconds(1, 120)).toBe(120);
    expect(computeRetryBackoffSeconds(3, 10)).toBe(600);

    expect(isLegalJobStatusTransition("unknown", "sent")).toBe(true);
    expect(isLegalJobStatusTransition("unknown", "retry")).toBe(true);
    expect(isLegalJobStatusTransition("unknown", "cancelled")).toBe(true);
    expect(isLegalJobStatusTransition("unknown", "leased")).toBe(false);
    expect(isLegalJobStatusTransition("sent", "retry")).toBe(false);
  });
});

describe("NB-02 Unit: TelegramApiClient Four-State Outcome Classification", () => {
  it("classifies creation timeout/5xx as unknown, edit 5xx as retryable, 429 as retryable with retry_after, and edit not-modified as ok", async () => {
    const scenarioQueue: Array<Awaited<ReturnType<TelegramTransport["callMethod"]>>> = [
      { httpStatus: 0, json: null, networkError: `timeout calling bot${SYNTHETIC_TOKEN}` },
      { httpStatus: 502, json: { ok: false, error_code: 502, description: "Bad Gateway" } },
      { httpStatus: 502, json: { ok: false, error_code: 502, description: "Bad Gateway" } },
      {
        httpStatus: 429,
        json: {
          ok: false,
          error_code: 429,
          description: "Too Many Requests: retry after 45",
          parameters: { retry_after: 45 },
        },
      },
      {
        httpStatus: 400,
        json: { ok: false, error_code: 400, description: "Bad Request: message is not modified" },
      },
      {
        httpStatus: 400,
        json: { ok: false, error_code: 400, description: "Bad Request: wrong file identifier/HTTP URL specified" },
      },
    ];

    const transport: TelegramTransport = {
      async callMethod() {
        const next = scenarioQueue.shift();
        if (!next) throw new Error("Unexpected call");
        return next;
      },
    };

    const client = new TelegramApiClient({ botToken: SYNTHETIC_TOKEN, transport });

    // 1. Creation send network timeout -> unknown (and token redacted!)
    const r1 = await client.sendMessage({ chatId: "100", text: "hi" });
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.outcome).toBe("unknown");
      expect(r1.description).not.toContain(SYNTHETIC_TOKEN);
    }

    // 2. Creation send 502 -> unknown
    const r2 = await client.sendPhotoByFileId({ chatId: "100", fileId: "f1" });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.outcome).toBe("unknown");

    // 3. Idempotent edit 502 -> retryable
    const r3 = await client.editMessageText({ chatId: "100", messageId: "1", text: "hi" });
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.outcome).toBe("retryable");

    // 4. 429 -> retryable + retryAfterSeconds
    const r4 = await client.sendMessage({ chatId: "100", text: "hi" });
    expect(r4.ok).toBe(false);
    if (!r4.ok) {
      expect(r4.outcome).toBe("retryable");
      expect(r4.retryAfterSeconds).toBe(45);
    }

    // 5. editMessageText "message is not modified" -> ok
    const r5 = await client.editMessageText({ chatId: "100", messageId: "1", text: "hi" });
    expect(r5.ok).toBe(true);

    // 6. wrong file_id -> permanent + fileIdInvalid=true
    const r6 = await client.sendPhotoByFileId({ chatId: "100", fileId: "bad_fid" });
    expect(r6.ok).toBe(false);
    if (!r6.ok) {
      expect(r6.outcome).toBe("permanent");
      expect(r6.fileIdInvalid).toBe(true);
    }
  });

  it("automatically falls back to plain text once when Telegram rejects HTML entities (e.g. '<3级')", async () => {
    const seenPayloads: Array<Record<string, unknown>> = [];
    const transport: TelegramTransport = {
      async callMethod(_token, _method, body) {
        const payload = body as Record<string, unknown>;
        seenPayloads.push({ ...payload });
        if (payload.parse_mode === "HTML") {
          return {
            httpStatus: 400,
            json: {
              ok: false,
              error_code: 400,
              description: "Bad Request: can't parse entities: Unsupported start tag \"3级\" at byte offset 10",
            },
          };
        }
        return {
          httpStatus: 200,
          json: { ok: true, result: { message_id: 777 } },
        };
      },
    };

    const client = new TelegramApiClient({ botToken: SYNTHETIC_TOKEN, transport });
    const res = await client.sendMessage({
      chatId: "100",
      text: "风力 <3级（微风），无降水预报。",
    });

    expect(res.ok).toBe(true);
    expect(seenPayloads.length).toBe(2);
    expect(seenPayloads[0]?.parse_mode).toBe("HTML");
    expect(seenPayloads[1]?.parse_mode).toBeUndefined();
    expect(seenPayloads[1]?.text).toBe("风力 <3级（微风），无降水预报。");
  });
});
