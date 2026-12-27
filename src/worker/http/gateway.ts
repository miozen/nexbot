import type { Context } from "hono";
import { sha256Hex } from "../../domain/auth/crypto";
import {
  TELEGRAM_DOCUMENT_MAX_BYTES,
  validateMediaConstraints,
} from "../../domain/telegram/formatting";
import type { DeliveryJobKind, DeliveryTargetType } from "../../shared/api";
import { getActiveBot, resolveBotCredentialsById } from "../db/bots";
import { issueCallbackToken } from "../db/callbacks";
import { getInboundMediaRef } from "../db/contacts";
import { checkDatabaseWriteGate, readSystemSettings } from "../db/installation";
import { getLogicalMessage } from "../db/logicalMessages";
import {
  buildTelegramChatConversationKey,
  linkMessageDeliveryJob,
  recordMessage,
  upsertConversation,
} from "../db/messages";
import { upsertInlineMediaAsset } from "../db/media";
import {
  createDeliveryJob,
  findExistingDeliveryJob,
  getDeliveryJobWithTargets,
} from "../db/outbox";
import {
  findOutboundRouteForServiceByChat,
  getRouteByKey,
} from "../db/routes";
import {
  authenticateServiceRequest,
  checkServiceScope,
  type ServiceRecord,
} from "../db/services";
import { resolveRuntimeConfig, type WorkerBindings } from "../env";
import {
  buildInlineKeyboardMarkup,
  createGatewayTargetExecutor,
  type DispatchJobPayload,
  type DispatchTargetPayload,
  type EmailTargetPayload,
} from "../gateway/dispatcher";
import type { EmailTransport } from "../email/client";
import { processDeliveryOutbox } from "../outbox/engine";
import { TelegramApiClient, type TelegramTransport } from "../telegram/client";
import type { NexBotHonoApp } from "./app";
import { jsonErrorResponse, successEnvelope } from "./errors";

interface GatewayButtonInput {
  text: string;
  action: string;
  payload?: Record<string, unknown>;
  expiresInSeconds?: number;
  singleUse?: boolean;
  boundActorTgUserId?: string | null;
}

interface GatewayMediaInput {
  type: "photo" | "document" | "voice";
  mediaKey: string;
  captionOverflowStrategy?: string;
}

interface GatewayDispatchBody {
  routeKey?: string;
  targetChatId?: string | null;
  targetTopicId?: string | null;
  logicalMessageKey?: string | null;
  mode?: "create" | "upsert" | "edit_only";
  botPolicy?: string;
  content?: {
    text?: string;
    parseMode?: "HTML" | "MarkdownV2" | null;
    disableWebPagePreview?: boolean;
    longTextStrategy?: string;
    media?: GatewayMediaInput[];
  };
  buttons?: GatewayButtonInput[][];
  options?: {
    replyToLogicalMessageKey?: string | null;
    pin?: boolean;
    unpinOnUpdate?: boolean;
    disableNotification?: boolean;
  };
  targets?: Array<{
    targetKey: string;
    targetType?: "telegram_chat" | "email";
    routeKey?: string;
    targetChatId?: string | null;
    targetTopicId?: string | null;
    emailSubject?: string;
    emailTo?: string | null;
    contentOverride?: {
      text?: string;
      parseMode?: "HTML" | "MarkdownV2" | null;
    };
  }> | null;
  email?: {
    subject?: string;
    text?: string;
    to?: string | null;
  } | null;
}

interface GatewayPinBody {
  logicalMessageKey?: string;
  pinned?: boolean;
  disableNotification?: boolean;
}

