import { Hono } from "hono";
import { evaluateSchemaCompatibility } from "../../domain/system/schema";
import type { HealthStatusData, SchemaHealthState } from "../../shared/api";
import { registerAdminRoutes } from "../admin/routes";
import { readInstallationState } from "../db/installation";
import type { EmailTransport } from "../email/client";
import { resolveRuntimeConfig, type WorkerBindings } from "../env";
import type { ServiceFetchFn } from "../gateway/dispatcher";
import { createDefaultInboundRouter } from "../routing/inboundRouter";
import type { TelegramTransport } from "../telegram/client";
import {
  handleTelegramWebhookRequest,
  type InboundEventProcessor,
} from "../telegram/webhook";
import { AppHttpError, jsonErrorResponse, successEnvelope } from "./errors";
import { registerGatewayRoutes } from "./gateway";

export interface AppVariables {
  requestId: string;
}

export type NexBotHonoApp = Hono<{
  Bindings: WorkerBindings;
  Variables: AppVariables;
}>;

export function createApp(options?: {
  inboundProcessor?: InboundEventProcessor | null;
  transport?: TelegramTransport;
  emailTransport?: EmailTransport;
  serviceFetch?: ServiceFetchFn;
  syncTimeoutMs?: number;
}): NexBotHonoApp {
  const app: NexBotHonoApp = new Hono();

  app.use("*", async (c, next) => {
    const requestId = crypto.randomUUID();
    c.set("requestId", requestId);
    await next();
    c.header("X-Request-Id", requestId);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
  });

  app.use("/api/*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });

  app.get("/api/v1/health", async (c) => {
    const requestId = c.get("requestId");
    const runtime = resolveRuntimeConfig(c.env);
    const dbResult = await readInstallationState(c.env?.DB);

    let schemaState: SchemaHealthState = "unknown";
    let schemaVersion: number | null = null;
    let maintenanceMode: boolean | null = null;
    let automationPaused: boolean | null = null;
    let activeBotId: string | null = null;
    let healthy = false;

    if (dbResult.status === "connected") {
      const compatibility = evaluateSchemaCompatibility(
        dbResult.installation,
        runtime.expectedSchemaVersion,
      );
      schemaState = compatibility.status;
      schemaVersion = compatibility.actualVersion;
      if (dbResult.installation) {
        maintenanceMode = dbResult.installation.maintenanceMode;
        automationPaused = dbResult.installation.automationPaused;
        activeBotId = dbResult.installation.activeBotId;
      }
      healthy = compatibility.compatible && !dbResult.installation?.maintenanceMode;
    } else if (dbResult.status === "error" && dbResult.reason === "missing_schema") {
      schemaState = "uninitialized";
    }

    const payload: HealthStatusData = {
      service: "nexbot",
      status: healthy ? "ok" : "degraded",
      environment: runtime.environment,
      appVersion: runtime.appVersion,
      checks: {
        database: dbResult.status,
        schema: schemaState,
        schemaVersion,
        expectedSchemaVersion: runtime.expectedSchemaVersion,
        maintenanceMode,
        automationPaused,
        activeBotId,
      },
      timestamp: new Date().toISOString(),
    };

    return c.json(successEnvelope(payload, requestId), healthy ? 200 : 503);
  });

  // Unified multi-bot Telegram Webhook endpoint (Secret-header authenticated ONLY; never accepts Web cookies)
  app.post("/telegram/webhook/:botKey", async (c) => {
    let waitUntilFn: ((promise: Promise<unknown>) => void) | undefined;
    try {
      const ctx = c.executionCtx;
      if (ctx && typeof ctx.waitUntil === "function") {
        waitUntilFn = (p) => ctx.waitUntil(p);
      }
    } catch {
      // No ExecutionContext in direct non-Worker unit invocations
    }

    const processor =
      options?.inboundProcessor === null
        ? undefined
        : (options?.inboundProcessor ??
          createDefaultInboundRouter({
            env: c.env,
            transport: options?.transport,
            serviceFetch: options?.serviceFetch,
            syncTimeoutMs: options?.syncTimeoutMs,
          }));

    const res = await handleTelegramWebhookRequest({
      botKey: c.req.param("botKey"),
      request: c.req.raw,
      env: c.env,
      waitUntil: waitUntilFn,
      processor,
    });

    if (!res.ok) {
      return jsonErrorResponse(
        c,
        res.httpStatus,
        res.code,
        res.message,
        c.get("requestId"),
      );
    }

    return c.json(
      successEnvelope(
        {
          acknowledged: true,
          status: res.code,
          eventId: res.eventId ?? null,
          duplicate: Boolean(res.duplicate),
        },
        c.get("requestId"),
      ),
      200,
    );
  });

  // Admin Console API (/api/v1/*)
  registerAdminRoutes(app, {
    transport: options?.transport,
    emailTransport: options?.emailTransport,
  });

  // Gateway service integration API (/api/gw/v1/*)
  registerGatewayRoutes(app, {
    transport: options?.transport,
    emailTransport: options?.emailTransport,
  });

  app.all("/api/*", (c) => {
    return jsonErrorResponse(
      c,
      404,
      "NOT_FOUND",
      "API route not found.",
      c.get("requestId"),
    );
  });

  app.all("/telegram/*", (c) => {
    return jsonErrorResponse(
      c,
      404,
      "NOT_FOUND",
      "Telegram route not found.",
      c.get("requestId"),
    );
  });

  app.all("*", async (c) => {
    if (c.env?.ASSETS) {
      return c.env.ASSETS.fetch(c.req.raw);
    }
    return jsonErrorResponse(
      c,
      404,
      "NOT_FOUND",
      "Resource not found.",
      c.get("requestId"),
    );
  });

  app.onError((err, c) => {
    const requestId = c.get("requestId") || crypto.randomUUID();
    if (err instanceof AppHttpError) {
      return jsonErrorResponse(
        c,
        err.status,
        err.code,
        err.message,
        requestId,
        err.retryable,
      );
    }
    return jsonErrorResponse(
      c,
      500,
      "INTERNAL_ERROR",
      "Internal server error.",
      requestId,
    );
  });

  return app;
}
