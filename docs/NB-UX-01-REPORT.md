# NB-UX-01 阶段交付与验证报告（6 项后端可靠性缺陷修复）

- **所属阶段**：Stage 1 (`UX-01`) —— 后端可靠性与路由/私信/切换/校验缺陷修复
- **分支与工作区**：`dev`（`/home/zen/projects/nexbot/nexbot`），尚未提交与推送，未合并 `main`
- **范围约束**：本阶段仅修复 6 项后端可靠性缺陷并补充对应 D1 迁移（Schema v6）与集成测试；不涉及前端术语统一改造（留至 Stage 2）、不涉及 `nexsub` 改动、未执行本地部署构建或 `wrangler deploy`。

---

## 一、6 项可靠性缺陷修复清单

### 1. 无话题模式（无 Forum Topic）管理员回复访客私信支持
- **问题**：当管理员私聊未开启话题模式时，访客消息直投管理员私聊，但管理员“引用回复”该消息无法定位对应访客，导致无法回传。
- **修复**：
  - 新增 D1 迁移 `migrations/0006_ux_reliability.sql`，建立 `contact_relay_messages` 映射表（`PRIMARY KEY (bot_id, admin_message_id)`，含过期索引），并将 `installation.schema_version` 升至 `6`。
  - `src/shared/api.ts` 与 `src/worker/telegram/webhook.ts`：解析并传递 `message.replyToMessageId`。
  - `src/worker/db/contacts.ts`：新增 `recordContactRelayMessage`、`lookupVisitorByAdminReplyMessage`，并在 `cleanupExpiredContactAndRoutingArtifacts` 中清理过期映射。
  - `src/worker/contact/relay.ts`：转发访客资料卡（无话题时）与消息时返回 `sentMessageId` 并落盘 `(botId, adminMessageId -> visitorTgUserId)`。
  - `src/worker/routing/inboundRouter.ts`：Level 4 除按 `admin_topic_id` 匹配外，在无话题私聊中支持通过 `replyToMessageId` 精确回传对应访客；未命中映射的普通私聊回复不串台、不误发。

### 2. 访客话题被删后自动重建并重发一次
- **问题**：若管理员在 Telegram 侧手动删除了某访客的私信话题，历史 `admin_topic_id` 失效且 `upsertPrivateContact` 中的 `COALESCE` 不会覆盖旧值，导致后续访客消息持续发送失败。
- **修复**：
  - `src/worker/db/contacts.ts`：新增 `clearPrivateContactAdminTopic`（显式清空 `admin_topic_id`）。
  - `src/worker/contact/relay.ts`：捕获话题失效错误（`message thread not found` / `topic_deleted` / `topic not found` / `thread not found`），清空旧 `admin_topic_id`，重建新话题与访客资料卡，并重发当前消息一次。

### 3. 同群/同话题多命令路由互相遮蔽
- **问题**：此前 Level 5 按 `chat_id + topic_id` 仅取 `LIMIT 1`，若同一群组配置了多条按命令区分的路由（如 `/ping` 与 `/bill`），第一条匹配位置但命令不符时会直接截断，导致后续命令路由不可达。
- **修复**：
  - `src/worker/db/routes.ts`：新增 `selectBestChatTopicRoute`（优先匹配具体话题层，再匹配会话层；命令消息优先匹配 `commandPatterns` 命中项，其次兜底空 `commandPatterns` 路由；非命令消息仅匹配兜底路由）。
  - `src/worker/routing/inboundRouter.ts`：Level 5 切换至 `selectBestChatTopicRoute`，同时严格保留默认拒绝（鉴权失败绝不穿透到其他路由）。

### 4. 全局切换主用机器人时清理失效的私聊话题路由
- **问题**：Telegram 私聊话题（Private Forum Topic）绑定于特定 Bot，全局切换主用机器人后，旧 Bot 创建的私聊话题 ID 在新 Bot 上无效，但原有路由仍保留旧 `target_topic_id`。
- **修复**：
  - `src/worker/admin/botSwitch.ts`：`runBotSwitchPrecheck` 扫描绑定到 `adminPrivateChatId` 且含非空 `target_topic_id` 的启用路由，返回 `affectedPrivateTopicRoutes` 提醒管理员；`executeGlobalBotSwitch` 切换时自动清空受影响路由的 `target_chat_id` 与 `target_topic_id`，使后续出站请求明确返回 `422 ROUTE_NOT_READY` 而非盲目投递到失效话题。

