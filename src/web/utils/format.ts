export function formatLocalDateTime(iso: string | null | undefined): string {
  if (!iso) return "-";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso.slice(0, 19).replace("T", " ");
  const dt = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
}

export function auditActorLabel(actor: string): string {
  const map: Record<string, string> = {
    owner: "管理员",
    admin: "管理员",
    system: "系统",
    telegram: "Telegram",
    cron: "定时任务",
  };
  return map[actor] ?? actor;
}

export function auditActionLabel(action: string): string {
  const map: Record<string, string> = {
    "auth.setup": "初始化管理员密码",
    "auth.login": "管理员登录",
    "auth.logout": "退出登录",
    "auth.password.change": "修改密码",
    "auth.recover": "恢复管理员密码",
    "auth.sessions.revoke": "注销全部会话",
    "bot.register": "登记机器人",
    "bot.update": "更新机器人",
    "bot.status.update": "变更机器人状态",
    "bot.switch": "切换主机器人",
    "bot.webhook.register": "注册 Webhook",
    "chat.create": "新增收发位置",
    "chat.update": "更新收发位置",
    "chat.delete": "删除收发位置",
    "service.register": "接入应用",
    "service.update": "更新应用配置",
    "service.rotate_token": "轮换应用令牌",
    "route.create": "新增消息去向",
    "route.update": "更新消息去向",
    "route.delete": "删除消息去向",
    "contact.block": "拉黑访客",
    "contact.unblock": "解除访客拉黑",
    "settings.update": "更新系统设置",
    "admin.bind": "绑定管理员 Telegram",
    "admin.bind_code.create": "生成管理员绑定码",
    "nexbridge.memos_config.update": "更新 Memos 配置",
    "delivery_job.manual_sent": "人工标记已送达",
    "delivery_job.manual_retry": "人工重试任务",
    "delivery_job.manual_cancelled": "人工取消任务",
    "delivery_job.migrate": "人工迁移任务",
  };
  return map[action] ?? action;
}

export function cronStatusLabel(status: string): string {
  const map: Record<string, string> = {
    succeeded: "正常",
    running: "运行中",
    partial_failed: "部分异常",
    failed: "失败",
    skipped_paused: "已暂停",
    skipped_maintenance: "维护跳过",
    skipped_lease: "并发跳过",
  };
  return map[status] ?? status;
}

export function jobKindLabel(kind: string): string {
  const map: Record<string, string> = {
    send: "发送消息",
    upsert: "发送/更新",
    edit: "更新消息",
    pin: "置顶操作",
    multi_target: "多目标同步",
    contact_relay: "访客私信中转",
  };
  return map[kind] ?? kind;
}

export function targetKeyLabel(targetKey: string): string {
  const map: Record<string, string> = {
    primary: "Telegram 消息",
    memos: "Memos 笔记",
    tg_channel: "Telegram 频道",
    channel_pub: "公开频道",
    channel_prv: "私有频道",
  };
  return map[targetKey] ?? targetKey;
}

export function targetStatusLabel(status: string): string {
  const map: Record<string, string> = {
    pending: "排队中",
    sent: "成功",
    retry: "等待重试",
    unknown: "结果未知",
    failed: "失败",
    skipped: "已跳过",
  };
  return map[status] ?? status;
}
