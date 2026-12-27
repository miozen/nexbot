import type { NexBotHonoApp } from "../../http/app";
import { jsonErrorResponse, successEnvelope } from "../../http/errors";
import {
  resolveNexBridgeMemosConfig,
  saveNexBridgeMemosConfig,
} from "../../modules/nexbridge/config";
import { testMemosConnection } from "../../modules/nexbridge/memos";
import { requireAdminAuth } from "../auth";

export function registerAdminNexBridgeRoutes(app: NexBotHonoApp): void {
  // =========================================================================
  // 10. 内置模块配置：NexBridge Memos (/api/v1/modules/nexbridge/*)
  // =========================================================================

  app.get("/api/v1/modules/nexbridge/config", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c);
    if (!auth.ok) return auth.response;

    const cfg = await resolveNexBridgeMemosConfig(auth.db, c.env);
    return c.json(
      successEnvelope(
        {
          memosBaseUrl: cfg.baseUrl ?? "",
          memosTokenConfigured: Boolean(cfg.token),
          memosTokenHint: cfg.tokenHint,
          source: cfg.source,
          warning: cfg.warning,
          updatedAt: cfg.updatedAt,
        },
        requestId,
      ),
      200,
    );
  });

  app.put("/api/v1/modules/nexbridge/config", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c, { requireWritable: true });
    if (!auth.ok) return auth.response;

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "请求体须为有效 JSON。", requestId);
    }

    try {
      const cfg = await saveNexBridgeMemosConfig({
        db: auth.db,
        env: c.env,
        memosBaseUrl:
          typeof body.memosBaseUrl === "string" ? body.memosBaseUrl : undefined,
        memosToken:
          typeof body.memosToken === "string" ? body.memosToken : undefined,
        clearToken: body.clearToken === true,
        requestId,
      });

      return c.json(
        successEnvelope(
          {
            memosBaseUrl: cfg.baseUrl ?? "",
            memosTokenConfigured: Boolean(cfg.token),
            memosTokenHint: cfg.tokenHint,
            source: cfg.source,
            warning: cfg.warning,
            updatedAt: cfg.updatedAt,
          },
          requestId,
        ),
        200,
      );
    } catch (err) {
      return jsonErrorResponse(
        c,
        400,
        "BAD_INPUT",
        err instanceof Error ? err.message : "保存 Memos 配置失败。",
        requestId,
      );
    }
  });

  app.post("/api/v1/modules/nexbridge/test-memos", async (c) => {
    const requestId = c.get("requestId");
    const auth = await requireAdminAuth(c);
    if (!auth.ok) return auth.response;

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      body = {};
    }

    const saved = await resolveNexBridgeMemosConfig(auth.db, c.env);
    const baseUrl =
      typeof body.memosBaseUrl === "string" && body.memosBaseUrl.trim()
        ? body.memosBaseUrl.trim()
        : (saved.baseUrl ?? "");
    const token =
      typeof body.memosToken === "string" && body.memosToken.trim()
        ? body.memosToken.trim()
        : (saved.token ?? "");

    const res = await testMemosConnection({
      baseUrl,
      token,
    });
    if (!res.ok) {
      return jsonErrorResponse(c, 502, "BAD_INPUT", res.message, requestId);
    }
    return c.json(successEnvelope({ ok: true, message: res.message }, requestId), 200);
  });

}
