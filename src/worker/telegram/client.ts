import type {
  Chat,
  ChatMember,
  File as TelegramFile,
  InlineKeyboardMarkup,
  InputMediaPhoto,
  Message,
  User,
  WebhookInfo,
} from "grammy/types";
import { sanitizeSensitiveMessage } from "../../domain/auth/crypto";
import { TELEGRAM_DOWNLOAD_MAX_BYTES } from "../../domain/telegram/formatting";

export type TelegramCallOutcome = "ok" | "retryable" | "permanent" | "unknown";

export type TelegramApiResponse<T> =
  | { ok: true; result: T }
  | {
      ok: false;
      outcome: Exclude<TelegramCallOutcome, "ok">;
      errorCode?: number;
      description: string;
      retryAfterSeconds?: number;
      fileIdInvalid?: boolean;
    };

export interface TelegramTransport {
  callMethod(
    botToken: string,
    method: string,
    body: Record<string, unknown> | FormData,
    baseUrl?: string,
  ): Promise<{
    httpStatus: number;
    json: {
      ok?: boolean;
      result?: unknown;
      error_code?: number;
      description?: string;
      parameters?: { retry_after?: number };
    } | null;
    networkError?: string;
  }>;
  downloadFile?(
    botToken: string,
    filePath: string,
    baseUrl?: string,
  ): Promise<{
    httpStatus: number;
    contentType: string;
    body: ReadableStream<Uint8Array> | null;
    contentLength?: number | null;
    networkError?: string;
  }>;
}

const DEFAULT_API_BASE = "https://api.telegram.org";
const DEFAULT_TIMEOUT_MS = 8000;

export const defaultTelegramTransport: TelegramTransport = {
  async callMethod(botToken, method, body, baseUrl = DEFAULT_API_BASE) {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    const url = `${cleanBase}/bot${botToken}/${method}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort("Telegram API timeout"), DEFAULT_TIMEOUT_MS);
    try {
      const init: RequestInit =
        body instanceof FormData
          ? { method: "POST", body, signal: controller.signal }
          : {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
              signal: controller.signal,
            };
      const resp = await fetch(url, init);
      let json: {
        ok?: boolean;
        result?: unknown;
        error_code?: number;
        description?: string;
        parameters?: { retry_after?: number };
      } | null = null;
      try {
        json = (await resp.json()) as typeof json;
      } catch {
        json = null;
      }
      return { httpStatus: resp.status, json };
    } catch (err) {
      return {
        httpStatus: 0,
        json: null,
        networkError: err instanceof Error ? err.message : "Network request failed",
      };
    } finally {
      clearTimeout(timer);
    }
  },

  async downloadFile(botToken, filePath, baseUrl = DEFAULT_API_BASE) {
    const cleanBase = baseUrl.replace(/\/+$/, "");
    const cleanPath = filePath.replace(/^\/+/, "");
    const url = `${cleanBase}/file/bot${botToken}/${cleanPath}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort("Telegram file download timeout"), 15000);
    try {
      const resp = await fetch(url, { signal: controller.signal });
      const rawLen = resp.headers.get("content-length");
      const contentLength = rawLen ? Number.parseInt(rawLen, 10) : null;
      return {
        httpStatus: resp.status,
        contentType: resp.headers.get("content-type") ?? "application/octet-stream",
        body: resp.ok ? resp.body : null,
        contentLength: Number.isFinite(contentLength) ? contentLength : null,
      };
    } catch (err) {
      return {
        httpStatus: 0,
        contentType: "application/octet-stream",
        body: null,
        networkError: err instanceof Error ? err.message : "File download network error",
      };
    } finally {
      clearTimeout(timer);
    }
  },
};

export interface BotUserWithTopics extends User {
  has_topics_enabled?: boolean;
  allows_users_to_create_topics?: boolean;
}

export type OnMessagesSentHook = (info: {
  chatId: string;
  topicId?: string | null;
  messageIds: number[];
}) => Promise<void>;

export class TelegramApiClient {
  private readonly botToken: string;
  private readonly baseUrl: string;
  private readonly transport: TelegramTransport;
  private readonly onMessagesSent?: OnMessagesSentHook;

