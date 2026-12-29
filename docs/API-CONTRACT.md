# NexBot 服务接入与通信协议（API-CONTRACT）

- 版本：v1.0（NB-01 详细设计）
- 协议版本前缀：`/api/gw/v1/*`（网关服务接入协议，与管理后台 `/api/v1/*` 严格分离）
- 适用对象：NexSub、NexPOS、NexVia、第三方服务及内置模块契约

---

## 1. 接入方式与认证规范

### 1.1 双接入通道

| 通道 | 适用场景 | 传输方式 | 认证方式 |
| --- | --- | --- | --- |
| **Cloudflare Service Bindings（优先）** | 同账号 Worker（如 NexSub） | `env.NEXBOT.fetch("https://nexbot.internal/api/gw/v1/...")` | 仍须携带 `Authorization: Bearer <service_token>` 与 `X-NexBot-Service: <service_key>`（防误绑定越权） |
| **HTTP API（动态可配）** | 外部服务、脚本、第三方工具 | `HTTPS POST/GET https://<nexbot-host>/api/gw/v1/...` | `Authorization: Bearer <service_token>` + `X-NexBot-Service: <service_key>` |

> 注：NexBot 推向业务服务的**入站回调/事件**同样支持 Service Binding（若已在 `wrangler.jsonc` 声明绑定名）或 HTTPS Webhook，并附加 `X-NexBot-Timestamp` 与 `X-NexBot-Signature: sha256=<hmac>`（基于该服务独立的回调签名密钥），供业务方验签并防重放（默认允许 ±300 秒时间窗）。

### 1.2 作用域限制与版本兼容

- 每个在后台「服务接入」注册的服务均绑定明确的能力白名单：`allowed_route_keys`（允许推送/管理的逻辑路由键）、`allowed_actions`（如 `send`, `edit`, `pin`, `media_read`, `media_write`, `callback_handle`）。越权调用返回 `403 FORBIDDEN_SCOPE`。
- **版本兼容原则**：`/api/gw/v1/*` 内仅允许向后兼容的字段新增（忽略未知字段）；破坏性变更必须升级路径版本至 `v2`。

### 1.3 统一响应包络与错误码

成功响应：
```json
{
  "ok": true,
  "requestId": "req_01J...",
  "data": { ... }
}
```

错误响应：
```json
{
  "ok": false,
  "error": {
    "code": "FORBIDDEN_SCOPE",
    "message": "服务无权访问该逻辑路由键",
    "retryable": false,
    "requestId": "req_01J..."
  }
}
```

标准错误码：`UNAUTHORIZED` (401)、`FORBIDDEN_SCOPE` (403)、`NOT_FOUND` (404)、`BAD_INPUT` (400)、`IDEMPOTENCY_CONFLICT` (409)、`ROUTE_NOT_READY` (422)、`BOT_NOT_CONFIGURED` (503)、`MAINTENANCE_MODE` (503)、`RATE_LIMITED` (429)、`INTERNAL_ERROR` (500)。

---

## 2. 出站消息与交互能力接口（业务服务 → NexBot）

### 2.1 发送或原地更新消息（核心出站接口）

`POST /api/gw/v1/messages/dispatch`

Headers：`Idempotency-Key: <unique_key>`（必填，同一服务内唯一；重复提交同载荷返回原任务结果，不同载荷返回 `409 IDEMPOTENCY_CONFLICT`）。