### 5. 路由创建/修改校验与会话删除引用保护
- **问题**：此前 `PATCH /api/v1/routes/:id` 缺少与创建一致的完整性校验（例如 `outbound`/`bidirectional` 缺少目标位置、不存在的 `serviceKey`、`inbound` 无目标也无命令规则）；删除 `chat_targets` 记录时未校验是否仍被路由引用。
- **修复**：
  - `src/worker/db/routes.ts`：抽取共享校验函数 `validateRouteConfiguration`，在创建与更新路径复用。
  - `src/worker/admin/routes.ts`：`PATCH /api/v1/routes/:id` 接入 `validateRouteConfiguration`；`DELETE /api/v1/chats/:id` 在删除前检查 `routes` 引用，若仍被引用则返回 `409 CONFLICT` 并附带 `referencingRoutes` 清单。

### 6. 单次按钮（Single-Use Callback）投递失败/超时时释放消费态
- **问题**：此前 Level 3 在投递业务服务前已标记 `consumed_at`，若业务服务超时或返回错误，用户无法重试点击同一按钮。
- **修复**：
  - `src/worker/db/callbacks.ts`：新增 `releaseCallbackToken`（清空 `consumed_at`）。
  - `src/worker/routing/inboundRouter.ts`：当 `!pushRes.ok` 且 `tokenRec.singleUse` 时释放令牌，并回复 `"提交未确认，请再点一次。"`。
  - `docs/API-CONTRACT.md`：更新 §4.2，补充失败释放语义与多人按钮幂等键约定（`callback.token` + `actor.tgUserId` + 业务单号）。

---

## 二、实际变更文件清单

- 新增文件：
  - `migrations/0006_ux_reliability.sql`
  - `tests/integration/ux01-reliability-fixes.test.ts`
  - `docs/NB-UX-01-REPORT.md`
- 修改文件：
  - `src/domain/system/schema.ts`、`wrangler.jsonc`、`.dev.vars.example`（Schema 版本 `5 -> 6`）
  - `src/shared/api.ts`、`src/worker/telegram/webhook.ts`
  - `src/worker/db/contacts.ts`、`src/worker/contact/relay.ts`
  - `src/worker/db/routes.ts`、`src/worker/admin/routes.ts`
  - `src/worker/db/callbacks.ts`、`src/worker/routing/inboundRouter.ts`
  - `src/worker/admin/botSwitch.ts`
  - `docs/API-CONTRACT.md`
  - 集成测试 Schema 版本及断言同步：`tests/integration/migrations-and-bots.test.ts`、`tests/integration/webhook-and-inbound.test.ts`、`tests/integration/outbox-and-media.test.ts`、`tests/integration/gateway-api-and-logical-messages.test.ts`、`tests/integration/routing-and-callbacks.test.ts`、`tests/integration/private-contact.test.ts`、`tests/integration/admin-auth-and-bot-switch.test.ts`、`tests/integration/nexbridge-sync.test.ts`

---

## 三、验证命令与结果

### 1. TDD 复现（修复前）
- 命令：`PATH=/home/zen/.nvm/versions/node/v22.24.0/bin:/usr/local/bin:/usr/bin:/bin npx vitest run tests/integration/ux01-reliability-fixes.test.ts`
- 结果：6 项新增用例 **全部按预期失败**，精准复现 6 项缺陷。

### 2. 全量静态检查与自动化测试（修复后）
- 命令：`PATH=/home/zen/.nvm/versions/node/v22.24.0/bin:/usr/local/bin:/usr/bin:/bin npm run check`
- 结果：**退出码 0（全部通过）**
  - `eslint .`：0 errors, 0 warnings
  - `tsc -p tsconfig.worker.json --noEmit && tsc -p tsconfig.test.json --noEmit && vue-tsc -p tsconfig.web.json --noEmit`：0 errors
  - `vitest run`：**11 / 11 测试文件通过，23 / 23 测试用例通过**（含 `tests/integration/ux01-reliability-fixes.test.ts` 全部 6 项通过）

---

## 四、未执行与待云端验证项（显式声明）

1. **未执行远端 D1 迁移与环境变量更新**：生产 D1（`nexbot-db`）当前仍为 Schema v5。若批准上线本阶段，需先在 Cloudflare D1 Console 执行 `migrations/0006_ux_reliability.sql`，并将 Cloudflare Dashboard 中的普通环境变量 `EXPECTED_SCHEMA_VERSION` 从 `5` 更新为 `6`（因 `wrangler.jsonc` 启用了 `keep_vars: true`）。
2. **未执行 Git 提交、推送与 Cloudflare Worker 云端构建**：等待阶段门禁批准。
3. **未执行真实 Telegram Bot 端到端实测**：本次 6 项缺陷的验证基于本地 Vitest + Miniflare D1 模拟 Telegram API 响应；真实 Telegram Bot 在删除话题后的报错文案、无话题私聊引用回复 `reply_to_message` 行为，需在云端部署后使用真实账号补充验收。
