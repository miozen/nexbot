import type { InlineKeyboardMarkup, InputMediaPhoto } from "grammy/types";
import {
  shouldDegradeCaptionToSplit,
  splitTelegramTextSafe,
  TELEGRAM_TEXT_SAFE_LIMIT,
  validateMediaConstraints,
} from "../../domain/telegram/formatting";
import {
  getBotCachedFileId,
  loadMediaAssetWithBytes,
  setBotCachedFileId,
} from "../db/media";
import type { TelegramApiClient, TelegramCallOutcome } from "./client";

export type MediaDispatchResult =
  | {
      ok: true;
      primaryMessageId: string;
      chunkMessageIds: string[];
      mediaMessageId: string | null;
      renderMode: "text" | "photo" | "text_split" | "media_group" | "document" | "voice";
    }
  | {
      ok: false;
      outcome: Exclude<TelegramCallOutcome, "ok">;
      description: string;
      retryAfterSeconds?: number;
      partialMediaMessageId?: string | null;
    };

/**
 * Send a reusable/ephemeral photo asset with per-bot file_id cache and automatic
 * fallback to re-uploading source binary when file_id is invalid (e.g. after bot switch).
 */
export async function sendPhotoAssetWithFallback(params: {
  db: D1Database;
  client: TelegramApiClient;
  botId: string;
  serviceKey: string;
  mediaKey: string;
  chatId: string;
  topicId?: string | null;
  caption?: string;
  parseMode?: "HTML" | "MarkdownV2" | null;
  replyMarkup?: InlineKeyboardMarkup;
  replyToMessageId?: string | null;
  r2Bucket?: R2Bucket;
}): Promise<
  | { ok: true; messageId: string; fileId: string | null }
  | { ok: false; outcome: Exclude<TelegramCallOutcome, "ok">; description: string; retryAfterSeconds?: number }
> {
  const loaded = await loadMediaAssetWithBytes({
    db: params.db,
    serviceKey: params.serviceKey,
    mediaKey: params.mediaKey,
    r2Bucket: params.r2Bucket,
  });
  if (!loaded) {
    return { ok: false, outcome: "permanent", description: `媒体资产不存在：${params.mediaKey}` };
  }

  const check = validateMediaConstraints({
    kind: "photo",
    contentType: loaded.asset.contentType,
    byteSize: loaded.asset.byteSize,
  });
  if (!check.ok) {
    return { ok: false, outcome: "permanent", description: check.reason };
  }

  const cachedFileId = await getBotCachedFileId(params.db, loaded.asset.id, params.botId);
  if (cachedFileId) {
    const byId = await params.client.sendPhotoByFileId({
      chatId: params.chatId,
      topicId: params.topicId,
      fileId: cachedFileId,
      caption: params.caption,
      parseMode: params.parseMode,
      replyMarkup: params.replyMarkup,
      replyToMessageId: params.replyToMessageId,
    });
    if (byId.ok) {
      return { ok: true, messageId: String(byId.result.message_id), fileId: cachedFileId };
    }
    if (!byId.fileIdInvalid) {
      return {
        ok: false,
        outcome: byId.outcome,
        description: byId.description,
        retryAfterSeconds: byId.retryAfterSeconds,
      };
    }
    // file_id invalidated (e.g., rotated/switched bot): fall through to re-upload bytes
  }

  const byBytes = await params.client.sendPhotoByBytes({
    chatId: params.chatId,
    topicId: params.topicId,
    bytes: loaded.bytes,
    contentType: loaded.asset.contentType,
    filename: loaded.asset.filename,
    caption: params.caption,
    parseMode: params.parseMode,
    replyMarkup: params.replyMarkup,
    replyToMessageId: params.replyToMessageId,
  });

  if (!byBytes.ok) {
    return {
      ok: false,
      outcome: byBytes.outcome,
      description: byBytes.description,
      retryAfterSeconds: byBytes.retryAfterSeconds,
    };
  }

  const freshFileId =
    byBytes.result.photo?.[byBytes.result.photo.length - 1]?.file_id ?? null;
  if (freshFileId) {
    await setBotCachedFileId(params.db, loaded.asset.id, params.botId, freshFileId);
  }
  return { ok: true, messageId: String(byBytes.result.message_id), fileId: freshFileId };
}

/**
 * Unified message + media delivery supporting:
 * - long text line-safe splitting
 * - single photo with caption or degraded text_split + reply photo
 * - multi-photo album (sendMediaGroup) with caption or degraded album + reply text chunks
 *   (honoring `existingMediaMessageId` to avoid duplicating albums on retry)
 */