  constructor(params: {
    botToken: string;
    baseUrl?: string;
    transport?: TelegramTransport;
    onMessagesSent?: OnMessagesSentHook;
  }) {
    this.botToken = params.botToken;
    this.baseUrl = params.baseUrl?.trim() || DEFAULT_API_BASE;
    this.transport = params.transport ?? defaultTelegramTransport;
    this.onMessagesSent = params.onMessagesSent;
  }

  private async notifyMessagesSent(
    chatId: string,
    topicId: string | null | undefined,
    messageIds: number[],
  ): Promise<void> {
    if (!this.onMessagesSent || messageIds.length === 0) return;
    try {
      await this.onMessagesSent({ chatId, topicId, messageIds });
    } catch (err) {
      console.error("[TelegramApiClient] onMessagesSent hook failed:", err);
    }
  }

  private stripParseMode(
    payload: Record<string, unknown> | FormData,
  ): { stripped: Record<string, unknown> | FormData; hadParseMode: boolean } {
    if (payload instanceof FormData) {
      if (!payload.has("parse_mode")) {
        return { stripped: payload, hadParseMode: false };
      }
      const next = new FormData();
      payload.forEach((value, key) => {
        if (key !== "parse_mode") {
          next.append(key, value);
        }
      });
      return { stripped: next, hadParseMode: true };
    }

    let hadParseMode = false;
    const next: Record<string, unknown> = { ...payload };
    if ("parse_mode" in next && next.parse_mode !== undefined) {
      delete next.parse_mode;
      hadParseMode = true;
    }
    if (Array.isArray(next.media)) {
      next.media = next.media.map((item) => {
        if (item && typeof item === "object" && "parse_mode" in item) {
          hadParseMode = true;
          const copy = { ...(item as Record<string, unknown>) };
          delete copy.parse_mode;
          return copy;
        }
        return item;
      });
    }
    return { stripped: next, hadParseMode };
  }

  private async invoke<T>(
    method: string,
    payload: Record<string, unknown> | FormData,
    options: { isCreationSend?: boolean; allowPlainTextFallback?: boolean } = {},
  ): Promise<TelegramApiResponse<T>> {
    const res = await this.transport.callMethod(
      this.botToken,
      method,
      payload,
      this.baseUrl,
    );

    if (res.networkError || res.httpStatus === 0 || !res.json) {
      const rawDesc = res.networkError ?? `HTTP ${res.httpStatus} invalid response`;
      return {
        ok: false,
        // Creation sends with ambiguous network/timeout outcome MUST be marked `unknown` to prevent duplicate sends.
        outcome: options.isCreationSend ? "unknown" : "retryable",
        description: sanitizeSensitiveMessage(rawDesc, [this.botToken]),
      };
    }

    if (res.json.ok) {
      return { ok: true, result: res.json.result as T };
    }

    const code = res.json.error_code ?? res.httpStatus;
    const desc = sanitizeSensitiveMessage(
      res.json.description ?? `Telegram error ${code}`,
      [this.botToken],
    );
    const lowerDesc = desc.toLowerCase();

    // Safe plain-text fallback: Telegram rejected HTML/Markdown entities BEFORE sending (zero duplicate risk).
    if (
      code === 400 &&
      lowerDesc.includes("can't parse entities") &&
      options.allowPlainTextFallback !== false
    ) {
      const { stripped, hadParseMode } = this.stripParseMode(payload);
      if (hadParseMode) {
        return this.invoke<T>(method, stripped, {
          ...options,
          allowPlainTextFallback: false,
        });
      }
    }

    // Idempotent edit: Telegram returns 400 "message is not modified" / "TOPIC_NOT_MODIFIED" when identical.
    if (
      (method.startsWith("editMessage") &&
        lowerDesc.includes("message is not modified")) ||
      (method === "editForumTopic" &&
        lowerDesc.includes("topic_not_modified"))
    ) {
      return { ok: true, result: (res.json.result ?? true) as T };
    }

    const fileIdInvalid =
      lowerDesc.includes("wrong file identifier") ||
      lowerDesc.includes("file_id") ||
      lowerDesc.includes("wrong remote file");

    if (code === 429) {
      return {
        ok: false,
        outcome: "retryable",
        errorCode: 429,
        description: desc,
        retryAfterSeconds: res.json.parameters?.retry_after ?? 30,
      };
    }

    if (code >= 500) {
      return {
        ok: false,
        outcome: options.isCreationSend ? "unknown" : "retryable",
        errorCode: code,
        description: desc,
      };
    }

    return {
      ok: false,
      outcome: "permanent",
      errorCode: code,
      description: desc,
      fileIdInvalid,
    };
  }

