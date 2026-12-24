export const TELEGRAM_TEXT_MAX_LIMIT = 4096;
export const TELEGRAM_TEXT_SAFE_LIMIT = 3800;
export const TELEGRAM_CAPTION_MAX_LIMIT = 1024;
export const TELEGRAM_CAPTION_SAFE_LIMIT = 950;

export const TELEGRAM_PHOTO_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
export const TELEGRAM_DOCUMENT_MAX_BYTES = 15 * 1024 * 1024; // 15 MB Worker-safe cap (Telegram upload limit 50 MB)
export const TELEGRAM_DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024; // 20 MB Telegram getFile limit

export const OUTBOX_DEFAULT_MAX_ATTEMPTS = 5;
const BACKOFF_SCHEDULE_SECONDS = [60, 180, 600, 1800, 3600] as const;

export const ALLOWED_PHOTO_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
]);

export const ALLOWED_VOICE_MIME_TYPES = new Set([
  "audio/ogg",
  "audio/opus",
  "audio/mpeg",
  "audio/mp4",
]);

export function escapeTelegramHtml(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Split overly long text on newline boundaries (falling back to spaces then hard cut)
 * without silently truncating content.
 */
export function splitTelegramTextSafe(
  text: string,
  maxLength: number = TELEGRAM_TEXT_SAFE_LIMIT,
): string[] {
  const source = String(text ?? "");
  if (source.length <= maxLength) {
    return [source];
  }

  const chunks: string[] = [];
  const lines = source.split("\n");
  let current = "";

  for (const line of lines) {
    const candidate = current.length === 0 ? line : `${current}\n${line}`;
    if (candidate.length <= maxLength) {
      current = candidate;
      continue;
    }

    if (current.length > 0) {
      chunks.push(current);
      current = "";
    }

    if (line.length <= maxLength) {
      current = line;
    } else {
      let remaining = line;
      while (remaining.length > maxLength) {
        const slice = remaining.slice(0, maxLength);
        const spaceAt = slice.lastIndexOf(" ");
        const splitAt = spaceAt >= Math.floor(maxLength * 0.5) ? spaceAt : maxLength;
        const piece = remaining.slice(0, splitAt).trimEnd();
        chunks.push(piece || remaining.slice(0, maxLength));
        remaining = remaining.slice(piece ? splitAt : maxLength).trimStart();
      }
      if (remaining.length > 0) {
        current = remaining;
      }
    }
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks.length > 0 ? chunks : [source];
}

export function shouldDegradeCaptionToSplit(
  caption: string,
  safeLimit: number = TELEGRAM_CAPTION_SAFE_LIMIT,
): boolean {
  return caption.length > safeLimit;
}

export function validateMediaConstraints(params: {
  kind: "photo" | "document" | "voice";
  contentType: string;
  byteSize: number;
}): { ok: true } | { ok: false; reason: string } {
  if (!Number.isFinite(params.byteSize) || params.byteSize <= 0) {
    return { ok: false, reason: "媒体文件大小无效。" };
  }

  const mime = params.contentType.split(";")[0]?.trim().toLowerCase() ?? "";

  if (params.kind === "photo") {
    if (!ALLOWED_PHOTO_MIME_TYPES.has(mime)) {
      return { ok: false, reason: `不支持的图片 MIME 类型：${mime || "unknown"}` };
    }
    if (params.byteSize > TELEGRAM_PHOTO_MAX_BYTES) {
      return { ok: false, reason: "图片大小超过 10 MB 上限。" };
    }
    return { ok: true };
  }

  if (params.kind === "voice") {
    if (mime && !ALLOWED_VOICE_MIME_TYPES.has(mime)) {
      return { ok: false, reason: `不支持的语音 MIME 类型：${mime}` };
    }
    if (params.byteSize > TELEGRAM_DOCUMENT_MAX_BYTES) {
      return { ok: false, reason: "语音文件大小超过 15 MB 上限。" };
    }
    return { ok: true };
  }

  if (params.byteSize > TELEGRAM_DOCUMENT_MAX_BYTES) {
    return { ok: false, reason: "文档大小超过 15 MB 网关安全上限。" };
  }
  return { ok: true };
}

/**
 * Compute retry delay honoring Telegram's `retry_after` parameter.
 */
export function computeRetryBackoffSeconds(
  attemptsAfterFailure: number,
  retryAfterSeconds?: number | null,
): number {
  const idx = Math.max(
    0,
    Math.min(attemptsAfterFailure - 1, BACKOFF_SCHEDULE_SECONDS.length - 1),
  );
  const base = BACKOFF_SCHEDULE_SECONDS[idx] ?? 3600;
  const telegramWait =
    retryAfterSeconds && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
      ? Math.ceil(retryAfterSeconds)
      : 0;
  return Math.max(base, telegramWait);
}