请求体：
```json
{
  "routeKey": "nexsub.car.family_4k",
  "logicalMessageKey": "nexsub:batch:bb_123",
  "mode": "upsert",
  "botPolicy": "active_primary",
  "content": {
    "text": "<b>账单播报</b>...",
    "parseMode": "HTML",
    "disableWebPagePreview": true,
    "longTextStrategy": "split_lines",
    "media": [
      {
        "type": "photo",
        "mediaKey": "nexsub:qr:qr_01",
        "captionOverflowStrategy": "text_then_reply_media"
      }
    ]
  },
  "buttons": [
    [
      {
        "text": "✅ 我已付款 · 张三",
        "action": "pay_bill",
        "payload": { "billId": "bill_01", "batchId": "bb_123", "memberId": "mem_01", "expectedVersion": 2 },
        "expiresInSeconds": 2592000
      }
    ]
  ],
  "options": {
    "replyToLogicalMessageKey": null,
    "pin": true,
    "unpinOnUpdate": false,
    "disableNotification": false
  },
  "targets": null
}
```

关键语义：
- **`mode`**：`create`（始终新发）、`upsert`（若 `logicalMessageKey` 在当前生效机器人与目标下已有映射则原地编辑，否则新发，落实 NB-D20；若原消息被话题自动清理删除，对应 `logical_messages` 映射会同步移除，下次 `upsert` 将自动发新消息）、`edit_only`（仅原地编辑）。
- **投递连续性与失败提醒**：Outbox 持锁期间循环派发到期任务（单轮上限 10 条），并在释放租约后复检一次避免漏掉释放前瞬间入队的通知；若本轮有任务新进入 `dead` / `unknown` / `partial`（含租约过期回收为 `unknown`），网关将合并发送一条直达管理员私聊的提醒（不进 Outbox 队列）。
- **管理端话题改名与自动清理**：`PATCH /api/v1/chats/:id` 支持 `autoDeleteHours`（`null | 6 | 24 | 47`，访客私信话题不可设；改回 `null` 清空该话题待删记录）；当存在 `topicId` 且 `topicTitle` 变更时，先调用 Telegram `editForumTopic`，成功后再写入数据库。
- **不透明按钮**：业务方仅提交 `action` 与业务 `payload`，NexBot 自动签发 ≤64B 不透明 `callback_data` Token 存入 D1，业务方无需管理 Telegram 回调字长限制。
- **多目标派发**：可选传 `targets: [{ targetKey, routeKey, contentOverride? }]`，用于单任务多目标独立状态追踪。

响应（`202 Accepted`）：
```json
{
  "ok": true,
  "requestId": "req_...",
  "data": {
    "jobId": "job_01J...",
    "status": "pending",
    "logicalMessageKey": "nexsub:batch:bb_123",
    "replayed": false
  }
}
```

### 2.2 消息置顶 / 取消置顶

`POST /api/gw/v1/messages/pin`
```json
{
  "logicalMessageKey": "nexsub:batch:bb_123",
  "pinned": false,
  "disableNotification": true
}
```

### 2.3 任务状态查询与人工操作查询

- `GET /api/gw/v1/jobs/:jobId`：返回任务总状态（`pending / leased / sent / partial / retry / unknown / dead / cancelled`）及每个目标的状态、尝试次数、脱敏错误信息与 `completedAt`。
- `GET /api/gw/v1/targets/lookup-member?tgUserId=123456&routeKey=...`：由 NexBot 代表业务服务查询群成员状态与最新昵称（替代 NexSub `lookup.ts` 直调 `getChatMember`），不暴露 Bot Token。

---

## 3. 媒体上传与下载协议

### 3.1 上传源媒体（业务服务 → NexBot）

`PUT /api/gw/v1/media/:mediaKey`（`Content-Type: image/png | image/jpeg | image/webp | application/octet-stream`，Header 可选 `X-NexBot-Filename`、`X-NexBot-Retention: ephemeral | reusable`，大小受 Telegram 上限约束：图片 ≤10 MB，文档 ≤50 MB，且受 Worker 单请求内存限制建议 ≤15 MB）。

- `reusable`（如 NexSub 收款二维码）：保存源二进制或允许业务方在缓存失效时按回调重新提供，网关按 `(bot_id, media_key)` 缓存 `file_id`，切换 Bot 自动重传。
- `ephemeral`（如加密备份 `.nxbk`）：仅用于单次派发，发送成功或 TTL（默认 24 小时）到期后立即清理。