  getMe(): Promise<TelegramApiResponse<BotUserWithTopics>> {
    return this.invoke<BotUserWithTopics>("getMe", {});
  }

  getChat(chatId: string): Promise<TelegramApiResponse<Chat>> {
    return this.invoke<Chat>("getChat", { chat_id: chatId });
  }

  getChatMember(chatId: string, userId: string): Promise<TelegramApiResponse<ChatMember>> {
    return this.invoke<ChatMember>("getChatMember", {
      chat_id: chatId,
      user_id: Number(userId),
    });
  }

  getWebhookInfo(): Promise<TelegramApiResponse<WebhookInfo>> {
    return this.invoke<WebhookInfo>("getWebhookInfo", {});
  }

  setWebhook(params: {
    url: string;
    secretToken: string;
    allowedUpdates?: string[];
  }): Promise<TelegramApiResponse<boolean>> {
    return this.invoke<boolean>("setWebhook", {
      url: params.url,
      secret_token: params.secretToken,
      allowed_updates: params.allowedUpdates ?? [
        "message",
        "callback_query",
        "my_chat_member",
        "chat_member",
      ],
    });
  }

  async sendMessage(params: {
    chatId: string;
    topicId?: string | null;
    text: string;
    parseMode?: "HTML" | "MarkdownV2" | null;
    replyMarkup?: InlineKeyboardMarkup;
    replyToMessageId?: string | null;
    disableNotification?: boolean;
    disableWebPagePreview?: boolean;
  }): Promise<TelegramApiResponse<Message.TextMessage>> {
    const body: Record<string, unknown> = {
      chat_id: params.chatId,
      text: params.text,
      disable_web_page_preview: params.disableWebPagePreview ?? true,
    };
    if (params.parseMode !== null) {
      body.parse_mode = params.parseMode ?? "HTML";
    }
    if (params.topicId) body.message_thread_id = Number(params.topicId);
    if (params.replyMarkup) body.reply_markup = params.replyMarkup;
    if (params.replyToMessageId) body.reply_to_message_id = Number(params.replyToMessageId);
    if (params.disableNotification) body.disable_notification = true;
    const res = await this.invoke<Message.TextMessage>("sendMessage", body, {
      isCreationSend: true,
    });
    if (res.ok && res.result?.message_id) {
      await this.notifyMessagesSent(params.chatId, params.topicId, [
        res.result.message_id,
      ]);
    }
    return res;
  }

  editMessageText(params: {
    chatId: string;
    messageId: string;
    text: string;
    parseMode?: "HTML" | "MarkdownV2" | null;
    replyMarkup?: InlineKeyboardMarkup;
  }): Promise<TelegramApiResponse<Message.TextMessage | boolean>> {
    const body: Record<string, unknown> = {
      chat_id: params.chatId,
      message_id: Number(params.messageId),
      text: params.text,
      disable_web_page_preview: true,
      reply_markup: params.replyMarkup ?? { inline_keyboard: [] },
    };
    if (params.parseMode !== null) {
      body.parse_mode = params.parseMode ?? "HTML";
    }
    return this.invoke("editMessageText", body);
  }

