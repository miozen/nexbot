# NexBot 第三方应用开发对接指南（NexSub / NexPOS / NexVia）

- 适用网关协议：`/api/gw/v1/*`（完整字段定义见 [API-CONTRACT.md](./API-CONTRACT.md)）
- 适用业务系统：**NexSub（订阅管理）**、**NexPOS（收银系统）**、**NexVia（路由系统）** 及其他外部脚本/Worker

---

## 一、接入前必读：NexBot 的职责边界

NexBot 作为统一的 Telegram 消息网关，负责：
- 托管主/备 Telegram Bot Token（AES-GCM 加密），业务系统**零接触 Bot Token**；
- 统一接收 Telegram Webhook、按「收发位置」路由、自动处理长文本拆分、失败重试与多目标状态追踪；
- 将 Telegram 按钮回调（`callback_data` ≤ 64B）抽象为不透明 Token，业务系统可直接传递任意 JSON `payload`。

业务系统只需关注自己的业务逻辑，通过以下两条标准化链路与 NexBot 通信：
1. **发消息给 Telegram（出站）**：业务系统调用 `POST https://<nexbot-host>/api/gw/v1/messages/dispatch`
2. **收来自 Telegram 的消息或按钮点击（入站）**：NexBot 向业务系统推送 `POST <endpointUrl>/inbound`

> **统一入站约定**：全系列业务（NexSub / NexPOS 等）统一将入站接口挂载在 **`POST /api/v1/nexbot/inbound`**。
> - **HTTP 模式**：在 NexBot 后台填写 `https://<业务域名>/api/v1/nexbot`（NexBot 会自动拼接 `/inbound`；若不慎带上 `/inbound` 也会自动去重，不会拼出 `/inbound/inbound`）。
> - **Cloudflare Service Binding（Worker 直连）模式**：NexBot 自动请求 `POST https://service.internal/api/v1/nexbot/inbound`，与 HTTP 模式完全对齐，切换零改动。

---

## 二、在 NexBot 后台获取凭据与绑定位置

1. **接入应用**：进入 NexBot 后台 → **配置流程 → 应用** → 点击 **+ 接入应用**，选择对应预设（或自定义名称）：
   - **纯推送类应用**（如 NexVia）：回调地址留空即可。
   - **需要接收消息或按钮点击的应用**（如 NexSub、NexPOS）：填写不含 `/inbound` 的基础 HTTPS 地址（或配置 Cloudflare Service Binding）。
2. **保存一次性密钥**：创建成功后立即复制保存：
   - `NEXBOT_API_TOKEN`（用于调用 NexBot 出站接口）
   - `NEXBOT_CALLBACK_SECRET`（用于校验 NexBot 推送来的入站 HMAC 签名；纯推送应用可忽略）
3. **绑定收发位置并测试**：在「应用」列表点击 **配置用途**，为每个用途选择已建好的私聊话题、群组或频道，保存后点击 **测试** 确认链路畅通。

---

## 三、通用通信规范

### 3.1 业务系统 → NexBot：发送/更新消息（出站）

- **接口**：`POST https://<nexbot-host>/api/gw/v1/messages/dispatch`
- **必填请求头**：
  - `Content-Type: application/json`
  - `Authorization: Bearer <NEXBOT_API_TOKEN>`
  - `X-NexBot-Service: <serviceKey>`（例如 `nexsub` / `nexpos` / `nexvia`）
  - `Idempotency-Key: <唯一幂等键>`（同应用内唯一；同键同载荷重放返回原结果，同键异载荷返回 `409 IDEMPOTENCY_CONFLICT`）

**请求体最小示例（纯文本通知）**：
```json
{
  "routeKey": "nexvia.status",
  "mode": "create",
  "content": {
    "text": "<b>[NexVia]</b> 节点 HK-01 已恢复在线",
    "parseMode": "HTML",
    "disableWebPagePreview": true
  }
}
```

**常用字段说明**：
- `routeKey` 或 `targetChatId`（二选一）：
  - `routeKey`：在 NexBot「应用 → 配置」中绑定的用途标识（如 `nexvia.status`、`nexsub.admin.dm`）。
  - `targetChatId`（可选配合 `targetTopicId`）：**适合多群应用（如 NexSub 订阅群）**，直接传入群的 Telegram `chat_id`（例如 `"-100123456"`），NexBot 会自动匹配该应用已绑定的对应群路由；未绑定的群会返回 `422 ROUTE_NOT_READY`，确保严格隔离不越权。
- `mode`：
  - `"create"`：每次新发一条消息；
  - `"upsert"`：配合 `logicalMessageKey` 使用，若该逻辑消息已存在则原地编辑，否则新发；
  - `"edit_only"`：仅原地编辑已有逻辑消息。
