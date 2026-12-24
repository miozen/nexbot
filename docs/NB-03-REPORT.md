# NB-03：双向消息路由、私聊话题、服务接入协议与私人联络开发报告（NB-03-REPORT）

- 报告日期：2026-12-24
- 执行阶段：NB-03（双向消息路由、私聊话题、`/api/gw/v1/*` 服务接入协议与私人联络）
- 当前状态：**`LOCAL_VERIFIED`（本地自动化测试全绿；待提交推送、D1 `0004` 远程迁移、Cloudflare 云端构建验收及 SUP-05 私聊话题实机核验）**

---

## 1. 本轮实际执行范围

严格按照 NB-03 授权范围实施，完成了全部后端核心能力与自动化集成/契约测试：
- **D1 Schema v4 增量迁移**（`migrations/0004_routing_callbacks_contact.sql`）：补充 `chat_targets`、`routes`、`callback_tokens`、`private_contacts`、`rate_limit_buckets`、`admin_bind_codes`、`bot_switch_logs`、`message_templates`、`inbound_media_refs` 及 `services.allowed_route_keys_json`，递增 `EXPECTED_SCHEMA_VERSION = 4`。
- **8 级确定性入站路由与默认拒绝鉴权**（`src/worker/routing/inboundRouter.ts`、`src/worker/db/routes.ts`）。
- **不透明回调 Token（≤64B）与逻辑消息映射**（`src/worker/db/callbacks.ts`、`src/worker/db/logicalMessages.ts`）。
- **`/api/gw/v1/*` 服务接入协议与媒体代理**（`src/worker/http/gateway.ts`、`src/worker/gateway/dispatcher.ts`、`src/worker/db/services.ts`）。
- **私人联络双向中继模块**（`src/worker/contact/relay.ts`、`src/worker/db/contacts.ts`）。
- 未超范围实现 NB-04 Vue 9 菜单管理后台、NB-05 NexBridge 业务同步模块或 NB-06 NexSub 业务改造；未执行本地部署构建或 `wrangler deploy`；未连接生产凭据；未提交推送或合并 `main`。

---

## 2. 分支及环境信息

- **当前分支**：`dev`（追踪 `origin/dev`，基线 HEAD `b6fada7`）
- **运行环境**：WSL2 Ubuntu 24.04.5 LTS，Node `v22.24.0` / npm `10.9.9`

---

## 3. 实际新增与修改的文件清单

### 3.1 数据库迁移与运行时配置
- `migrations/0004_routing_callbacks_contact.sql`（新增）
- `src/domain/system/schema.ts`（`CURRENT_SCHEMA_VERSION` 递增至 `4`）
- `wrangler.jsonc`、`.dev.vars.example`（`EXPECTED_SCHEMA_VERSION` 递增至 `4`）

### 3.2 加密与 Telegram 客户端扩展
- `src/domain/auth/crypto.ts`（新增 `signHmacSha256Hex`、`verifyHmacSha256Hex` 用于服务入站推送验签）
- `src/worker/telegram/client.ts`（新增 `createForumTopic`）

### 3.3 数据访问层（`src/worker/db/`）
- `src/worker/db/services.ts`（服务注册、Bearer 令牌常数时间认证、`allowedActions` + `allowedRouteKeys` 作用域校验、回调密钥解密）
- `src/worker/db/routes.ts`（`chat_targets` 登记、普通群升级 `-100` 超级群自动迁移、精确话题/群组/命令路由匹配、默认拒绝 `access_policy` 鉴权）
- `src/worker/db/callbacks.ts`（≤64B 不透明 `callback_tokens` 签发、发送后绑定真实 `message_id`、归属/代次/过期/单次消费原子校验与 `standby` 旧 Bot 有限兼容）
- `src/worker/db/contacts.ts`（`private_contacts` 访客话题映射、黑名单、D1 固定窗口 `rate_limit_buckets` 限流、`admin_bind_codes` 一次性管理员绑定码、`inbound_media_refs` 归属隔离与过期清理）
- `src/worker/db/logicalMessages.ts`（补充 `getLogicalMessageByPrimaryMessageId`、`updateLogicalMessagePinState`）
- `src/worker/db/installation.ts`（补充 `readSystemSettings`）

