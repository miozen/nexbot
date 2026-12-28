import { sha256Hex } from "../../../domain/auth/crypto";
import type { DeliveryJobKind, DeliveryTargetType } from "../../../shared/api";
import { getActiveBot } from "../../db/bots";
import { issueCallbackToken } from "../../db/callbacks";
import { checkDatabaseWriteGate } from "../../db/installation";
import { getLogicalMessage } from "../../db/logicalMessages";
import {
  buildTelegramChatConversationKey,
  linkMessageDeliveryJob,
  recordMessage,
  upsertConversation,
} from "../../db/messages";
import {
  createDeliveryJob,
  findExistingDeliveryJob,
} from "../../db/outbox";
import {
  findOutboundRouteForServiceByChat,
  getRouteByKey,
} from "../../db/routes";
import { checkServiceScope } from "../../db/services";
import { resolveRuntimeConfig } from "../../env";
import {
  buildInlineKeyboardMarkup,
  createGatewayTargetExecutor,
  type DispatchJobPayload,
  type DispatchTargetPayload,
  type EmailTargetPayload,
} from "../../gateway/dispatcher";
import { processDeliveryOutbox } from "../../outbox/engine";
import type { NexBotHonoApp } from "../app";
import { jsonErrorResponse, successEnvelope } from "../errors";
import {
  authenticateGateway,
  getWaitUntil,
  type GatewayRouteOptions,
} from "./auth";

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

export function registerGatewayMessageRoutes(
  app: NexBotHonoApp,
  options?: GatewayRouteOptions,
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
            : body.content?.parseMode !== undefined
              ? body.content.parseMode
              : "HTML",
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
}