function getWaitUntil(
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

async function authenticateGateway(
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

export function registerGatewayRoutes(
  app: NexBotHonoApp,
  options?: { transport?: TelegramTransport; emailTransport?: EmailTransport },
): void {
  // 1. POST /api/gw/v1/messages/dispatch
  app.post("/api/gw/v1/messages/dispatch", async (c) => {
    const requestId = c.get("requestId");
    const auth = await authenticateGateway(c);
    if (!auth.ok) return auth.response;

    const { db, service } = auth;
    const runtime = resolveRuntimeConfig(c.env);
    const gate = await checkDatabaseWriteGate(db, runtime.expectedSchemaVersion);
    if (!gate.compatibility.writable || !gate.installation) {
      return jsonErrorResponse(
        c,
        503,
        "MAINTENANCE_MODE",
        "系统处于维护模式或数据库版本不兼容，拒绝写入。",
        requestId,
        true,
      );
    }

    const idempotencyKey = c.req.header("Idempotency-Key")?.trim() ?? "";
    if (!idempotencyKey || idempotencyKey.length > 128) {
      return jsonErrorResponse(
        c,
        400,
        "BAD_INPUT",
        "请求头 Idempotency-Key 必填且长度不超过 128 字符。",
        requestId,
      );
    }

    let body: GatewayDispatchBody;
    try {
      body = (await c.req.json()) as GatewayDispatchBody;
    } catch {
      return jsonErrorResponse(
        c,
        400,
        "BAD_INPUT",
        "无效的 JSON 请求体。",
        requestId,
      );
    }

    const mode = body.mode ?? "create";
    if (mode !== "create" && mode !== "upsert" && mode !== "edit_only") {
      return jsonErrorResponse(
        c,
        400,
        "BAD_INPUT",
        "mode 仅支持 create、upsert 或 edit_only。",
        requestId,
      );
    }

    const requiredAction = mode === "edit_only" ? "edit" : "send";
    const actionCheck = checkServiceScope(service, { action: requiredAction });
    if (!actionCheck.ok) {
      return jsonErrorResponse(
        c,
        403,
        "FORBIDDEN_SCOPE",
        actionCheck.reason,
        requestId,
      );
    }

    const rawTargetInputs =
      body.targets && body.targets.length > 0
        ? body.targets
        : body.routeKey || body.targetChatId
          ? [
              {
                targetKey: "primary",
                targetType: "telegram_chat" as const,
                routeKey: body.routeKey,
                targetChatId: body.targetChatId,
                targetTopicId: body.targetTopicId,
              },
            ]
          : [];

    const telegramTargetInputs = rawTargetInputs.filter(
      (t) => (t.targetType ?? "telegram_chat") !== "email",
    );
    const emailTargetInputs: EmailTargetPayload[] = [];
    for (const t of rawTargetInputs) {
      if (t.targetType === "email") {
        emailTargetInputs.push({
          targetKey: t.targetKey || "email",
          subject: t.emailSubject?.trim() || `NexBot · ${service.displayName}`,
          text: t.contentOverride?.text ?? body.content?.text ?? "",
          to: t.emailTo ?? null,
        });
      }
    }
    if (body.email) {
      emailTargetInputs.push({
        targetKey: "email",
        subject: body.email.subject?.trim() || `NexBot · ${service.displayName}`,
        text: body.email.text ?? body.content?.text ?? "",
        to: body.email.to ?? null,
      });
    }

    if (telegramTargetInputs.length === 0 && emailTargetInputs.length === 0) {
      return jsonErrorResponse(
        c,
        400,
        "BAD_INPUT",
        "必须提供 routeKey、targetChatId、email 或非空 targets。",
        requestId,
      );
    }

    const activeBot = telegramTargetInputs.length > 0 ? await getActiveBot(db) : null;
    if (telegramTargetInputs.length > 0 && !activeBot) {
      return jsonErrorResponse(
        c,
        503,
        "BOT_NOT_CONFIGURED",
        "当前未配置主用机器人。",
        requestId,
        true,
      );
    }

    const text = body.content?.text ?? "";
    const mediaList = body.content?.media ?? [];
    const hasEmailText = emailTargetInputs.some((e) => e.text.trim().length > 0);
    if (!text.trim() && mediaList.length === 0 && !hasEmailText) {
      return jsonErrorResponse(
        c,
        400,
        "BAD_INPUT",
        "消息正文与媒体不能同时为空。",
        requestId,
      );
    }

    const photoMediaKeys = mediaList
      .filter((m) => m.type === "photo" && m.mediaKey)
      .map((m) => m.mediaKey);
    if (photoMediaKeys.length > 1) {
      return jsonErrorResponse(
        c,
        400,
        "BAD_INPUT",
        "单次派发最多支持 1 张托管图片（photo mediaKey）。",
        requestId,
      );
    }
    const documentMediaKey =
      mediaList.find((m) => m.type === "document" && m.mediaKey)?.mediaKey ?? null;
    const voiceMediaKey =
      mediaList.find((m) => m.type === "voice" && m.mediaKey)?.mediaKey ?? null;

    // Validate scope and route readiness for every Telegram target BEFORE issuing any callback tokens
    const validatedTargets: Array<{
      targetKey: string;
      routeKey: string;
      chatId: string;
      topicId: string | null;
      text: string;
      parseMode: "HTML" | "MarkdownV2" | null;
    }> = [];

    for (const t of telegramTargetInputs) {
      let route = t.routeKey?.trim()
        ? await getRouteByKey(db, t.routeKey.trim())
        : null;

      if (!route && t.targetChatId?.trim()) {
        route = await findOutboundRouteForServiceByChat({
          db,
          serviceKey: service.serviceKey,
          targetChatId: t.targetChatId.trim(),
          targetTopicId: t.targetTopicId ?? null,
        });
      }

      if (
        !route ||
        !route.isEnabled ||
        route.direction === "inbound" ||
        !route.targetChatId
      ) {
        return jsonErrorResponse(
          c,
          422,
          "ROUTE_NOT_READY",
          t.routeKey?.trim()
            ? `逻辑路由 ${t.routeKey} 未配置、已禁用或缺少目标会话。`
            : `目标会话 ${t.targetChatId ?? ""} 尚未绑定到应用 ${service.serviceKey}，请先在后台「应用 → 配置」中添加该位置。`,
          requestId,
        );
      }

      const routeScope = checkServiceScope(service, { routeKey: route.routeKey });
      if (!routeScope.ok) {
        return jsonErrorResponse(
          c,
          403,
          "FORBIDDEN_SCOPE",
          routeScope.reason,
          requestId,
        );
      }

      validatedTargets.push({
        targetKey: t.targetKey,
        routeKey: route.routeKey,
        chatId: route.targetChatId,
        topicId: route.targetTopicId,
        text: t.contentOverride?.text ?? text,
        parseMode:
          t.contentOverride?.parseMode !== undefined
            ? t.contentOverride.parseMode
            : (body.content?.parseMode ?? "HTML"),
      });
    }

    const totalTargets = validatedTargets.length + emailTargetInputs.length;
    const jobKind: DeliveryJobKind =
      totalTargets > 1
        ? "multi_target"
        : mode === "upsert"
          ? "upsert"
          : mode === "edit_only"
            ? "edit"
            : "send";

    // Compute deterministic request hash BEFORE issuing random callback tokens
    // so idempotent retries with buttons succeed cleanly without leaking orphan tokens
    const canonicalHashInput = JSON.stringify({
      botId: activeBot?.id ?? null,
      jobKind,
      mode,
      logicalMessageKey: body.logicalMessageKey ?? null,
      targets: validatedTargets,
      emailTargets: emailTargetInputs,
      disableWebPagePreview: body.content?.disableWebPagePreview ?? true,
      photoMediaKeys,
      documentMediaKey,
      voiceMediaKey,
      buttons: body.buttons ?? null,
      options: body.options ?? null,
    });

    const existingJob = await findExistingDeliveryJob(
      db,
      service.serviceKey,
      idempotencyKey,
    );
    if (existingJob) {
      const expectedHash = await sha256Hex(canonicalHashInput);
      if (existingJob.request_hash !== expectedHash) {
        return jsonErrorResponse(
          c,
          409,
          "IDEMPOTENCY_CONFLICT",
          "相同 Idempotency-Key 被用于不同的请求载荷。",
          requestId,
        );
      }
      return c.json(
        successEnvelope(
          {
            jobId: existingJob.id,
            status: existingJob.status,
            logicalMessageKey: body.logicalMessageKey ?? null,
            replayed: true,
          },
          requestId,
        ),
        202,
      );
    }

    const resolvedTargets: Record<string, DispatchTargetPayload> = {};
    const resolvedEmailTargets: Record<string, EmailTargetPayload> = {};
    const jobTargetSpecs: Array<{
      targetKey: string;
      targetType: DeliveryTargetType;
    }> = [];

    for (const vt of validatedTargets) {
      // Issue opaque callback tokens for buttons on this target
      const issuedTokens: string[] = [];
      let replyMarkup;
      if (body.buttons && body.buttons.length > 0 && activeBot) {
        const kbRows: Array<Array<{ text: string; callbackData: string }>> = [];
        for (const row of body.buttons) {
          const kbRow: Array<{ text: string; callbackData: string }> = [];
          for (const btn of row) {
            if (!btn.text?.trim() || !btn.action?.trim()) continue;
            const token = await issueCallbackToken({
              db,
              serviceKey: service.serviceKey,
              botId: activeBot.id,
              action: btn.action.trim(),
              payload: btn.payload ?? {},
              boundChatId: vt.chatId,
              boundTopicId: vt.topicId,
              boundActorTgUserId: btn.boundActorTgUserId ?? null,
              singleUse: Boolean(btn.singleUse),
              runtimeEpoch: gate.installation.runtimeEpoch,
              expiresInSeconds: btn.expiresInSeconds,
            });
            issuedTokens.push(token);
            kbRow.push({ text: btn.text.trim(), callbackData: token });
          }
          if (kbRow.length > 0) kbRows.push(kbRow);
        }
        replyMarkup = buildInlineKeyboardMarkup(kbRows);
      }

      resolvedTargets[vt.targetKey] = {
        targetKey: vt.targetKey,
        routeKey: vt.routeKey,
        chatId: vt.chatId,
        topicId: vt.topicId,
        text: vt.text,
        parseMode: vt.parseMode,
        disableWebPagePreview: body.content?.disableWebPagePreview ?? true,
        photoMediaKeys,
        documentMediaKey,
        voiceMediaKey,
        replyMarkup,
        issuedTokens,
        replyToLogicalMessageKey: body.options?.replyToLogicalMessageKey ?? null,
        pin: Boolean(body.options?.pin),
        unpinOnUpdate: Boolean(body.options?.unpinOnUpdate),
        disableNotification: Boolean(body.options?.disableNotification),
      };

      jobTargetSpecs.push({
        targetKey: vt.targetKey,
        targetType: "telegram_chat",
      });
    }

    for (const et of emailTargetInputs) {
      resolvedEmailTargets[et.targetKey] = et;
      jobTargetSpecs.push({
        targetKey: et.targetKey,
        targetType: "email",
      });
    }

    const jobPayload: DispatchJobPayload = {
      mode,
      runtimeEpoch: gate.installation.runtimeEpoch,
      targets: resolvedTargets,
      emailTargets:
        Object.keys(resolvedEmailTargets).length > 0
          ? resolvedEmailTargets
          : undefined,
    };

    // Persist unified message record BEFORE creating delivery job (message & delivery separation)
    let recordedMessageId: string | null = null;
    if (mode !== "edit_only") {
      const primaryTg = validatedTargets[0];
      const primaryEmail = emailTargetInputs[0];
      const convId =
        primaryTg && activeBot
          ? await upsertConversation({
              db,
              botId: activeBot.id,
              channelType: primaryTg.topicId ? "telegram_topic" : "gateway",
              conversationKey: buildTelegramChatConversationKey(
                activeBot.id,
                primaryTg.chatId,
                primaryTg.topicId,
              ),
              externalChatId: primaryTg.chatId,
              externalTopicId: primaryTg.topicId,
              title: service.displayName,
              subtitle: primaryTg.topicId
                ? `应用消息 · ${primaryTg.routeKey}`
                : `应用消息 · ${service.serviceKey}`,
            })
          : await upsertConversation({
              db,
              botId: null,
              channelType: "gateway",
              conversationKey: `gateway:${service.serviceKey}`,
              title: service.displayName,
              subtitle: "应用消息 · Email",
            });

      recordedMessageId = await recordMessage({
        db,
        conversationId: convId,
        direction: "outbound",
        sourceChannel: "gateway",
        senderType: "service",
        senderId: service.serviceKey,
        senderName: service.displayName,
        bodyText: primaryTg?.text ?? primaryEmail?.text ?? text,
        mediaMeta: mediaList.map((m) => ({ kind: m.type })),
        telegramChatId: primaryTg?.chatId ?? null,
        telegramTopicId: primaryTg?.topicId ?? null,
      });
    }

    const created = await createDeliveryJob({
      db,
      serviceKey: service.serviceKey,
      idempotencyKey,
      botId: activeBot?.id ?? null,
      jobKind,
      logicalMessageKey: body.logicalMessageKey ?? null,
      messageId: recordedMessageId,
      payload: jobPayload as unknown as Record<string, unknown>,
      requestHashInput: canonicalHashInput,
      targets: jobTargetSpecs,
    });

    if (!created.ok) {
      return jsonErrorResponse(
        c,
        409,
        "IDEMPOTENCY_CONFLICT",
        created.message,
        requestId,
      );
    }

    if (recordedMessageId) {
      await linkMessageDeliveryJob(db, recordedMessageId, created.jobId);
    }

    if (!created.replayed && !gate.installation.automationPaused) {
      const waitUntil = getWaitUntil(c);
      const dispatchTask = processDeliveryOutbox({
        db,
        env: c.env,
        executor: createGatewayTargetExecutor({
          db,
          env: c.env,
          emailTransport: options?.emailTransport,
        }),
        transport: options?.transport,
        emailTransport: options?.emailTransport,
        limit: 5,
      });
      if (waitUntil) {
        waitUntil(dispatchTask);
      } else {
        await dispatchTask;
      }
    }

    return c.json(
      successEnvelope(
        {
          jobId: created.jobId,
          status: created.status,
          logicalMessageKey: body.logicalMessageKey ?? null,
          replayed: created.replayed,
        },
        requestId,
      ),
      202,
    );
  });

  // 2. POST /api/gw/v1/messages/pin
  app.post("/api/gw/v1/messages/pin", async (c) => {
    const requestId = c.get("requestId");
    const auth = await authenticateGateway(c);
    if (!auth.ok) return auth.response;

    const { db, service } = auth;
    const scopeCheck = checkServiceScope(service, { action: "pin" });
    if (!scopeCheck.ok) {
      return jsonErrorResponse(
        c,
        403,
        "FORBIDDEN_SCOPE",
        scopeCheck.reason,
        requestId,
      );
    }

    const runtime = resolveRuntimeConfig(c.env);
    const gate = await checkDatabaseWriteGate(db, runtime.expectedSchemaVersion);
    if (!gate.compatibility.writable || !gate.installation) {
      return jsonErrorResponse(
        c,
        503,
        "MAINTENANCE_MODE",
        "系统处于维护模式或数据库版本不兼容。",
        requestId,
        true,
      );
    }

    let body: GatewayPinBody;
    try {
      body = (await c.req.json()) as GatewayPinBody;
    } catch {
      return jsonErrorResponse(c, 400, "BAD_INPUT", "无效的 JSON 请求体。", requestId);
    }

    const logicalMessageKey = body.logicalMessageKey?.trim() ?? "";
    if (!logicalMessageKey || typeof body.pinned !== "boolean") {
      return jsonErrorResponse(
        c,
        400,
        "BAD_INPUT",
        "必须提供 logicalMessageKey 和布尔值 pinned。",
        requestId,
      );
    }

    const activeBot = await getActiveBot(db);
    if (!activeBot) {
      return jsonErrorResponse(
        c,
        503,
        "BOT_NOT_CONFIGURED",
        "当前未配置主用机器人。",
        requestId,
        true,
      );
    }

    const lmsg = await getLogicalMessage({
      db,
      serviceKey: service.serviceKey,
      logicalMessageKey,
      botId: activeBot.id,
    });
    if (!lmsg) {
      return jsonErrorResponse(
        c,
        404,
        "NOT_FOUND",
        "未找到对应的逻辑消息映射。",
        requestId,
      );
    }

    const idempotencyKey =
      c.req.header("Idempotency-Key")?.trim() ||
      `pin:${logicalMessageKey}:${body.pinned}:${crypto.randomUUID().slice(0, 8)}`;

    const jobPayload: DispatchJobPayload = {
      mode: "pin",
      runtimeEpoch: gate.installation.runtimeEpoch,
      targets: {},
      pinAction: {
        logicalMessageKey,
        pinned: body.pinned,
        disableNotification: body.disableNotification ?? true,
      },
    };

    const created = await createDeliveryJob({
      db,
      serviceKey: service.serviceKey,
      idempotencyKey,
      botId: activeBot.id,
      jobKind: "pin",
      logicalMessageKey,
      payload: jobPayload as unknown as Record<string, unknown>,
    });

    if (!created.ok) {
      return jsonErrorResponse(c, 409, "IDEMPOTENCY_CONFLICT", created.message, requestId);
    }

    if (!created.replayed && !gate.installation.automationPaused) {
      const waitUntil = getWaitUntil(c);
      const task = processDeliveryOutbox({
        db,
        env: c.env,
        executor: createGatewayTargetExecutor({ db, env: c.env }),
        transport: options?.transport,
        limit: 5,
      });
      if (waitUntil) waitUntil(task);
      else await task;
    }

    return c.json(
      successEnvelope(
        {
          jobId: created.jobId,
          status: created.status,
          logicalMessageKey,
          replayed: created.replayed,
        },
        requestId,
      ),
      202,
    );
  });

  // 3. GET /api/gw/v1/jobs/:jobId
  app.get("/api/gw/v1/jobs/:jobId", async (c) => {
    const requestId = c.get("requestId");
    const auth = await authenticateGateway(c);
    if (!auth.ok) return auth.response;

    const loaded = await getDeliveryJobWithTargets(auth.db, c.req.param("jobId"));
    if (!loaded || loaded.job.service_key !== auth.service.serviceKey) {
      return jsonErrorResponse(c, 404, "NOT_FOUND", "通信任务不存在。", requestId);
    }

    return c.json(
      successEnvelope(
        {
          jobId: loaded.job.id,
          botId: loaded.job.bot_id,
          jobKind: loaded.job.job_kind,
          logicalMessageKey: loaded.job.logical_message_key,
          status: loaded.job.status,
          attempts: loaded.job.attempts,
          maxAttempts: loaded.job.max_attempts,
          lastError: loaded.job.last_error,
          createdAt: loaded.job.created_at,
          updatedAt: loaded.job.updated_at,
          completedAt: loaded.job.completed_at,
          targets: loaded.targets.map((t) => ({
            targetKey: t.target_key,
            targetType: t.target_type,
            status: t.status,
            attempts: t.attempts,
            lastError: t.last_error,
            updatedAt: t.updated_at,
          })),
        },
        requestId,
      ),
      200,
    );
  });

  // 4. GET /api/gw/v1/targets/lookup-member?tgUserId=...&routeKey=...
  app.get("/api/gw/v1/targets/lookup-member", async (c) => {
    const requestId = c.get("requestId");
    const auth = await authenticateGateway(c);
    if (!auth.ok) return auth.response;

    const tgUserId = c.req.query("tgUserId")?.trim() ?? "";
    const routeKey = c.req.query("routeKey")?.trim() ?? "";
    if (!tgUserId || !routeKey) {
      return jsonErrorResponse(
        c,
        400,
        "BAD_INPUT",
        "查询参数 tgUserId 与 routeKey 均为必填。",
        requestId,
      );
    }

    const scopeCheck = checkServiceScope(auth.service, { routeKey });
    if (!scopeCheck.ok) {
      return jsonErrorResponse(c, 403, "FORBIDDEN_SCOPE", scopeCheck.reason, requestId);
    }

    const route = await getRouteByKey(auth.db, routeKey);
    if (!route || !route.isEnabled || !route.targetChatId) {
      return jsonErrorResponse(
        c,
        422,
        "ROUTE_NOT_READY",
        `逻辑路由 ${routeKey} 未就绪。`,
        requestId,
      );
    }

    const activeBot = await getActiveBot(auth.db);
    if (!activeBot) {
      return jsonErrorResponse(
        c,
        503,
        "BOT_NOT_CONFIGURED",
        "当前未配置主用机器人。",
        requestId,
        true,
      );
    }

    const creds = await resolveBotCredentialsById(auth.db, c.env, activeBot.id);
    if (!creds) {
      return jsonErrorResponse(
        c,
        503,
        "BOT_NOT_CONFIGURED",
        "主用机器人凭据不可用。",
        requestId,
        true,
      );
    }

    const client = new TelegramApiClient({
      botToken: creds.botToken,
      baseUrl: c.env.TELEGRAM_API_BASE_URL,
      transport: options?.transport,
    });
    const memberRes = await client.getChatMember(route.targetChatId, tgUserId);
    if (!memberRes.ok) {
      return jsonErrorResponse(
        c,
        memberRes.outcome === "retryable" ? 503 : 422,
        "TELEGRAM_API_ERROR",
        memberRes.description,
        requestId,
        memberRes.outcome === "retryable",
      );
    }

    return c.json(
      successEnvelope(
        {
          routeKey,
          chatId: route.targetChatId,
          status: memberRes.result.status,
          user: {
            id: String(memberRes.result.user.id),
            username: memberRes.result.user.username ?? null,
            firstName: memberRes.result.user.first_name,
            lastName: memberRes.result.user.last_name ?? null,
            isBot: Boolean(memberRes.result.user.is_bot),
          },
        },
        requestId,
      ),
      200,
    );
  });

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
