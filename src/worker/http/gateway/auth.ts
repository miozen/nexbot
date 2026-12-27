import type { Context } from "hono";
import {
  authenticateServiceRequest,
  type ServiceRecord,
} from "../../db/services";
import type { EmailTransport } from "../../email/client";
import type { WorkerBindings } from "../../env";
import type { TelegramTransport } from "../../telegram/client";
import { jsonErrorResponse } from "../errors";

export interface GatewayRouteOptions {
  transport?: TelegramTransport;
  emailTransport?: EmailTransport;
}

export function getWaitUntil(
  c: Context<{ Bindings: WorkerBindings; Variables: { requestId: string } }>,
): ((promise: Promise<unknown>) => void) | undefined {
  try {
    const ctx = c.executionCtx;
    if (ctx && typeof ctx.waitUntil === "function") {
      return (p) => ctx.waitUntil(p);
    }
  } catch {
    // No ExecutionContext in direct unit invocation
  }
  return undefined;
}

export async function authenticateGateway(
  c: Context<{ Bindings: WorkerBindings; Variables: { requestId: string } }>,
): Promise<
  | { ok: true; db: D1Database; service: ServiceRecord }
  | { ok: false; response: Response }
> {
  const requestId = c.get("requestId");
  const db = c.env?.DB;
  if (!db) {
    return {
      ok: false,
      response: jsonErrorResponse(
        c,
        503,
        "MAINTENANCE_MODE",
        "数据库未绑定，网关暂不可用。",
        requestId,
        true,
      ),
    };
  }

  const auth = await authenticateServiceRequest({
    db,
    serviceHeader: c.req.header("X-NexBot-Service") ?? null,
    authorizationHeader: c.req.header("Authorization") ?? null,
  });

  if (!auth.ok) {
    return {
      ok: false,
      response: jsonErrorResponse(
        c,
        401,
        "UNAUTHORIZED",
        auth.message,
        requestId,
        false,
      ),
    };
  }

  return { ok: true, db, service: auth.service };
}