  async sendPhotoByFileId(params: {
    chatId: string;
    topicId?: string | null;
    fileId: string;
    caption?: string;
    parseMode?: "HTML" | "MarkdownV2" | null;
    replyMarkup?: InlineKeyboardMarkup;
    replyToMessageId?: string | null;
  }): Promise<TelegramApiResponse<Message.PhotoMessage>> {
    const body: Record<string, unknown> = {
      chat_id: params.chatId,
      photo: params.fileId,
    };
    if (params.parseMode !== null) {
      body.parse_mode = params.parseMode ?? "HTML";
    }
    if (params.topicId) body.message_thread_id = Number(params.topicId);
    if (params.caption) body.caption = params.caption;
    if (params.replyMarkup) body.reply_markup = params.replyMarkup;
    if (params.replyToMessageId) body.reply_to_message_id = Number(params.replyToMessageId);
    const res = await this.invoke<Message.PhotoMessage>("sendPhoto", body, {
      isCreationSend: true,
    });
    if (res.ok && res.result?.message_id) {
      await this.notifyMessagesSent(params.chatId, params.topicId, [
        res.result.message_id,
      ]);
    }
    return res;
  }

  async sendPhotoByBytes(params: {
    chatId: string;
    topicId?: string | null;
    bytes: Uint8Array;
    contentType: string;
    filename: string;
    caption?: string;
    parseMode?: "HTML" | "MarkdownV2" | null;
    replyMarkup?: InlineKeyboardMarkup;
    replyToMessageId?: string | null;
  }): Promise<TelegramApiResponse<Message.PhotoMessage>> {
    const form = new FormData();
    form.set("chat_id", params.chatId);
    const copy = new Uint8Array(params.bytes.byteLength);
    copy.set(params.bytes);
    form.set("photo", new Blob([copy], { type: params.contentType }), params.filename);
    if (params.parseMode !== null) {
      form.set("parse_mode", params.parseMode ?? "HTML");
    }
    if (params.topicId) form.set("message_thread_id", params.topicId);
    if (params.caption) form.set("caption", params.caption);
    if (params.replyMarkup) form.set("reply_markup", JSON.stringify(params.replyMarkup));
    if (params.replyToMessageId) form.set("reply_to_message_id", params.replyToMessageId);
    const res = await this.invoke<Message.PhotoMessage>("sendPhoto", form, {
      isCreationSend: true,
    });
    if (res.ok && res.result?.message_id) {
      await this.notifyMessagesSent(params.chatId, params.topicId, [
        res.result.message_id,
      ]);
    }
    return res;
  }

  editMessageCaption(params: {
    chatId: string;
    messageId: string;
    caption: string;
    parseMode?: "HTML" | "MarkdownV2" | null;
    replyMarkup?: InlineKeyboardMarkup;
  }): Promise<TelegramApiResponse<Message.PhotoMessage | boolean>> {
    const body: Record<string, unknown> = {
      chat_id: params.chatId,
      message_id: Number(params.messageId),
      caption: params.caption,
      reply_markup: params.replyMarkup ?? { inline_keyboard: [] },
    };
    if (params.parseMode !== null) {
      body.parse_mode = params.parseMode ?? "HTML";
    }
    return this.invoke("editMessageCaption", body);
  }

  async sendMediaGroup(params: {
    chatId: string;
    topicId?: string | null;
    media: InputMediaPhoto[];
    replyToMessageId?: string | null;
    disableNotification?: boolean;
  }): Promise<TelegramApiResponse<Message[]>> {
    const body: Record<string, unknown> = {
      chat_id: params.chatId,
      media: params.media,
    };
    if (params.topicId) body.message_thread_id = Number(params.topicId);
    if (params.replyToMessageId) body.reply_to_message_id = Number(params.replyToMessageId);
    if (params.disableNotification) body.disable_notification = true;
    const res = await this.invoke<Message[]>("sendMediaGroup", body, {
      isCreationSend: true,
    });
    if (res.ok && Array.isArray(res.result)) {
      const ids = res.result
        .map((m) => m.message_id)
        .filter((id): id is number => typeof id === "number");
      await this.notifyMessagesSent(params.chatId, params.topicId, ids);
    }
    return res;
  }