### 3.4 路由、网关协议与私人联络模块
- `src/worker/contact/relay.ts`（访客 ↔ 管理员专属话题双向中继：文字/图片/文件/语音、首次透明欢迎语且零泄露管理员账号、403 屏蔽回执、全局开关/黑名单/限流、入站敏感正文清理）
- `src/worker/gateway/dispatcher.ts`（标准化入站事件 HMAC-SHA256 推送、Service Binding / HTTP 双通道、3 秒同步回调超时降级应答、Outbox 默认 `TargetExecutor` 支持 `create/upsert/edit_only/pin` 与逻辑消息映射）
- `src/worker/routing/inboundRouter.ts`（8 级确定性入站路由与防循环转发）
- `src/worker/http/gateway.ts`（`/api/gw/v1/messages/dispatch`、`/api/gw/v1/messages/pin`、`/api/gw/v1/jobs/:jobId`、`/api/gw/v1/targets/lookup-member`、`/api/gw/v1/media/:mediaKey`、`/api/gw/v1/media/inbound/:mediaRefId`）
- `src/worker/http/app.ts`、`src/worker/index.ts`、`src/worker/outbox/scheduler.ts`（挂载默认路由器、默认执行器、网关接口与 NB-03 过期表自动清理）

### 3.5 自动化测试
- `tests/integration/gateway-api-and-logical-messages.test.ts`（新增）
- `tests/integration/routing-and-callbacks.test.ts`（新增）
- `tests/integration/private-contact.test.ts`（新增）
- `tests/integration/migrations-and-bots.test.ts`、`tests/integration/webhook-and-inbound.test.ts`、`tests/integration/outbox-and-media.test.ts`（同步 Schema v4 断言）

---

## 4. 自动化测试命令及真实结果

- **执行命令**：
  ```bash
  PATH=/home/zen/.nvm/versions/node/v22.24.0/bin:/usr/local/bin:/usr/bin:/bin npm run check
  ```
- **执行结果（退出码 `0`）**：
  - `npm run lint`（`eslint .`）：**PASS**（0 errors, 0 warnings）
  - `npm run typecheck`（worker + test + web）：**PASS**（0 errors）
  - `npm run test`（`vitest run`）：**7 test files passed (7), 13 tests passed (13)**：
    - `tests/unit/telegram-client-and-crypto.test.ts`：5 passed
    - `tests/integration/migrations-and-bots.test.ts`：1 passed
    - `tests/integration/webhook-and-inbound.test.ts`：1 passed
    - `tests/integration/outbox-and-media.test.ts`：3 passed
    - `tests/integration/gateway-api-and-logical-messages.test.ts`：1 passed
    - `tests/integration/routing-and-callbacks.test.ts`：1 passed
    - `tests/integration/private-contact.test.ts`：1 passed

---

## 5. 未执行项与后续验收步骤

1. **云端构建与远程 D1 迁移（未执行）**：
   - 待用户确认后提交并推送 `dev` 分支；
   - 在合并 `main` 触发 Cloudflare Workers Builds 前，需先在 Cloudflare D1 控制台对 `nexbot-db` 执行 `migrations/0004_routing_callbacks_contact.sql`，再合并 `main` 验证 `/api/v1/health` 返回 `schema: compatible (4 / 4)`。
2. **SUP-05 私聊话题实机验证（未执行）**：
   - 本地 Vitest 模拟 `TelegramTransport` 不能替代真实 Telegram 私聊话题实机行为；
   - 如需在 NB-03 闭环 SUP-05，需由用户提供 1 个已在 `@BotFather` 开启 Threaded Mode 的**测试机器人**（绝不使用生产凭据）进行实机验证，并记录验证结果。
