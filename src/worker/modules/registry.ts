import type { BotSummary, NormalizedInboundEvent } from "../../shared/api";
import type { CallbackTokenRecord } from "../db/callbacks";
import type { WorkerBindings } from "../env";
import type { ServiceFetchFn } from "../gateway/dispatcher";
import type { TargetExecutor } from "../outbox/engine";
import type { TelegramApiClient, TelegramTransport } from "../telegram/client";
import {
  createNexBridgeTargetExecutor,
  handleNexBridgeInbound,
  NEXBRIDGE_SERVICE_KEY,
} from "./nexbridge/handler";

export interface BuiltinModuleDispatchContext {
  db: D1Database;
  env: WorkerBindings;
  bot: BotSummary;
  client: TelegramApiClient;
  runtimeEpoch: number;
  event: NormalizedInboundEvent;
  callbackToken?: CallbackTokenRecord | null;
  transport?: TelegramTransport;
  serviceFetch?: ServiceFetchFn;
}

export type BuiltinInboundHandler = (
  ctx: BuiltinModuleDispatchContext,
) => Promise<{ status: "done" | "ignored" }>;

const BUILTIN_INBOUND_HANDLERS: Record<string, BuiltinInboundHandler> = {
  [NEXBRIDGE_SERVICE_KEY]: (ctx) => handleNexBridgeInbound(ctx),
};

export function resolveBuiltinInboundHandler(
  serviceKey: string,
): BuiltinInboundHandler | null {
  return BUILTIN_INBOUND_HANDLERS[serviceKey] ?? null;
}

export function resolveBuiltinTargetExecutor(params: {
  serviceKey: string;
  db: D1Database;
  env: WorkerBindings;
  serviceFetch?: ServiceFetchFn;
}): TargetExecutor | null {
  if (params.serviceKey === NEXBRIDGE_SERVICE_KEY) {
    return createNexBridgeTargetExecutor({
      db: params.db,
      env: params.env,
      serviceFetch: params.serviceFetch,
    });
  }
  return null;
}