  async sendDocumentByFileId(params: {
    chatId: string;
    topicId?: string | null;
    fileId: string;
    caption?: string;
    parseMode?: "HTML" | "MarkdownV2" | null;
    replyToMessageId?: string | null;
  }): Promise<TelegramApiResponse<Message.DocumentMessage>> {
    const body: Record<string, unknown> = {
      chat_id: params.chatId,
      document: params.fileId,
    };
    if (params.topicId) body.message_thread_id = Number(params.topicId);
    if (params.caption) body.caption = params.caption;
    if (params.parseMode) body.parse_mode = params.parseMode;
    if (params.replyToMessageId) body.reply_to_message_id = Number(params.replyToMessageId);
    const res = await this.invoke<Message.DocumentMessage>("sendDocument", body, {
      isCreationSend: true,
    });
    if (res.ok && res.result?.message_id) {
      await this.notifyMessagesSent(params.chatId, params.topicId, [
        res.result.message_id,
      ]);
    }
    return res;
  }

  async sendDocumentByBytes(params: {
    chatId: string;
    topicId?: string | null;
    bytes: Uint8Array;
    contentType?: string;
    filename: string;
    caption?: string;
    replyToMessageId?: string | null;
  }): Promise<TelegramApiResponse<Message.DocumentMessage>> {
    const form = new FormData();
    form.set("chat_id", params.chatId);
    const copy = new Uint8Array(params.bytes.byteLength);
    copy.set(params.bytes);
    form.set(
      "document",
      new Blob([copy], { type: params.contentType ?? "application/octet-stream" }),
      params.filename,
    );
    if (params.topicId) form.set("message_thread_id", params.topicId);
    if (params.caption) form.set("caption", params.caption);
    if (params.replyToMessageId) form.set("reply_to_message_id", params.replyToMessageId);
    const res = await this.invoke<Message.DocumentMessage>("sendDocument", form, {
      isCreationSend: true,
    });
    if (res.ok && res.result?.message_id) {
      await this.notifyMessagesSent(params.chatId, params.topicId, [
        res.result.message_id,
      ]);
    }
    return res;
  }

  async sendVoiceByFileId(params: {
    chatId: string;
    topicId?: string | null;
    fileId: string;
    caption?: string;
    parseMode?: "HTML" | "MarkdownV2" | null;
    replyToMessageId?: string | null;
  }): Promise<TelegramApiResponse<Message.VoiceMessage>> {
    const body: Record<string, unknown> = {
      chat_id: params.chatId,
      voice: params.fileId,
    };
    if (params.topicId) body.message_thread_id = Number(params.topicId);
    if (params.caption) body.caption = params.caption;
    if (params.parseMode) body.parse_mode = params.parseMode;
    if (params.replyToMessageId) body.reply_to_message_id = Number(params.replyToMessageId);
    const res = await this.invoke<Message.VoiceMessage>("sendVoice", body, {
      isCreationSend: true,
    });
    if (res.ok && res.result?.message_id) {
      await this.notifyMessagesSent(params.chatId, params.topicId, [
        res.result.message_id,
      ]);
    }
    return res;
  }

  async sendVoiceByBytes(params: {
    chatId: string;
    topicId?: string | null;
    bytes: Uint8Array;
    contentType?: string;
    filename?: string;
    caption?: string;
    replyToMessageId?: string | null;
  }): Promise<TelegramApiResponse<Message.VoiceMessage>> {
    const form = new FormData();
    form.set("chat_id", params.chatId);
    const copy = new Uint8Array(params.bytes.byteLength);
    copy.set(params.bytes);
    form.set(
      "voice",
      new Blob([copy], { type: params.contentType ?? "audio/ogg" }),
      params.filename ?? "voice.ogg",
    );
    if (params.topicId) form.set("message_thread_id", params.topicId);
    if (params.caption) form.set("caption", params.caption);
    if (params.replyToMessageId) form.set("reply_to_message_id", params.replyToMessageId);
    const res = await this.invoke<Message.VoiceMessage>("sendVoice", form, {
      isCreationSend: true,
    });
    if (res.ok && res.result?.message_id) {
      await this.notifyMessagesSent(params.chatId, params.topicId, [
        res.result.message_id,
      ]);
    }
    return res;
  }