export async function dispatchRichTelegramMessage(params: {
  db: D1Database;
  client: TelegramApiClient;
  botId: string;
  serviceKey: string;
  chatId: string;
  topicId?: string | null;
  text: string;
  parseMode?: "HTML" | "MarkdownV2" | null;
  replyMarkup?: InlineKeyboardMarkup;
  replyToMessageId?: string | null;
  photoMediaKeys?: string[];
  photoFileIds?: string[];
  existingMediaMessageId?: string | null;
  onMediaSent?: (mediaMessageId: string) => Promise<void>;
  r2Bucket?: R2Bucket;
}): Promise<MediaDispatchResult> {
  const text = params.text ?? "";
  const mediaKeys = params.photoMediaKeys ?? [];
  const fileIds = params.photoFileIds ?? [];
  const hasSingleMediaKey = mediaKeys.length === 1 && fileIds.length === 0;
  const totalPhotos = mediaKeys.length + fileIds.length;

  // Case 1: Pure text (single or multi-chunk)
  if (totalPhotos === 0) {
    const chunks = splitTelegramTextSafe(text, TELEGRAM_TEXT_SAFE_LIMIT);
    const sentIds: string[] = [];
    let prevReply = params.replyToMessageId ?? null;

    for (let idx = 0; idx < chunks.length; idx += 1) {
      const isLast = idx === chunks.length - 1;
      const res = await params.client.sendMessage({
        chatId: params.chatId,
        topicId: params.topicId,
        text: chunks[idx] ?? "",
        parseMode: params.parseMode,
        replyMarkup: isLast ? params.replyMarkup : undefined,
        replyToMessageId: prevReply,
      });
      if (!res.ok) {
        return {
          ok: false,
          // If earlier chunks already went out, outcome is ambiguous -> unknown
          outcome: sentIds.length > 0 ? "unknown" : res.outcome,
          description: res.description,
          retryAfterSeconds: res.retryAfterSeconds,
        };
      }
      const msgId = String(res.result.message_id);
      sentIds.push(msgId);
      prevReply = msgId;
    }

    return {
      ok: true,
      primaryMessageId: sentIds[sentIds.length - 1] ?? "",
      chunkMessageIds: sentIds,
      mediaMessageId: null,
      renderMode: sentIds.length > 1 ? "text_split" : "text",
    };
  }

  // Case 2: Single photo via managed mediaKey (supports cross-bot fallback)
  if (hasSingleMediaKey) {
    const mediaKey = mediaKeys[0]!;
    if (!shouldDegradeCaptionToSplit(text)) {
      const res = await sendPhotoAssetWithFallback({
        db: params.db,
        client: params.client,
        botId: params.botId,
        serviceKey: params.serviceKey,
        mediaKey,
        chatId: params.chatId,
        topicId: params.topicId,
        caption: text || undefined,
        parseMode: params.parseMode,
        replyMarkup: params.replyMarkup,
        replyToMessageId: params.replyToMessageId,
        r2Bucket: params.r2Bucket,
      });
      if (!res.ok) return res;
      return {
        ok: true,
        primaryMessageId: res.messageId,
        chunkMessageIds: [res.messageId],
        mediaMessageId: res.messageId,
        renderMode: "photo",
      };
    }

    // Long caption degraded: send text chunks first, then reply with photo
    const chunks = splitTelegramTextSafe(text, TELEGRAM_TEXT_SAFE_LIMIT);
    const sentIds: string[] = [];
    let prevReply = params.replyToMessageId ?? null;
    for (let idx = 0; idx < chunks.length; idx += 1) {
      const isLast = idx === chunks.length - 1;
      const res = await params.client.sendMessage({
        chatId: params.chatId,
        topicId: params.topicId,
        text: chunks[idx] ?? "",
        parseMode: params.parseMode,
        replyMarkup: isLast ? params.replyMarkup : undefined,
        replyToMessageId: prevReply,
      });
      if (!res.ok) {
        return {
          ok: false,
          outcome: sentIds.length > 0 ? "unknown" : res.outcome,
          description: res.description,
          retryAfterSeconds: res.retryAfterSeconds,
        };
      }
      const msgId = String(res.result.message_id);
      sentIds.push(msgId);
      prevReply = msgId;
    }

    const photoRes = await sendPhotoAssetWithFallback({
      db: params.db,
      client: params.client,
      botId: params.botId,
      serviceKey: params.serviceKey,
      mediaKey,
      chatId: params.chatId,
      topicId: params.topicId,
      replyToMessageId: sentIds[sentIds.length - 1] ?? null,
      r2Bucket: params.r2Bucket,
    });
    if (!photoRes.ok) {
      return {
        ok: false,
        outcome: "unknown",
        description: `正文已发送，但附图发送失败：${photoRes.description}`,
      };
    }

    return {
      ok: true,
      primaryMessageId: sentIds[sentIds.length - 1] ?? "",
      chunkMessageIds: sentIds,
      mediaMessageId: photoRes.messageId,
      renderMode: "text_split",
    };
  }

  // Case 3: Single or Multi-photo album via fileIds (e.g. channel sync / media group)
  if (fileIds.length === 0) {
    return {
      ok: false,
      outcome: "permanent",
      description: "单次派发仅支持 1 张托管图片（mediaKey），多图相册请使用 photoFileIds。",
    };
  }

  if (!shouldDegradeCaptionToSplit(text)) {
    if (fileIds.length === 1) {
      const res = await params.client.sendPhotoByFileId({
        chatId: params.chatId,
        topicId: params.topicId,
        fileId: fileIds[0]!,
        caption: text || undefined,
        parseMode: params.parseMode,
        replyMarkup: params.replyMarkup,
        replyToMessageId: params.replyToMessageId,
      });
      if (!res.ok) return res;
      const msgId = String(res.result.message_id);
      return {
        ok: true,
        primaryMessageId: msgId,
        chunkMessageIds: [msgId],
        mediaMessageId: msgId,
        renderMode: "photo",
      };
    }

    const media: InputMediaPhoto[] = fileIds.slice(0, 10).map((fid, idx) => ({
      type: "photo",
      media: fid,
      ...(idx === 0 && text
        ? {
            caption: text,
            ...(params.parseMode !== null
              ? { parse_mode: params.parseMode ?? "HTML" }
              : {}),
          }
        : {}),
    }));
    const res = await params.client.sendMediaGroup({
      chatId: params.chatId,
      topicId: params.topicId,
      media,
      replyToMessageId: params.replyToMessageId,
    });
    if (!res.ok) return res;
    const firstId = String(res.result[0]?.message_id ?? "");
    return {
      ok: true,
      primaryMessageId: firstId,
      chunkMessageIds: res.result.map((m) => String(m.message_id)),
      mediaMessageId: firstId,
      renderMode: "media_group",
    };
  }

  // Case 4: Album + long text -> send album first (unless already sent on earlier attempt), then reply text chunks
  let mediaMessageId = params.existingMediaMessageId ?? null;
  if (!mediaMessageId) {
    if (fileIds.length === 1) {
      const pRes = await params.client.sendPhotoByFileId({
        chatId: params.chatId,
        topicId: params.topicId,
        fileId: fileIds[0]!,
        replyToMessageId: params.replyToMessageId,
      });
      if (!pRes.ok) return pRes;
      mediaMessageId = String(pRes.result.message_id);
    } else {
      const media: InputMediaPhoto[] = fileIds.slice(0, 10).map((fid) => ({
        type: "photo",
        media: fid,
      }));
      const gRes = await params.client.sendMediaGroup({
        chatId: params.chatId,
        topicId: params.topicId,
        media,
        replyToMessageId: params.replyToMessageId,
      });
      if (!gRes.ok) return gRes;
      mediaMessageId = String(gRes.result[0]?.message_id ?? "");
    }
    if (mediaMessageId && params.onMediaSent) {
      await params.onMediaSent(mediaMessageId);
    }
  }

  const chunks = splitTelegramTextSafe(text, TELEGRAM_TEXT_SAFE_LIMIT);
  const sentIds: string[] = [];
  let prevReply = mediaMessageId;
  for (let idx = 0; idx < chunks.length; idx += 1) {
    const isLast = idx === chunks.length - 1;
    const tRes = await params.client.sendMessage({
      chatId: params.chatId,
      topicId: params.topicId,
      text: chunks[idx] ?? "",
      parseMode: params.parseMode,
      replyMarkup: isLast ? params.replyMarkup : undefined,
      replyToMessageId: prevReply,
    });
    if (!tRes.ok) {
      return {
        ok: false,
        outcome: sentIds.length > 0 ? "unknown" : tRes.outcome,
        description: tRes.description,
        retryAfterSeconds: tRes.retryAfterSeconds,
        partialMediaMessageId: mediaMessageId,
      };
    }
    const msgId = String(tRes.result.message_id);
    sentIds.push(msgId);
    prevReply = msgId;
  }

  return {
    ok: true,
    primaryMessageId: sentIds[sentIds.length - 1] ?? mediaMessageId,
    chunkMessageIds: sentIds,
    mediaMessageId,
    renderMode: "media_group",
  };
}
