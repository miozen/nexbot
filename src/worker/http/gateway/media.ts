import {
  TELEGRAM_DOCUMENT_MAX_BYTES,
  validateMediaConstraints,
} from "../../../domain/telegram/formatting";
import { resolveBotCredentialsById } from "../../db/bots";
import { getInboundMediaRef } from "../../db/contacts";
import { checkDatabaseWriteGate, readSystemSettings } from "../../db/installation";
import { upsertInlineMediaAsset } from "../../db/media";
import { checkServiceScope } from "../../db/services";
import { resolveRuntimeConfig } from "../../env";
import { TelegramApiClient } from "../../telegram/client";
import type { NexBotHonoApp } from "../app";
import { jsonErrorResponse, successEnvelope } from "../errors";
import { authenticateGateway, type GatewayRouteOptions } from "./auth";

export function registerGatewayMediaRoutes(
  app: NexBotHonoApp,
  options?: GatewayRouteOptions,
): void {
  // 5. PUT /api/gw/v1/media/:mediaKey
  app.put("/api/gw/v1/media/:mediaKey", async (c) => {
    const requestId = c.get("requestId");
    const auth = await authenticateGateway(c);
    if (!auth.ok) return auth.response;

    const scopeCheck = checkServiceScope(auth.service, { action: "media_write" });
    if (!scopeCheck.ok) {
      return jsonErrorResponse(c, 403, "FORBIDDEN_SCOPE", scopeCheck.reason, requestId);
    }

    const runtime = resolveRuntimeConfig(c.env);
    const gate = await checkDatabaseWriteGate(auth.db, runtime.expectedSchemaVersion);
    if (!gate.compatibility.writable) {
      return jsonErrorResponse(
        c,
        503,
        "MAINTENANCE_MODE",
        "系统处于维护模式或数据库版本不兼容。",
        requestId,
        true,
      );
    }

    const mediaKey = c.req.param("mediaKey")?.trim() ?? "";
    if (!mediaKey || mediaKey.length > 128) {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "mediaKey 无效。", requestId);
    }

    const contentType = c.req.header("Content-Type")?.trim() || "application/octet-stream";
    const filename = c.req.header("X-NexBot-Filename")?.trim() || mediaKey;
    const rawRetention = c.req.header("X-NexBot-Retention")?.trim().toLowerCase();
    const retention = rawRetention === "reusable" ? "reusable" : "ephemeral";

    // Guard against OOM & D1 1 MB row limit before buffering request body
    const D1_INLINE_MAX_BYTES = 700 * 1024;
    const effectiveMaxBytes = c.env.MEDIA_BUCKET
      ? TELEGRAM_DOCUMENT_MAX_BYTES
      : D1_INLINE_MAX_BYTES;
    const rawContentLength = c.req.header("Content-Length");
    if (rawContentLength) {
      const declaredLen = Number.parseInt(rawContentLength, 10);
      if (Number.isFinite(declaredLen) && declaredLen > effectiveMaxBytes) {
        return jsonErrorResponse(
          c,
          413,
          "BAD_INPUT",
          c.env.MEDIA_BUCKET
            ? "媒体文件超过网关 15 MB 上限。"
            : "当前未绑定 R2 存储桶，D1 内联媒体单文件不能超过 700 KB。",
          requestId,
        );
      }
    }

    const buf = await c.req.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (!c.env.MEDIA_BUCKET && bytes.byteLength > D1_INLINE_MAX_BYTES) {
      return jsonErrorResponse(
        c,
        413,
        "BAD_INPUT",
        "当前未绑定 R2 存储桶，D1 内联媒体单文件不能超过 700 KB。",
        requestId,
      );
    }
    const mediaKind = contentType.startsWith("image/")
      ? "photo"
      : contentType.startsWith("audio/")
        ? "voice"
        : "document";
    const check = validateMediaConstraints({
      kind: mediaKind,
      contentType,
      byteSize: bytes.byteLength,
    });
    if (!check.ok) {
      return jsonErrorResponse(c, 400, "BAD_INPUT", check.reason, requestId);
    }

    const settings = await readSystemSettings(auth.db);
    const saved = await upsertInlineMediaAsset({
      db: auth.db,
      serviceKey: auth.service.serviceKey,
      mediaKey,
      bytes,
      contentType,
      filename,
      retention,
      ttlHours: settings.ephemeralMediaRetentionHours,
      r2Bucket: c.env.MEDIA_BUCKET,
    });

    return c.json(
      successEnvelope(
        {
          mediaKey: saved.mediaKey,
          byteSize: saved.byteSize,
          contentType: saved.contentType,
          filename: saved.filename,
          retention: saved.retention,
          storageKind: saved.storageKind,
          expiresAt: saved.expiresAt,
        },
        requestId,
      ),
      200,
    );
  });

  // 6. GET /api/gw/v1/media/inbound/:mediaRefId
  app.get("/api/gw/v1/media/inbound/:mediaRefId", async (c) => {
    const requestId = c.get("requestId");
    const auth = await authenticateGateway(c);
    if (!auth.ok) return auth.response;

    const scopeCheck = checkServiceScope(auth.service, { action: "media_read" });
    if (!scopeCheck.ok) {
      return jsonErrorResponse(c, 403, "FORBIDDEN_SCOPE", scopeCheck.reason, requestId);
    }

    const ref = await getInboundMediaRef(auth.db, c.req.param("mediaRefId"));
    if (!ref || ref.expiresAt <= new Date().toISOString()) {
      return jsonErrorResponse(c, 404, "NOT_FOUND", "入站媒体引用不存在或已过期。", requestId);
    }

    if (ref.serviceKey !== auth.service.serviceKey) {
      return jsonErrorResponse(
        c,
        403,
        "FORBIDDEN_SCOPE",
        "无权下载归属于其他服务的入站媒体。",
        requestId,
      );
    }

    const creds = await resolveBotCredentialsById(auth.db, c.env, ref.botId);
    if (!creds) {
      return jsonErrorResponse(
        c,
        503,
        "BOT_NOT_CONFIGURED",
        "媒体所属机器人凭据不可用。",
        requestId,
        true,
      );
    }

    const client = new TelegramApiClient({
      botToken: creds.botToken,
      baseUrl: c.env.TELEGRAM_API_BASE_URL,
      transport: options?.transport,
    });
    const dl = await client.downloadFileStream(ref.fileId);
    if (!dl.ok) {
      return jsonErrorResponse(
        c,
        dl.outcome === "retryable" ? 503 : 422,
        "TELEGRAM_API_ERROR",
        dl.description,
        requestId,
        dl.outcome === "retryable",
      );
    }

    const headers = new Headers();
    headers.set("Content-Type", ref.mimeType || dl.contentType);
    headers.set("X-Request-Id", requestId);
    headers.set("Cache-Control", "no-store");
    if (ref.filename) {
      headers.set("X-Telegram-Filename", ref.filename);
    }

    return new Response(dl.body, { status: 200, headers });
  });
}