- `buttons`（可选）：二维数组，NexBot 自动签发不透明回调 Token：
  ```json
  [
    [
      {
        "text": "✅ 我已付款",
        "action": "pay_bill",
        "payload": { "billId": "bill_01", "batchId": "bb_123" },
        "expiresInSeconds": 2592000
      }
    ]
  ]
  ```
- **返回**：`202 Accepted`，包含 `data.jobId`、`data.status`（`pending` / `sent` 等）与 `data.replayed`。
- **常见错误码**：`401 UNAUTHORIZED`（Token 错误）、`403 FORBIDDEN_SCOPE`（应用未授权该 `routeKey` 或动作）、`422 ROUTE_NOT_READY`（该用途尚未在后台绑定收发位置）、`503 MAINTENANCE_MODE`（网关处于维护模式）。

---

### 3.2 NexBot → 业务系统：接收消息与按钮点击（入站）

NexBot 推送 `POST <endpointUrl>/inbound`，请求头包含：
- `X-NexBot-Event-Id`：事件唯一 ID
- `X-NexBot-Service`：应用标识
- `X-NexBot-Timestamp`：Unix 秒级时间戳（建议校验与当前时间差在 ±300 秒内防重放）
- `X-NexBot-Signature`：`sha256=<HMAC-SHA256 十六进制小写签名>`

#### 验签算法（Web Crypto API，可直接用于 Cloudflare Workers / Node 22）

签名原文为 `${timestamp}.${rawBody}`：

```ts
export async function verifyNexBotSignature(params: {
  secret: string;
  timestamp: string;
  rawBody: string;
  signatureHeader: string;
  maxSkewSeconds?: number;
}): Promise<boolean> {
  const { secret, timestamp, rawBody, signatureHeader, maxSkewSeconds = 300 } = params;
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Math.floor(Date.now() / 1000) - ts) > maxSkewSeconds) {
    return false;
  }

  const providedHex = signatureHeader.replace(/^sha256=/i, "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(providedHex)) return false;

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, enc.encode(`${timestamp}.${rawBody}`));
  const expectedHex = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  // 常量时间比较
  if (expectedHex.length !== providedHex.length) return false;
  let diff = 0;
  for (let i = 0; i < expectedHex.length; i++) {
    diff |= expectedHex.charCodeAt(i) ^ providedHex.charCodeAt(i);
  }
  return diff === 0;
}
```

#### 入站请求体结构（摘要）

```json
{
  "protocolVersion": "1.0",
  "eventId": "evt_01J...",
  "eventType": "message",
  "occurredAt": "2026-12-25T12:00:00.000Z",
  "bot": { "botId": "bot_xxx", "botUsername": "my_nexbot" },
  "route": {
    "routeKey": "nexpos.query",
    "chatType": "private_topic",
    "chatId": "123456789",
    "topicId": "42"
  },
  "actor": {
    "tgUserId": "123456789",
    "tgUsername": "owner",
    "tgDisplayName": "Zen",
    "isAdmin": true
  },
  "message": {
    "messageId": "1001",
    "logicalMessageKey": null,
    "text": "可乐 价格",
    "command": null,
    "commandArgs": "",
    "media": []
  },
  "callback": null
}
```

> 当 `eventType === "callback_query"` 时，`message` 为 `null`，`callback` 包含 `{ callbackQueryId, token, action, payload }`。

#### 3 秒内同步响应（推荐，减少二次回调）

业务系统在 3 秒内返回 HTTP 200 JSON，NexBot 会直接代为执行回复或按钮弹窗：

```json
{
  "ok": true,
  "callbackAnswer": {
    "text": "✅ 已收到",
    "showAlert": false
  },
  "reply": {
    "mode": "reply",
    "text": "<b>查询结果</b>\n可口可乐 330ml：¥3.50（库存 24）",
    "parseMode": "HTML"
  }
}
```

> 若查询或处理耗时可能超过 3 秒，可先立即返回 `{ "ok": true }`，随后异步调用 `POST /api/gw/v1/messages/dispatch` 推送结果。

---

## 四、各业务系统对接指南

### 4.1 NexSub（订阅管理）

- **典型场景**：向管理员推送订阅提醒（`nexsub.admin.dm`），向各个订阅群发送带「我已付款」按钮的账单通知（`nexsub.car.<标识>`），并接收按钮点击回调完成记账。
- **后台配置**：
  1. 应用标识：`nexsub`
  2. 回调地址：`https://<你的NexSub域名>/api/v1/nexbot`（NexBot 会推送至 `.../api/v1/nexbot/inbound`）
  3. 用途绑定：
     - `nexsub.admin.dm` → 管理员私聊或专用话题
     - `订阅群` → 直接在下拉框选择已登记的订阅群点「+ 添加群组」（无需手填车队标识）；NexSub 发群消息时直接传 `targetChatId`（即该群的 Telegram Chat ID）即可自动匹配发送，无需两边手工对暗号。
