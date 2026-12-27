export interface ServiceItem {
  id: string;
  serviceKey: string;
  displayName: string;
  kind: "builtin" | "service_binding" | "http";
  bindingName: string | null;
  endpointUrl: string | null;
  allowedActions: string[];
  allowedRouteKeys: string[];
  isEnabled: boolean;
  bindingSummary?: {
    boundCount: number;
    requiredCount: number;
    missingRequired: number;
    status: "ready" | "incomplete" | "disabled";
  };
}

export interface ChatOption {
  id: string;
  chat_id: string;
  topic_id: string | null;
  chat_type: string;
  title: string;
  topic_title: string;
  source?: "business" | "visitor_contact";
}

export const ACTION_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "send", label: "发送消息" },
  { value: "edit", label: "编辑消息" },
  { value: "pin", label: "置顶消息" },
  { value: "media_read", label: "读取媒体" },
  { value: "media_write", label: "上传媒体" },
  { value: "callback_handle", label: "处理按钮回调" },
];

export function kindLabel(k: ServiceItem["kind"]): string {
  if (k === "builtin") return "内置模块";
  if (k === "service_binding") return "Worker 直连";
  return "HTTP 接口";
}

export function chatTypeLabel(chatType: string): string {
  if (chatType === "private_topic") return "私聊话题";
  if (chatType === "supergroup") return "超级群";
  if (chatType === "group") return "普通群";
  if (chatType === "channel") return "频道";
  if (chatType === "private") return "私聊";
  return chatType;
}