  answerCallbackQuery(params: {
    callbackQueryId: string;
    text?: string;
    showAlert?: boolean;
  }): Promise<TelegramApiResponse<boolean>> {
    return this.invoke<boolean>("answerCallbackQuery", {
      callback_query_id: params.callbackQueryId,
      text: params.text,
      show_alert: Boolean(params.showAlert),
    });
  }

  pinChatMessage(params: {
    chatId: string;
    messageId: string;
    disableNotification?: boolean;
  }): Promise<TelegramApiResponse<boolean>> {
    return this.invoke<boolean>("pinChatMessage", {
      chat_id: params.chatId,
      message_id: Number(params.messageId),
      disable_notification: params.disableNotification ?? true,
    });
  }

  unpinChatMessage(params: {
    chatId: string;
    messageId: string;
  }): Promise<TelegramApiResponse<boolean>> {
    return this.invoke<boolean>("unpinChatMessage", {
      chat_id: params.chatId,
      message_id: Number(params.messageId),
    });
  }

  createForumTopic(params: {
    chatId: string;
    name: string;
    iconColor?: number;
  }): Promise<TelegramApiResponse<{ message_thread_id: number; name: string }>> {
    const body: Record<string, unknown> = {
      chat_id: params.chatId,
      name: params.name.slice(0, 128),
    };
    if (params.iconColor !== undefined) {
      body.icon_color = params.iconColor;
    }
    return this.invoke<{ message_thread_id: number; name: string }>(
      "createForumTopic",
      body,
      { isCreationSend: true },
    );
  }

  editForumTopic(params: {
    chatId: string;
    topicId: string;
    name: string;
  }): Promise<TelegramApiResponse<boolean>> {
    return this.invoke<boolean>("editForumTopic", {
      chat_id: params.chatId,
      message_thread_id: Number(params.topicId),
      name: params.name.slice(0, 128),
    });
  }

  deleteMessages(params: {
    chatId: string;
    messageIds: number[];
  }): Promise<TelegramApiResponse<boolean>> {
    return this.invoke<boolean>("deleteMessages", {
      chat_id: params.chatId,
      message_ids: params.messageIds.slice(0, 100),
    });
  }

  getFile(fileId: string): Promise<TelegramApiResponse<TelegramFile>> {
    return this.invoke<TelegramFile>("getFile", { file_id: fileId });
  }

  async downloadFileStream(fileId: string): Promise<
    | { ok: true; contentType: string; filePath: string; body: ReadableStream<Uint8Array> }
    | { ok: false; outcome: Exclude<TelegramCallOutcome, "ok">; description: string }
  > {
    const info = await this.getFile(fileId);
    if (!info.ok) {
      return { ok: false, outcome: info.outcome, description: info.description };
    }
    if (!info.result.file_path) {
      return { ok: false, outcome: "permanent", description: "Telegram getFile 未返回 file_path。" };
    }
    if (
      info.result.file_size !== undefined &&
      info.result.file_size > TELEGRAM_DOWNLOAD_MAX_BYTES
    ) {
      return { ok: false, outcome: "permanent", description: "文件超过 Telegram 20 MB 下载上限。" };
    }

    const downloader = this.transport.downloadFile ?? defaultTelegramTransport.downloadFile;
    if (!downloader) {
      return { ok: false, outcome: "permanent", description: "当前 Transport 未实现文件下载。" };
    }
    const dl = await downloader(this.botToken, info.result.file_path, this.baseUrl);
    if (dl.networkError || dl.httpStatus === 0) {
      return {
        ok: false,
        outcome: "retryable",
        description: sanitizeSensitiveMessage(dl.networkError ?? "下载网络错误", [this.botToken]),
      };
    }
    if (dl.httpStatus < 200 || dl.httpStatus >= 300 || !dl.body) {
      return {
        ok: false,
        outcome: dl.httpStatus >= 500 || dl.httpStatus === 429 ? "retryable" : "permanent",
        description: `Telegram 文件下载失败 (HTTP ${dl.httpStatus})`,
      };
    }
    return {
      ok: true,
      contentType: dl.contentType,
      filePath: info.result.file_path,
      body: dl.body,
    };
  }
}
