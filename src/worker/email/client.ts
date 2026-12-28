import type { WorkerBindings } from "../env";

export interface EmailSendPayload {
  from: string;
  to: string;
  subject: string;
  text: string;
}

export type EmailSendResult =
  | { ok: true; messageId: string }
  | {
      ok: false;
      outcome: "retryable" | "permanent" | "unknown" | "unconfigured";
      description: string;
    };

export type EmailTransport = (payload: EmailSendPayload) => Promise<EmailSendResult>;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function encodeUtf8Base64(input: string): string {
  return bytesToBase64(new TextEncoder().encode(input));
}

function wrapBase64Lines(b64: string, lineLength = 76): string {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += lineLength) {
    lines.push(b64.slice(i, i + lineLength));
  }
  return lines.join("\r\n");
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

function encodeRfc2047Subject(subject: string): string {
  const clean = sanitizeHeaderValue(subject);
  if (/^[\x20-\x7E]*$/.test(clean)) {
    return clean;
  }
  return `=?UTF-8?B?${encodeUtf8Base64(clean)}?=`;
}

export function isValidEmailAddress(addr: string): boolean {
  const trimmed = addr.trim();
  if (!trimmed || trimmed.length > 254) return false;
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(trimmed);
}

/**
 * Construct a minimal RFC 5322 + MIME UTF-8 plain-text email without external Node dependencies.
 */
export function buildRawMimeEmail(params: {
  from: string;
  to: string;
  subject: string;
  text: string;
  messageId: string;
  date?: Date;
}): string {
  const fromAddr = sanitizeHeaderValue(params.from);
  const toAddr = sanitizeHeaderValue(params.to);
  const dateHeader = (params.date ?? new Date()).toUTCString();
  const bodyBase64 = wrapBase64Lines(encodeUtf8Base64(params.text));

  const headers = [
    `From: NexBot <${fromAddr}>`,
    `To: <${toAddr}>`,
    `Subject: ${encodeRfc2047Subject(params.subject)}`,
    `Date: ${dateHeader}`,
    `Message-ID: <${params.messageId}>`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
  ];

  return `${headers.join("\r\n")}\r\n\r\n${bodyBase64}\r\n`;
}

export function classifyEmailError(err: unknown): {
  outcome: "retryable" | "permanent" | "unknown";
  description: string;
} {
  const msg = err instanceof Error ? err.message : String(err || "Email send failed");
  const lower = msg.toLowerCase();
  if (
    lower.includes("not allowed") ||
    lower.includes("not verified") ||
    lower.includes("invalid") ||
    lower.includes("e_recipient") ||
    lower.includes("e_sender") ||
    lower.includes("bad address") ||
    lower.includes("rejected") ||
    /\b55[0-4]\b/.test(lower)
  ) {
    return { outcome: "permanent", description: msg };
  }
  if (
    lower.includes("rate limit") ||
    lower.includes("too many") ||
    lower.includes("temporarily unavailable") ||
    lower.includes("try again") ||
    /\b(421|429|450|451|452)\b/.test(lower)
  ) {
    return { outcome: "retryable", description: msg };
  }
  // Ambiguous / timeout / network errors on a creation-type email send must not blind-retry
  return { outcome: "unknown", description: msg };
}

/**
 * Send an email via Cloudflare Workers native `send_email` binding (or injected test transport).
 */
export async function sendCloudflareEmail(params: {
  env: WorkerBindings;
  payload: EmailSendPayload;
  transport?: EmailTransport;
}): Promise<EmailSendResult> {
  const from = params.payload.from.trim();
  const to = params.payload.to.trim();
  const subject = params.payload.subject.trim() || "NexBot 通知";
  const text = params.payload.text;

  if (!isValidEmailAddress(from) || !isValidEmailAddress(to)) {
    return {
      ok: false,
      outcome: "permanent",
      description: "发件人或收件人邮箱格式无效。",
    };
  }

  if (params.transport) {
    return params.transport({ from, to, subject, text });
  }

  const binding = params.env.SEND_EMAIL;
  if (!binding || typeof binding.send !== "function") {
    return {
      ok: false,
      outcome: "unconfigured",
      description: "未绑定 Cloudflare SEND_EMAIL 服务，已跳过邮件发送。",
    };
  }

  const domainPart = from.split("@")[1] || "nexbot.local";
  const messageId = `nexbot.${crypto.randomUUID().slice(0, 12)}@${domainPart}`;
  const rawMime = buildRawMimeEmail({
    from,
    to,
    subject,
    text,
    messageId,
  });

  try {
    const cfEmail = await import("cloudflare:email");
    const emailMessage = new cfEmail.EmailMessage(from, to, rawMime);
    await binding.send(emailMessage);
    return { ok: true, messageId };
  } catch (err) {
    const classified = classifyEmailError(err);
    return {
      ok: false,
      outcome: classified.outcome,
      description: classified.description,
    };
  }
}
