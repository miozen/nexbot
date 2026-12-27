export type ApiErrorCode =
  | "BAD_INPUT"
  | "UNAUTHORIZED"
  | "FORBIDDEN_SCOPE"
  | "NOT_FOUND"
  | "CONFLICT"
  | "IDEMPOTENCY_CONFLICT"
  | "ROUTE_NOT_READY"
  | "BOT_NOT_CONFIGURED"
  | "TELEGRAM_API_ERROR"
  | "MAINTENANCE_MODE"
  | "RATE_LIMITED"
  | "INTERNAL_ERROR";

export interface ApiSuccess<T> {
  ok: true;
  data: T;
  requestId: string;
}

export interface ApiErrorBody {
  ok: false;
  error: {
    code: ApiErrorCode;
    message: string;
    retryable?: boolean;
    requestId: string;
  };
}

export type ApiResponse<T> = ApiSuccess<T> | ApiErrorBody;

export type SchemaHealthState =
  | "compatible"
  | "uninitialized"
  | "incompatible"
  | "maintenance"
  | "unknown";

export interface HealthStatusData {
  service: "nexbot";
  status: "ok" | "degraded";
  environment: string;
  appVersion: string;
  checks: {
    database: "connected" | "unbound" | "error";
    schema: SchemaHealthState;
    schemaVersion: number | null;
    expectedSchemaVersion: number;
    maintenanceMode: boolean | null;
    automationPaused: boolean | null;
    activeBotId: string | null;
  };
  timestamp: string;
}

export type BotRole = "primary" | "backup" | "other";
export type BotStatus = "active" | "standby" | "disabled" | "error";

export interface BotSummary {
  id: string;
  botKey: string;
  displayName: string;
  role: BotRole;
  tgBotId: string | null;
  tgUsername: string | null;
  hasTopicsEnabled: boolean;
  webhookUrl: string | null;
  webhookVerifiedAt: string | null;
  status: BotStatus;
  botTokenHint: string | null;
  createdAt: string;
  updatedAt: string;
}

export type DeliveryJobKind =
  | "send"
  | "upsert"
  | "edit"
  | "pin"
  | "multi_target"
  | "contact_relay"
  | "web_reply";

export type DeliveryJobStatus =
  | "pending"
  | "leased"
  | "sent"
  | "partial"
  | "retry"
  | "unknown"
  | "dead"
  | "cancelled";

export type DeliveryTargetType =
  | "telegram_chat"
  | "telegram_channel"
  | "memos"
  | "service_webhook"
  | "email";

export type DeliveryTargetStatus =
  | "pending"
  | "sent"
  | "retry"
  | "unknown"
  | "failed"
  | "skipped";

export type InboundEventType =
  | "message"
  | "command"
  | "media_group"
  | "callback_query"
  | "chat_member"
  | "my_chat_member"
  | "group_migration"
  | "forum_topic_event"
  | "unknown";

export type InboundEventStatus =
  | "pending"
  | "processing"
  | "done"
  | "failed"
  | "ignored";

export interface NormalizedInboundMedia {
  kind: "photo" | "document" | "voice";
  fileId: string;
  fileUniqueId: string;
  mimeType: string | null;
  filename: string | null;
  fileSize: number | null;
}

export interface NormalizedInboundEvent {
  botId: string;
  botKey: string;
  updateId: number;
  eventType: InboundEventType;
  occurredAt: string;
  chat: {
    chatId: string;
    chatType: string;
    title: string | null;
    topicId: string | null;
    topicTitle?: string | null;
  } | null;
  actor: {
    tgUserId: string;
    tgUsername: string | null;
    tgDisplayName: string;
    isBot: boolean;
  } | null;
  message: {
    messageId: string;
    replyToMessageId?: string | null;
    text: string;
    command: string | null;
    commandArgs: string;
    mediaGroupId: string | null;
    media: NormalizedInboundMedia[];
    migrateToChatId: string | null;
    migrateFromChatId: string | null;
  } | null;
  callback: {
    callbackQueryId: string;
    data: string;
    messageId: string | null;
    chatId: string | null;
    topicId: string | null;
  } | null;
}
