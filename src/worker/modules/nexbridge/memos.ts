import {
  encodeBytesToBase64,
  sanitizeSensitiveMessage,
} from "../../../domain/auth/crypto";
import type { WorkerBindings } from "../../env";
import type { ServiceFetchFn } from "../../gateway/dispatcher";
import type { TelegramApiClient } from "../../telegram/client";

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
  try {
    const resp = await params.fetcher(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${params.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(params.body),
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
    const safeDetail = sanitizeSensitiveMessage(
      err instanceof Error ? err.message : "Memos 网络请求失败",
      [params.token],
    );
    return {
      ok: false,
      status: params.isCreation ? "unknown" : "retry",
      detail: safeDetail,
    };
  }
}

/**
 * Upload Telegram photo attachments via NexBot's TelegramApiClient stream proxy
 * and create a Memos note (NB-D15: Memos service stays independent).
 */
export async function createMemosNoteWithAttachments(params: {
  env: WorkerBindings;
  client: TelegramApiClient;
  content: string;
  visibility: "PUBLIC" | "PRIVATE";
  fileIds: string[];
  serviceFetch?: ServiceFetchFn;
}): Promise<MemosCallResult> {
  const baseUrl = params.env.MEMOS_BASE_URL?.trim() ?? "";
  const token = params.env.MEMOS_TOKEN?.trim() ?? "";
  if (!baseUrl || !token) {
    return {
      ok: false,
      status: "failed",
      detail: "未配置 MEMOS_BASE_URL 或 MEMOS_TOKEN。",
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
