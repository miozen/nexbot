import {
  encodeBytesToBase64,
  sanitizeSensitiveMessage,
} from "../../../domain/auth/crypto";
import type { WorkerBindings } from "../../env";
import type { ServiceFetchFn } from "../../gateway/dispatcher";
import type { TelegramApiClient } from "../../telegram/client";
import { normalizeMemosBaseUrl, resolveNexBridgeMemosConfig } from "./config";

export type MemosCallResult =
  | { ok: true; memoName: string }
  | {
      ok: false;
      status: "retry" | "unknown" | "failed";
      detail: string;
    };

async function readStreamToUint8Array(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged;
}

const MEMOS_REQUEST_TIMEOUT_MS = 15_000;
const MEMOS_TEST_TIMEOUT_MS = 10_000;

async function callMemosJson(params: {
  baseUrl: string;
  token: string;
  path: string;
  body: Record<string, unknown>;
  isCreation: boolean;
  fetcher: ServiceFetchFn;
}): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; status: "retry" | "unknown" | "failed"; detail: string }
> {
  const url = `${params.baseUrl.replace(/\/+$/, "")}${params.path}`;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort("Memos API timeout"),
    MEMOS_REQUEST_TIMEOUT_MS,
  );
  try {
    const resp = await params.fetcher(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${params.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(params.body),
      signal: controller.signal,
    });

    if (!resp.ok) {
      const text = (await resp.text()).slice(0, 200);
      const safeDetail = sanitizeSensitiveMessage(
        `Memos HTTP ${resp.status}: ${text || resp.statusText}`,
        [params.token],
      );
      if (resp.status === 429 || resp.status === 408) {
        return { ok: false, status: "retry", detail: safeDetail };
      }
      if (resp.status >= 500) {
        return {
          ok: false,
          status: params.isCreation ? "unknown" : "retry",
          detail: safeDetail,
        };
      }
      return { ok: false, status: "failed", detail: safeDetail };
    }

    const data = (await resp.json()) as Record<string, unknown>;
    return { ok: true, data };
  } catch (err) {
    const timedOut = controller.signal.aborted;
    const safeDetail = sanitizeSensitiveMessage(
      timedOut
        ? "Memos API 请求超时"
        : err instanceof Error
          ? err.message
          : "Memos 网络请求失败",
      [params.token],
    );
    return {
      ok: false,
      status: params.isCreation ? "unknown" : "retry",
      detail: safeDetail,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Upload Telegram photo attachments via NexBot's TelegramApiClient stream proxy
 * and create a Memos note (NB-D15: Memos service stays independent).
 */
export async function createMemosNoteWithAttachments(params: {
  db: D1Database;
  env: WorkerBindings;
  client: TelegramApiClient;
  content: string;
  visibility: "PUBLIC" | "PRIVATE";
  fileIds: string[];
  serviceFetch?: ServiceFetchFn;
}): Promise<MemosCallResult> {
  const resolved = await resolveNexBridgeMemosConfig(params.db, params.env);
  const baseUrl = resolved.baseUrl ?? "";
  const token = resolved.token ?? "";
  if (!baseUrl || !token) {
    return {
      ok: false,
      status: "failed",
      detail: "未配置 Memos 地址或 Token（请在管理后台「应用 → NexBridge → Memos 配置」设置）。",
    };
  }

  const fetcher: ServiceFetchFn =
    params.serviceFetch ?? ((input, init) => fetch(input, init));
  const attachments: Record<string, unknown>[] = [];

  for (let idx = 0; idx < params.fileIds.length; idx += 1) {
    const fileId = params.fileIds[idx]!;
    const dl = await params.client.downloadFileStream(fileId);
    if (!dl.ok) {
      return {
        ok: false,
        status: dl.outcome === "retryable" ? "retry" : "failed",
        detail: `下载 Telegram 图片失败：${dl.description}`,
      };
    }

    const bytes = await readStreamToUint8Array(dl.body);
    const mime = dl.contentType.toLowerCase().startsWith("image/")
      ? dl.contentType
      : "image/jpeg";
    const base64 = encodeBytesToBase64(bytes);

    const attRes = await callMemosJson({
      baseUrl,
      token,
      path: "/api/v1/attachments",
      body: {
        filename: `tg_image_${idx + 1}.jpg`,
        type: mime,
        content: base64,
      },
      isCreation: false,
      fetcher,
    });
    if (!attRes.ok) {
      return attRes;
    }
    if (typeof attRes.data.name !== "string" || !attRes.data.name) {
      return {
        ok: false,
        status: "failed",
        detail: "Memos 附件上传响应缺少 name 字段。",
      };
    }
    attachments.push(attRes.data);
  }

  const memoRes = await callMemosJson({
    baseUrl,
    token,
    path: "/api/v1/memos",
    body: {
      content: params.content.trim(),
      visibility: params.visibility,
      attachments,
    },
    isCreation: true,
    fetcher,
  });

  if (!memoRes.ok) {
    return memoRes;
  }

  return {
    ok: true,
    memoName:
      typeof memoRes.data.name === "string"
        ? memoRes.data.name
        : "memos/created",
  };
}

/**
 * Non-destructive Memos connectivity and token check (GET /api/v1/memos?pageSize=1).
 */
export async function testMemosConnection(params: {
  baseUrl: string;
  token: string;
  serviceFetch?: ServiceFetchFn;
}): Promise<{ ok: true; message: string } | { ok: false; message: string }> {
  const cleanBase = normalizeMemosBaseUrl(params.baseUrl);
  const cleanToken = params.token.trim().replace(/^Bearer\s+/i, "");
  if (!cleanBase || !cleanToken) {
    return { ok: false, message: "请先配置 Memos 地址与 Access Token。" };
  }
  const fetcher: ServiceFetchFn =
    params.serviceFetch ?? ((input, init) => fetch(input, init));
  const url = `${cleanBase}/api/v1/memos?pageSize=1`;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort("Memos connectivity check timeout"),
    MEMOS_TEST_TIMEOUT_MS,
  );
  try {
    const resp = await fetcher(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${cleanToken}`,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!resp.ok) {
      const body = (await resp.text()).slice(0, 160);
      return {
        ok: false,
        message: sanitizeSensitiveMessage(
          `Memos 返回 HTTP ${resp.status}${body ? `：${body}` : ""}`,
          [cleanToken],
        ),
      };
    }
    return { ok: true, message: `连接成功（${cleanBase}）` };
  } catch (err) {
    return {
      ok: false,
      message: sanitizeSensitiveMessage(
        controller.signal.aborted
          ? "连接 Memos 超时"
          : err instanceof Error
            ? err.message
            : "连接 Memos 失败",
        [cleanToken],
      ),
    };
  } finally {
    clearTimeout(timer);
  }
}