- **幂等注意事项**：
  - 订阅群里的按钮可能被多名成员点击，且若 NexSub 临时超时，NexBot 会释放单次按钮标记并提示用户重试；
  - 因此 NexSub 侧处理 `callback_query` 时，**幂等去重键必须结合 `callback.token` + `actor.tgUserId` + 业务账单 ID**，绝不能仅按单次回调假定不会重试。
- **代码现状**：`nexsub` 仓库的 `feat/nexbot-gateway` 分支已完成双模式适配（`TELEGRAM_GATEWAY_MODE = "direct" | "nexbot"`），切至网关模式需配置环境变量：
  - `TELEGRAM_GATEWAY_MODE=nexbot`
  - `NEXBOT_BASE_URL=https://<你的NexBot域名>`
  - `NEXBOT_SERVICE_KEY=nexsub`
  - `NEXBOT_API_TOKEN=<NexBot签发的应用令牌>`
  - `NEXBOT_CALLBACK_SECRET=<NexBot签发的回调签名密钥>`

---

### 4.2 NexPOS（收银系统）

- **典型场景**：本地收银系统定时将数据同步到 Cloudflare（D1 / KV / Worker）；管理员在 Telegram 指定私聊话题或群内输入关键词（如商品名、条码、会员手机号尾号），NexBot 将消息转发给 NexPOS Worker，Worker 查询 Cloudflare 同步数据后直接返回结果。
- **后台配置**：
  1. 应用标识：`nexpos`
  2. 回调地址：`https://<你的NexPOS-Worker域名>/api/v1/nexbot`（NexBot 会推送至 `.../api/v1/nexbot/inbound`；若使用 Service Binding 直连，同样请求 `/api/v1/nexbot/inbound`）
  3. 用途绑定：`nexpos.query` → 选择你的「NexPOS 收银查询」私聊话题（权限默认 `仅管理员`）
- **NexPOS Worker 入站处理示例**：

```ts
// POST /api/v1/nexbot/inbound
export async function handleNexPosInbound(request: Request, env: Env): Promise<Response> {
  const rawBody = await request.text();
  const valid = await verifyNexBotSignature({
    secret: env.NEXBOT_CALLBACK_SECRET,
    timestamp: request.headers.get("X-NexBot-Timestamp") ?? "",
    rawBody,
    signatureHeader: request.headers.get("X-NexBot-Signature") ?? "",
  });
  if (!valid) {
    return new Response(JSON.stringify({ ok: false, error: "INVALID_SIGNATURE" }), { status: 401 });
  }

  const event = JSON.parse(rawBody);
  const keyword = String(event?.message?.text ?? "").trim();
  if (!keyword) {
    return Response.json({ ok: true });
  }

  // 从 Cloudflare D1 / KV 查询已同步的收银数据
  const matches = await queryPosItems(env.DB, keyword);
  const replyText =
    matches.length === 0
      ? `未找到包含「${escapeHtml(keyword)}」的收银记录。`
      : matches
          .slice(0, 10)
          .map((item) => `• <b>${escapeHtml(item.name)}</b>：¥${item.price}（库存 ${item.stock}）`)
          .join("\n");

  // 3 秒内直接同步回复，NexBot 自动代发到原话题
  return Response.json({
    ok: true,
    reply: {
      mode: "reply",
      text: replyText,
      parseMode: "HTML",
    },
  });
}
```

---

### 4.3 NexVia（路由系统）

- **典型场景**：路由器/网关监控脚本或后端将在线状态、链路切换、异常告警单向推送到 Telegram，**无需接收回调、无需验签**。
- **后台配置**：
  1. 应用标识：`nexvia`
  2. 回调地址：**留空**
  3. 用途绑定：`nexvia.status` → 选择「NexVia 路由状态」私聊话题或告警群，点 **测试** 确认能收到消息。
- **推送示例（`curl` / Shell 脚本，适合路由器直接调用）**：

```bash
curl -X POST "https://<你的NexBot域名>/api/gw/v1/messages/dispatch" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <NEXBOT_API_TOKEN>" \
  -H "X-NexBot-Service: nexvia" \
  -H "Idempotency-Key: nexvia-$(date +%s)-wan1-up" \
  -d '{
    "routeKey": "nexvia.status",
    "mode": "create",
    "content": {
      "text": "<b>[NexVia]</b> WAN1 线路已恢复\n当前出口 IP：<code>203.0.113.10</code>",
      "parseMode": "HTML"
    }
  }'
```

> 提示：若希望同一告警事件原地更新而不刷屏（例如「离线 → 已恢复」更新同一条消息），可将 `mode` 设为 `"upsert"` 并传入固定的 `logicalMessageKey`（如 `"nexvia:link:wan1"`）。