### 3.2 下载入站媒体（业务服务/模块 ← NexBot）

`GET /api/gw/v1/media/inbound/:mediaRefId`

- 仅当该 `mediaRefId` 归属于路由至当前服务的入站事件时放行；NexBot 内部使用对应 `bot_id` 的 Token 调用 `getFile` 流式代理下载（≤20 MB）并返回原始二进制与 `Content-Type`、`X-Telegram-Filename`，业务服务零接触 Bot Token。

---

## 4. 入站事件与回调推送协议（NexBot → 业务服务）

### 4.1 标准化入站事件结构（统一 `POST /api/v1/nexbot/inbound`）

- HTTP 模式：`POST <service.endpoint>/inbound`（统一推荐 `endpointUrl` 填写 `https://<业务域名>/api/v1/nexbot`；若末尾已带 `/inbound` 网关自动兼容不重复拼接）。
- Service Binding 模式：统一调用 `POST https://service.internal/api/v1/nexbot/inbound`。

```json
{
  "protocolVersion": "1.0",
  "eventId": "evt_01J...",
  "eventType": "message | command | media_group | callback_query | chat_member | my_chat_member",
  "occurredAt": "2026-12-24T12:00:00.000Z",
  "bot": { "botId": "bot_main", "botUsername": "nexzen_bot" },
  "route": { "routeKey": "nexsub.group.family_4k", "chatType": "supergroup", "chatId": "-100123456", "topicId": "42" },
  "actor": {
    "tgUserId": "10001",
    "tgUsername": "alice",
    "tgDisplayName": "Alice",
    "isAdmin": false
  },
  "message": {
    "messageId": "901",
    "logicalMessageKey": "nexsub:batch:bb_123",
    "text": "/register",
    "command": "register",
    "commandArgs": "",
    "media": [
      { "mediaRefId": "mref_01", "kind": "photo", "mimeType": "image/jpeg", "fileSize": 123456 }
    ]
  },
  "callback": {
    "callbackQueryId": "cbq_99",
    "token": "tkn_opaque",
    "action": "pay_bill",
    "payload": { "billId": "bill_01", "batchId": "bb_123", "memberId": "mem_01", "expectedVersion": 2 }
  }
}
```

### 4.2 同步查询与回调即时应答协议

当 `eventType` 为 `callback_query` 或 `command` 时，业务服务在 3 秒超时内可返回同步响应，由 NexBot 立即回写 Telegram：

```json
{
  "ok": true,
  "callbackAnswer": {
    "text": "✅ 已确认付款",
    "showAlert": false
  },
  "reply": {
    "mode": "reply_or_edit",
    "text": "可选即时回复文本",
    "parseMode": "HTML"
  },
  "consumeToken": true
}
```

- **超时与失败释放**：若业务服务在 3 秒内未返回或返回非 2xx 错误，NexBot 立即释放该一次性按钮的已消费标记，并执行 `answerCallbackQuery` 提示“提交未确认，请再点一次”，允许用户重试而不会锁死按钮（同步回调链路不做后台静默重投）。
- **幂等要求**：因用户重试或网络超时可能导致业务服务收到重复回调，业务服务必须执行幂等去重，防止重复记账或重复扣款；对于多人共用的群内按钮，去重键不得仅依赖 `callback.token`，应结合点击人（`actor.tgUserId`）与业务对象标识（如 `billId`）。

---

## 5. 第三方原生工具兼容边界

仅支持原生 Telegram Bot API 的第三方工具无法零改造直接接入 NexBot；如需接入，可在「服务接入」配置独立接入密钥并通过轻薄适配脚本调用 `POST /api/gw/v1/messages/dispatch`（规划在 NB-09 逐项评估，不在第一版伪装原生 Telegram API 代理）。
