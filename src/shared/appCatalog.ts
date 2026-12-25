export type AppPurposeDirection = "inbound" | "outbound" | "bidirectional";
export type AppPurposeAccessPolicy =
  | "admin_only"
  | "bound_group"
  | "allowlist"
  | "public_contact";
export type AllowedLocationKind =
  | "private"
  | "private_topic"
  | "group"
  | "supergroup"
  | "channel";

export interface AppPurposeTemplate {
  /** Exact routeKey for fixed slots, or prefix ending with "." for repeatable slots (e.g. "nexsub.car.") */
  routeKey: string;
  label: string;
  description: string;
  direction: AppPurposeDirection;
  directionHint: string;
  allowedLocations: AllowedLocationKind[];
  defaultAccessPolicy: AppPurposeAccessPolicy;
  defaultCommands: string[];
  required: boolean;
  repeatable?: boolean;
  suffixPlaceholder?: string;
  requiresCallbackEndpoint?: boolean;
}

export const APP_CATALOG: Record<string, AppPurposeTemplate[]> = {
  nexbridge_builtin: [
    {
      routeKey: "nexbridge.inbox",
      label: "接收投稿",
      description: "在指定私聊话题或群内发送图文/笔记，NexBridge 自动暂存并弹出标签按钮。",
      direction: "inbound",
      directionHint: "接收消息",
      allowedLocations: ["private_topic", "group", "supergroup"],
      defaultAccessPolicy: "admin_only",
      defaultCommands: [],
      required: true,
    },
    {
      routeKey: "nexbridge.channel.public",
      label: "公开频道",
      description: "点击「公开同步」后，将整理好的内容发布到此公开频道。",
      direction: "outbound",
      directionHint: "发送通知",
      allowedLocations: ["channel"],
      defaultAccessPolicy: "admin_only",
      defaultCommands: [],
      required: false,
    },
    {
      routeKey: "nexbridge.channel.private",
      label: "私有频道",
      description: "点击「私有同步」后，仅发布到你个人的私有存档频道。",
      direction: "outbound",
      directionHint: "发送通知",
      allowedLocations: ["channel"],
      defaultAccessPolicy: "admin_only",
      defaultCommands: [],
      required: false,
    },
  ],
  nexsub: [
    {
      routeKey: "nexsub.admin.dm",
      label: "管理员通知",
      description: "订阅到期、账单变动与系统提醒推送到管理员私聊或专用话题。",
      direction: "outbound",
      directionHint: "发送通知",
      allowedLocations: ["private", "private_topic"],
      defaultAccessPolicy: "admin_only",
      defaultCommands: [],
      required: true,
    },
    {
      routeKey: "nexsub.car.",
      label: "订阅群（可添加多个）",
      description: "向订阅群发送续费提醒等带按钮消息，成员点击「已付款」经按钮自动回传 NexSub。",
      direction: "outbound",
      directionHint: "发送通知（含按钮回传）",
      allowedLocations: ["group", "supergroup"],
      defaultAccessPolicy: "bound_group",
      defaultCommands: [],
      required: false,
      repeatable: true,
      suffixPlaceholder: "填写分组/车队标识（如 netflix1，与 NexSub 一致）",
      requiresCallbackEndpoint: true,
    },
  ],
  nexpos: [
    {
      routeKey: "nexpos.query",
      label: "关键词查询入口",
      description: "在绑定的私聊话题或群组输入关键词，查询收银系统同步到 Cloudflare 的数据并返回结果。",
      direction: "bidirectional",
      directionHint: "收发都要",
      allowedLocations: ["private", "private_topic", "group", "supergroup"],
      defaultAccessPolicy: "admin_only",
      defaultCommands: [],
      required: true,
      requiresCallbackEndpoint: true,
    },
  ],
  nexvia: [
    {
      routeKey: "nexvia.status",
      label: "路由状态推送",
      description: "接收 NexVia 路由系统推送的在线状态、告警与网络事件通知。",
      direction: "outbound",
      directionHint: "发送通知",
      allowedLocations: ["private", "private_topic", "group", "supergroup", "channel"],
      defaultAccessPolicy: "admin_only",
      defaultCommands: [],
      required: true,
    },
  ],
};

export function getCatalogForService(serviceKey: string): AppPurposeTemplate[] {
  return APP_CATALOG[serviceKey] ?? [];
}

export function matchCatalogTemplate(
  serviceKey: string,
  routeKey: string,
): AppPurposeTemplate | null {
  const templates = getCatalogForService(serviceKey);
  for (const tpl of templates) {
    if (tpl.repeatable) {
      if (routeKey.startsWith(tpl.routeKey) && routeKey.length > tpl.routeKey.length) {
        return tpl;
      }
    } else if (tpl.routeKey === routeKey) {
      return tpl;
    }
  }
  return null;
}

export const REPEATABLE_SUFFIX_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
