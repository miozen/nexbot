# NB-00：NexSub + NexBridge 双基线专项梳理报告

- 报告日期：2026-12-24
- 执行阶段：NB-00（只读专项梳理与报告编制）
- 目标仓库：`miozen/nexbot`（本地开发目录：`/home/mio/projects/nexbot/nexbot`）
- 最终裁决：**`READY_WITH_LIMITATIONS`**

---

## 1. 实际基线及审查范围

### 1.1 检查方法与环境状态

本次梳理在 WSL Linux 环境中以只读方式定向核查 NexSub 源码仓库与 NexBridge 参考附件，未修改 NexSub 任何文件、分支、配置或数据库，未执行生产请求，未创建 Cloudflare 资源，未执行本地部署构建、提交或推送。

| 对象 | 路径 / 来源 | 分支 | HEAD / SHA-256 | 工作区状态 | 核查状态 |
| --- | --- | --- | --- | --- | --- |
| **NexBot（开发仓库）** | `/home/mio/projects/nexbot/nexbot` | `dev`（已基于 `main` 创建并切换） | `d2ab4d41119083cafcb7f6ca38146ed6bf4f5b88` | 切换前干净；本轮仅新增本报告 `docs/NB-00-REVIEW.md` | 已核实，远程 `origin` 为 `https://github.com/miozen/nexbot.git` |
| **NexSub（只读参考仓库）** | `/home/mio/projects/nexbot/nexsub` | `main`（跟踪 `origin/main`，另有远程 `origin/dev`） | `2e3ac316de27488e24985d255acd7fc4740986b1` | 干净（无未提交改动） | 已定向核查源码、迁移、测试及 UI |
| **NexBridge（打包参考附件）** | `references/nexbridge-worker.bundle.js` | 无（非 Git 工程） | `7008caf1145c1d6584e39bb6fc3b511008005229370211f48c71c133b43ab627`（757 行 / 32,378 字节） | 只读附件，未改动 | 已完整逐行阅读 |

### 1.2 权威设计文档与资产核对

已全部读取并核对：
- `AGENTS.md`
- `README.md`
- `docs/NexBot-DESIGN-DECISIONS.md`（v0.3）
- `docs/NexBridge-REFERENCE.md`
- `docs/NB-00-REVIEW-SPEC.md`
- `assets/nexbot-logo.svg`（已核实：64×64 SVG，底板 `#0F172A`、描边 `#1E293B`、`rx=15`、左上光轨 `M12 20L20 12`、A 方案对话气泡 + 双向消息箭头，主色 `#3B82F6`，辅色 `#67E8F9`），同目录含 `NexBot.png` 与 `favicon-16.png`。

### 1.3 缺失资料与范围限制

1. **NexBridge 完整工程缺失**：当前仅有打包后的 `references/nexbridge-worker.bundle.js`（末尾含 `//# sourceMappingURL=index.js.map`），缺少独立 `src/` 源码、source map、Git 提交记录、`wrangler.toml/jsonc`、D1 SQL 迁移脚本（表结构约束/索引仅能从 SQL 语句反推）、Cloudflare Queue 配置及自动化测试，无法证明与当前线上生产版本完全一致。
2. **线上云端环境未核查（NB-00 约束）**：Cloudflare Workers 账号绑定、Service Bindings 拓扑、Telegram Bot API 私聊话题（Private Chat Topics）实机权限与行为、候选用户名（`nexzen_bot` / `nexzen_backup_bot`）可用性均未在线探测，标注为待 NB-01/后续阶段实测。
3. **本轮未执行测试命令**：本轮为只读梳理，未在 NexSub 执行 `npm test` 或构建命令；现有测试覆盖情况基于定向读取测试文件确认。

---

## 2. NexSub 功能清单与可复用能力

NexSub 技术栈（`package.json:16-36`、`wrangler.jsonc:1-37`）：Cloudflare Workers（单 Worker + Static Assets SPA + D1 + 小时级 Cron）、TypeScript 5.9、Hono 5、Vue 3.5、Vite 8、Vitest 5 + `@cloudflare/vitest-plugin`、类型引用 `grammy/types`（未依赖 grammY 运行时框架，而是轻量原生 `fetch` 封装）。

### 2.1 NexSub Telegram 与调度能力清单

| 能力模块 | 核心实现与证据路径 | 现有测试覆盖 | 复用方案 | 责任归属 |
| --- | --- | --- | --- | --- |
| **Bot API 客户端封装** | `src/worker/telegram/client.ts:1-377`：原生 `fetch` + 8s `AbortController` 超时、可注入 `TelegramTransport`、四态结果分类（`ok / retryable / permanent / unknown`）、429 `retry_after` 解析、创建类发送失败/5xx 强制标 `unknown` 防盲目重发（`:108-115, 146-153`）、`message is not modified` 幂等忽略（`:127-132`）、`fileIdInvalid` 检测（`:134-137`）、Token 脱敏、支持 `getMe/getChat/getChatMember/getWebhookInfo/setWebhook/sendMessage/editMessageText/sendPhotoByFileId/sendPhotoByBytes/editMessageCaption/answerCallbackQuery/pinChatMessage/unpinChatMessage/sendDocumentByBytes` | `tests/integration/s04-telegram-webhook.test.ts`、`tests/integration/s04-scheduler-outbox.test.ts`（mock `TelegramTransport`） | **直接抽取并扩展**为 NexBot 核心 Bot API 客户端（补充 `getFile`、`sendMediaGroup`、语音/文件发送及私聊话题管理方法） | **网关通用能力** |
| **凭据加密存储与解析** | `src/worker/db/telegram.ts:74-157`、`migrations/0010_s08_telegram_bot_secrets.sql:4-14`：使用独立 Secret `TELEGRAM_CREDENTIALS_KEY`（≥32 字符）派生 AES-GCM 密钥（SHA-256 + 12B 随机 IV，`v2:<iv>:<cipher>`）加密存储 Bot Token 与 Webhook Secret，支持 DB 密文优先 / Env 回退与掩码提示（`maskBotToken`） | `tests/integration/s04-telegram-webhook.test.ts` | **直接抽取并扩展**为多机器人凭据表（由单行 `id=1` 扩展为按 `bot_id` 多行存储） | **网关通用能力** |
| **Webhook 接收与安全校验** | `src/worker/telegram/webhook.ts:44-117`、`src/worker/http/routesTelegram.ts:75-103`：`x-telegram-bot-api-secret-token` 常数时间比对（`timingSafeEqualStrings`）、未配置密钥返回 503、校验失败返回 401、Schema 写门禁 + `runtime_epoch` 隔离、支持 `waitUntil` 异步后处理 | `tests/integration/s04-telegram-webhook.test.ts` | **抽取并适配**为按机器人路由的 `/telegram/webhook/:botKey` 入口；保留强制 Secret 校验与常数时间比对 | **网关通用能力** |
| **群组/成员发现与超级群迁移** | `src/worker/telegram/webhook.ts:127-205`、`src/worker/db/telegram.ts:533-795`、`src/worker/telegram/lookup.ts:1-207`：处理 `my_chat_member`（自动发现群组与发送/置顶权限）、`chat_member`（发现群成员不自动上车）、`migrate_to_chat_id / migrate_from_chat_id`（普通群升级 `-100` 超级群自动合并引用）、`getChatMember` 在线核实成员 | `tests/integration/s04-telegram-webhook.test.ts` | **拆分为两层**：群组目标发现/超级群迁移/用户信息查询下沉至网关；成员与业务实体绑定（`tg_identities.member_id`）保留在 NexSub | **通用发现归网关；成员绑定归 NexSub** |
| **命令与单管理员绑定** | `src/worker/telegram/webhook.ts:207-284`、`src/worker/db/telegram.ts:390-531`：仅响应 `/` 开头命令，忽略普通群聊；支持 `/bind 一次性绑定码`（SHA-256 哈希存储 + `_d1_guards` 并发防重放）、`/start`、`/register`、`/help` | `tests/integration/s04-telegram-webhook.test.ts` | **复用绑定码机制**用于 NexBot 管理员绑定；命令分发改为网关统一路由表 | **管理员绑定归网关；业务命令归原业务** |
| **不透明回调 Token 与防篡改校验** | `src/worker/telegram/webhook.ts:286-580`、`migrations/0005_s04_telegram_notifications_scheduler.sql:124-137`：64B 内不透明随机 Token 存 D1，校验 `runtime_epoch`、过期时间、消息来源（`chat_id + topic_id + message_id`）、点击者身份与版本，支持 `pay_bill / claim_accept / claim_reject / register_member` | `tests/integration/s04-telegram-webhook.test.ts` | **抽取通用回调 Token 路由层**（网关签发/校验并按服务路由）；`pay_bill/claim_*` 业务校验与记账逻辑保留在 NexSub | **Token 机制归网关；付款/审核逻辑归 NexSub** |
| **账单批次渲染、原地编辑与二维码发送** | `src/worker/telegram/batchSync.ts:1-800+`、`src/domain/notifications/templates.ts:1-288`、`migrations/0004_s03_billing_payments_accounts_outbox.sql:36-49`：白名单占位符模板 + HTML 转义、长文本按行无截断拆分（`TELEGRAM_MESSAGE_SAFE_LIMIT=3800`）、图片说明超 950/1024 自动降级为文本分片 + 回复发图、`file_id` 失效自动回退原二进制重传并回写缓存（`batchSync.ts:442-502`）、置顶与结清取消置顶、批次同步租约锁 | `tests/unit/s04-templates-reminders.test.ts`、`tests/integration/s04-telegram-webhook.test.ts` | **拆分为两层**：长文本安全拆分、图文降级、多片消息原地更新、`file_id` 失效降级重传抽取至网关；账单内容/模板变量/QR 业务资源保留在 NexSub | **消息/媒体发送策略归网关；账单渲染与 QR 资产归 NexSub** |
| **Outbox 持久化队列、租约与幂等重试** | `src/worker/scheduler/outbox.ts:1-600`、`src/domain/notifications/reminders.ts:1-102`、`migrations/0004_s03_billing_payments_accounts_outbox.sql:165-183`、`migrations/0005_s04_telegram_notifications_scheduler.sql:151-177`：D1 `outbox_events`（状态 `pending/leased/sent/retry/unknown/dead/cancelled`）、`job_leases` 分布式租约锁、崩溃租约恢复（创建型发送恢复为 `unknown`，幂等编辑恢复为 `retry`）、指数退避尊重 `retry_after`（60/180/600/1800/3600s，最多 5 次）、人工重试与 `resolve` 核销、`command_receipts` 业务幂等 | `tests/integration/s04-scheduler-outbox.test.ts`、`tests/unit/s04-templates-reminders.test.ts` | **直接抽取**为 NexBot 统一通信任务状态机与调度引擎（尤其 `unknown` 语义与租约恢复机制极为成熟） | **通信任务队列归网关；业务事件产生与 `command_receipts` 归 NexSub** |
| **定时业务调度与加密备份推送** | `src/worker/scheduler/runner.ts:1-675`、`src/worker/db/backup.ts:1-200+`：按时区触发出账、自动续费推定扣款、余额缺口预警、到期/逾期 +1/+3/+7 催款、每日摘要、`reminder_dispatches` 防重、加密 `.nxbk` 通过 `sendDocumentByBytes` 发送至管理员私聊 | `tests/integration/s04-scheduler-outbox.test.ts`、`tests/integration/s06-backup-restore-epoch.test.ts` | **保留在 NexSub**，仅将最终 Telegram 发送动作改为调用 NexBot 网关接口 | **原业务系统（NexSub）** |
| **管理后台认证与 HTTP 安全骨架** | `src/worker/http/app.ts:1-144`、`src/web/views/AuthGateView.vue:1-214`、`src/web/api/client.ts:1-200`：Hono 路由骨架、统一 `requestId` 与安全头、单所有者密码初始化（`ADMIN_BOOTSTRAP_SECRET`）与一次性恢复（`ADMIN_RECOVERY_SECRET`）、Cookie 会话 + `X-CSRF-Token`、30 分钟无操作自动登出、Schema 兼容与维护模式门禁 | `tests/integration/auth-security.test.ts`、`tests/integration/worker-http.test.ts`、`tests/unit/auth-and-settings.test.ts` | **直接复用**作为 NexBot 个人自用轻量认证与 Worker API 基础骨架 | **网关通用能力** |

### 2.2 NexSub 配置变量与数据表依赖（仅键名/结构，无密钥实值）

- **环境变量/Secrets**（`src/worker/env.ts:6-20`、`.dev.vars.example:1-22`）：`DB`、`ASSETS`、`APP_ENV`、`APP_VERSION`、`EXPECTED_SCHEMA_VERSION`、`ADMIN_BOOTSTRAP_SECRET`、`ADMIN_RECOVERY_SECRET`、`ADMIN_RECOVERY_EXPIRES_AT`、`TELEGRAM_BOT_TOKEN`、`TELEGRAM_CREDENTIALS_KEY`、`TELEGRAM_WEBHOOK_SECRET`、`TELEGRAM_API_BASE_URL`、`BACKUP_ENCRYPTION_KEY`。
- **Telegram 相关 D1 表**（`migrations/0004`、`0005`、`0010`）：
  - 网关可演进复用：`telegram_config`、`telegram_bot_secrets`、`telegram_bind_codes`、`telegram_targets`、`telegram_callback_tokens`、`outbox_events`、`job_leases`、`job_runs`（通信部分）。
  - 保留在 NexSub：`tg_identities`（关联 `members`）、`telegram_member_discoveries`、`car_notification_configs`、`notification_rules`、`message_templates`（合租账单专用）、`telegram_message_bindings`（或由网关维护逻辑消息映射，NexSub 仅保留 `batch_id <-> delivery_key`）、`reminder_dispatches`、`qr_assets`、`payment_claims`、`settlements`、`command_receipts`。

---

## 3. NexBridge 功能清单与可复用能力

基于 `references/nexbridge-worker.bundle.js`（共 757 行）逐模块梳理：

### 3.1 NexBridge 功能清单

| 模块与行号 | 已核实功能 | 能力分类 | 复用建议与责任归属 |
| --- | --- | --- | --- |
| **错误分类** (`src/lib/errors.js:4-26`) | `ApiError(service, status, message, retryable)`、`isRetryableStatus`（408/429/5xx）、`formatPublicError` | 通用基础 | 与 NexSub `TelegramCallOutcome` 合并；NexSub 的四态模型（含 `unknown`）更严谨，应以 NexSub 为主 |
| **内置标签系统** (`src/lib/tags.js:27-109`) | 12 个硬编码中文标签（日常/灵感/待办/资料/技术/项目/工作/财务/家族/家庭/健康/旅行）、索引规范化/切换、`hasHashtag` 正则防重复追加、`composeContent` 拼装正文与标签 | 内容同步业务 | **不硬编码进 NexBot 网关**；保留为 NexBridge 业务规则或可配置业务动作 |
| **Telegram 适配** (`src/adapters/telegram.js:110-268`) | `callTelegram`、`answerCallback`、`editMessage`、控制键盘生成与更新（3 列标签 + 公开/私有按钮）、`getTelegramFile`（`getFile` + 下载二进制流）、`splitTelegramText`（优先换行/空格切分 4096 字符）、`sendToChannel`（单图/多图 `sendMediaGroup`；文字 ≤1024 作首图 caption，超长则先发媒体后回复分段文本，并通过 `onMediaSent` 持久化 `channel_media_message_id`） | 混合（发送/下载属通信，键盘属业务） | **抽取 `getTelegramFile`、`sendMediaGroup` 与超长图文频道发送**并入 NexBot；标签/公开私有控制键盘保持业务侧生成 |
| **结构化日志** (`src/lib/logger.js:269-281`) | `sanitize`（脱敏 `bot<id>:<token>` 与 `Bearer <token>`，截断 1000 字符）、`jsonLog` | 通用基础 | 与 NexSub `sanitizeBotErrorMessage` 整合进网关统一日志工具 |
| **D1 会话与任务存储** (`src/repositories/store.js:282-398`) | 4 张推断表：`sync_sessions`（会话暂存、1 天过期、`media_token`、`control_message_id` 乐观占位 `-1`、`selected_tags`）、`sync_media`（`file_id` 按 `sort_order/message_id` 排序去重）、`processed_callbacks`（`callback_id` 去重）、`sync_jobs`（`session_id + visibility` 唯一、`memos_status` / `channel_status` 双目标独立状态、错误与尝试计数、`channel_media_message_id`） | 混合 | 网关借鉴“多目标独立状态 + `media_group` 聚合暂存 + 回调去重”模式设计新表；**不直接复制 NexBridge 业务表** |
| **Webhook 与相册聚合** (`src/handlers/webhook.js:399-568`) | 用户白名单（`ALLOWED_USER_IDS`）、文字/单图/多图 `media_group_id` 暂存、防抖聚合（`DEFAULT_MEDIA_GROUP_SETTLE_MS=1200ms` + `media_token` 最新者胜出 + 回调前 `waitForMediaGroupSettle`）、`t\|idx\|sid` 与 `v\|PUB/PRV\|sid` 回调解析、创建 `sync_jobs` 并投递 `SYNC_QUEUE` | 混合 | `media_group_id` 聚合与防抖窗口可抽取为网关通用入站能力；标签交互、公开/私有归属与 Memos 同步流程归 NexBridge 业务 |
| **Memos 适配** (`src/adapters/memos.js:569-633`) | 调用 `getTelegramFile` 下载图片、转 Base64（分块 32KB 防栈溢出）、`POST /api/v1/attachments`（写死 `filename: "tg_image.jpg"`）、`POST /api/v1/memos`（`content/visibility/attachments`） | 内容同步业务 | **保留在 NexBridge 业务适配器**，不得耦合进 NexBot 核心网关，且不与 Memos 服务本体混为一谈 |
| **Queue 消费与多目标状态收敛** (`src/handlers/queue.js:634-704`) | `processQueueBatch`（最多 3 次尝试，退避 30s/120s/60s）、`processJob`（顺序执行 Memos 与 TG 频道，单目标成功后重试时跳过）、最终状态收敛（`success/partial/failed/retrying`）、回写结果消息 | 通用任务模式 + 业务执行 | 多目标独立状态机与结果聚合思想纳入 NexBot 任务分发模型；具体 Memos/频道执行归 NexBridge |
| **Worker 入口与健康检查** (`src/index.js:705-757`) | `GET /health/<ADMIN_HEALTH_SECRET>`、POST `/<SECRET_PATH>` + 可选 `X-Telegram-Bot-Api-Secret-Token`、`ctx.waitUntil` 异步处理 `message/callback_query`、`queue` 消费者 | 通用入口 | 由 NexBot 统一入口与多机器人安全路由替代 |

### 3.2 NexBridge 配置变量与现有实现局限

- **识别变量名**（仅变量名）：`TELEGRAM_TOKEN`、`TELEGRAM_WEBHOOK_SECRET`、`SECRET_PATH`、`ADMIN_HEALTH_SECRET`、`ALLOWED_USER_IDS`、`MEMOS_TOKEN`、`MEMOS_BASE_URL`、`CHANNEL_ID_PUBLIC`、`CHANNEL_ID_PRIVATE`、`MEDIA_GROUP_SETTLE_MS`、`DEPLOY_VERSION`、`DB`、`SYNC_QUEUE`。
- **已核实的现有局限与缺陷**：
  1. **权限默认放行**：`webhook.js:414-418` 中 `ALLOWED_USER_IDS` 未配置时 `allowed()` 返回 `true`（默认开放），与 NexBot 个人自用“默认拒绝”原则冲突。
  2. **Webhook Secret 非强制**：`index.js:714` 仅在 `TELEGRAM_WEBHOOK_SECRET` 存在时才校验请求头，且未使用常数时间比对。
  3. **缺少 `chat_id / user_id / topic_id` 隔离与过期校验**：`sessionId` 仅用 `media_group_id` 或 `single_${message.message_id}`（`webhook.js:495`），多机器人/多会话/多话题场景下存在碰撞风险；`getSession`（`store.js:298-309`）未过滤 `expires_at`；回调处理未校验点击者是否为会话所有者。
  4. **D1 创建 Job 与入队非原子**：`webhook.js:550-553` 先 `createJob` 再 `SYNC_QUEUE.send`，若入队失败会产生滞留 `queued` 孤立任务，缺少扫描补发机制。
  5. **重试耗尽状态不收敛**：`queue.js:638-643` 当 `message.attempts >= 3` 时直接 `message.ack()`，但 `processJob` 中若某目标仍为 `retrying`，数据库状态可能永久停留在 `retrying` 而非终态 `partial/failed`。
  6. **创建型发送缺少 `unknown` 语义**：`errors.js:17-19` 将 5xx 与网络错误直接标 `retryable=true`，`sendToChannel` 与 `createMemo` 在超时/5xx 场景重试可能导致频道重复发文或 Memos 重复创建笔记/附件（仅 `channel_media_message_id` 缓解了图文拆分后的媒体重发，未解决纯文本分片中途失败或 Memos 部分上传）。
  7. **媒体类型受限且硬编码文件名**：`webhook.js:491-492` 仅提取 `message.photo`，不支持视频/语音/文档；`memos.js:608` 固定 `filename: "tg_image.jpg"`；且直接依赖单 Bot 的 `file_id`，无法跨机器人复用。
  8. **缺少完整工程基线**：无源码仓库、无 migration 文件、无测试、无 `wrangler` 配置。

---

## 4. 两个项目的迁移边界

遵循 **NB-D01 ~ NB-D04**“通信能力集中管理、业务逻辑独立运行”原则，逐项明确三类归属：

### 4.1 归属矩阵

| 能力项 | 归属分类 | 说明与边界 |
| --- | --- | --- |
| 多机器人注册、Token/Webhook Secret 加密管理、Webhook 验签与路由 | **网关通用能力（NexBot）** | 集中于 NexBot；NexSub 与 NexBridge 不再持有 Bot Token |
| 统一 Bot API 客户端（文本/图片/相册/文件/语音/编辑/置顶/回调确认/文件下载） | **网关通用能力（NexBot）** | 融合 NexSub `client.ts`（四态与 `unknown` 语义）与 NexBridge `telegram.js`（`getFile`、`sendMediaGroup`、频道长图文） |
| 群组/超级群迁移/私聊话题管理与会话上下文标准化 | **网关通用能力（NexBot）** | 统一提取 `botKey / chatId / topicId / userId / messageId / mediaGroupId` 并做 `media_group` 聚合 |
| 不透明回调 Token 签发、归属校验、去重与按服务转发 | **网关通用能力（NexBot）** | 网关负责防篡改与路由，不解释业务载荷语义 |
| 通信 Outbox 任务记录、分布式租约、退避重试、`unknown` 挂起与人工核销 | **网关通用能力（NexBot）** | 直接复用 NexSub `outbox.ts` + `job_leases`，结合 NexBridge 多目标状态追踪能力 |
| 私人联络（访客私聊 ↔ 管理员专属话题双向中继） | **网关通用能力（NexBot）** | NexBot 新增原生能力 |
| 订阅/合租车/周期/账单/分摊/余额预测/财务报表/加密备份 | **原业务系统（NexSub）** | 完全保留在 NexSub，不受网关迁移影响 |
| 成员管理与 `tg_identities` 业务绑定、付款申报、信任/审核模式、账务幂等（`command_receipts`） | **原业务系统（NexSub）** | NexBot 仅传递已验签的 Telegram 身份与动作上下文，业务授权与幂等仍在 NexSub |
| 合租账单文案模板渲染、收款二维码原始资产管理（`qr_assets`）与定时催款规则（`runner.ts`） | **原业务系统（NexSub）** | NexSub 渲染内容/按钮定义后调用 NexBot 发送；二维码源图保留在 NexSub 或通过网关媒体接口上传 |
| Memos API 鉴权、附件上传与笔记创建 | **原业务系统（NexBridge）** | 保留为独立业务服务（不与 Memos 服务本体混为一谈，不进入 NexBot 核心网关） |
| **NexBridge 标签多选交互、公开/私有发布编排与频道目标映射** | **明确待裁决（NB-01 决策）** | 见下节 4.2 候选方案 |
| **合租账单 `telegram_message_bindings`（消息 ID / 分片 ID / 置顶状态追踪）** | **明确待裁决（NB-01 决策）** | 方案 A：网关维护 `logical_message_key -> (bot_id, chat_id, message_ids)`，支持换 Bot 后平滑新建/更新；方案 B：保留在 NexSub |

### 4.2 NexBridge 业务归属待裁决项

- **候选方案 1（推荐，符合 NB-D04 严格解耦）**：NexBridge 保留为独立业务 Worker（或轻服务），通过 Service Binding / HTTP API 接入 NexBot。NexBot 负责接收特定私聊话题的文字/相册聚合事件并转发给 NexBridge；NexBridge 返回标签选择键盘与同步决策，调用 NexBot 发送到目标频道，并自行调用 Memos API（从 NexBot 媒体代理获取文件字节流，避免暴露 Bot Token）。
- **候选方案 2**：若用户不希望单独维护 NexBridge Worker，可将其作为 NexBot 内部“可选业务插件模块”独立目录隔离，但仍需独立配置、独立数据表与独立任务状态，不污染核心网关表结构。

### 4.3 服务接入协议与媒体生命周期依赖

1. **接入方式**：同 Cloudflare 账号优先评估 **Service Bindings**（零公网暴露、低延迟，需在 `wrangler.jsonc` 声明），外部服务/第三方工具采用 **Bearer/HMAC 认证 HTTP API**（动态可配，对应后台“服务接入”菜单）。
2. **媒体生命周期与跨机器人限制**：Telegram `file_id` 严格绑定单个 Bot（不可跨 Bot 使用）。因此：
   - **出站媒体**（如 NexSub 收款二维码、加密备份文件）：业务方需保留源二进制（如 NexSub `qr_assets.image_base64`）或上传至 NexBot 临时 R2（`nexbot-media`）；网关按 `(bot_id, media_key)` 缓存 `file_id`，遇 `fileIdInvalid` 或切换机器人时自动重传源字节并刷新缓存（已验证 NexSub `batchSync.ts:442-502` 模式可行）。
   - **入站媒体**（如 NexBridge 图片上传 Memos、私人联络附件中继）：网关提供受鉴权的短期媒体下载代理（按 `bot_id + file_id` 代理拉取字节流，或短周期落盘 R2），业务方不再持有 Bot Token。

---

## 5. NexSub UI 复用方案

已完整核查 NexSub 前端实现（`src/web/App.vue`、`src/web/style.css`、`src/web/main.ts`、`src/web/components/*`、`src/web/views/AuthGateView.vue`、`src/web/views/NotificationsView.vue`、`src/web/api/client.ts`）。

### 5.1 技术栈与零外部 UI 库特性

NexSub 前端为 **Vue 3.5 + TypeScript + 原生 CSS Design Tokens（零第三方 UI 框架/图标库）**，打包体积极小，非常契合 Cloudflare Workers Static Assets，**可直接作为 NexBot 管理后台基线**。

### 5.2 可直接复用清单

| 类别 | NexSub 实际文件与行号 | 可复用内容 | NexBot 适配要求 |
| --- | --- | --- | --- |
| **主题变量与深浅色体系** | `src/web/style.css:1-79` | 完整 CSS 变量（`--bg`、`--surface`、`--surface-subtle`、`--border`、`--text`、`--muted`、`--ok/warn/err-bg/text`、`--ghost-bg`、`--skeleton-*`、`--shadow-*`、`--radius-*`、`--space-*`、`--sidebar-width`），支持 `prefers-color-scheme: dark` 与 `[data-theme="dark/light"]` 手动切换 | **品牌色适配**：浅色 `--accent` 由 `#0284c7` 调整为 NexBot 电光蓝 `#3B82F6`（辅色 `#67E8F9` 用于高亮/次级指示），深色 `--accent` 适配电光青蓝并校验对比度（WCAG AA） |
| **全局布局与响应式壳** | `src/web/App.vue:269-455`、`src/web/style.css:98-358` | 左侧固定分组导航栏（`.app-shell` + `.sidebar`）+ 右侧主内容区（`.main-shell`）；`<899px` 自动切换为顶部栏 `.mobile-topbar` + 抽屉式侧栏 + 遮罩层 + `Esc` 关闭；未登录/环境未就绪居中卡片态 | 替换品牌图标为 `assets/nexbot-logo.svg`、标题为 `NexBot`；移除 `BillReminderTicker` 业务跑马灯；替换 `NAV_GROUPS` 为 NexBot 菜单 |
| **公共视觉原语（CSS 类）** | `src/web/style.css:360-1096` | `.card` / `.card-header`、`.kpi-grid` / `.kpi-card`、`.form-section` / `.form-grid` / `.inline-form`、`.button`（主/ghost/warn/danger/small）、`.badge`（ok/degraded/err/muted）、`.table-wrap` / `.data-table`、`.modal-backdrop` / `.modal-dialog`、`.tabs` / `.tab`、`.list-item` 移动端响应式收敛、`.skeleton-line`、`.tg-preview-bubble` / `.tg-preview-btn`（Telegram 消息预览气泡！） | 直接复用；顺手清理 `style.css:98-110` 中重复定义的 `.page` 规则；统一 `DateInput.vue` 中的 `--primary` / `--text-muted` 使其与 `--accent` / `--muted` 对齐 |
| **公共 Vue 组件** | `FloatingNotice.vue:1-150`、`NavIcon.vue:1-68`、`DateInput.vue:1-606`、`AuthGateView.vue:1-214` | `FloatingNotice`（自动时长 + 悬停暂停计时 + 手动关闭 Toast）、`AuthGateView`（首次初始化 + 登录 + 记住设备 + 部署侧一次性恢复）、`DateInput`（纯原生日期选择器，若任务日志按日期筛选时按需复用）、`NavIcon`（24×24 线性 SVG 图标规范） | `FloatingNotice` 零改动复用；`AuthGateView` 仅改品牌文案；`NavIcon` 扩展 NexBot 菜单图标 |
| **前端 API 客户端与会话守卫** | `src/web/api/client.ts:1-150`、`src/web/App.vue:199-243` | 统一 `requestJson`、`X-CSRF-Token` 自动注入、401 全局回调、30 分钟无操作自动登出 | 直接复用于 NexBot 前端 |
| **通知管理交互范式（参考）** | `src/web/views/NotificationsView.vue:1-120` | 顶部 Tab 分区 + 弹窗配置 Bot Token/目标 + 一键诊断 + Outbox 列表重试/核销 + Telegram 预览气泡 | 参考交互模式重构为 NexBot 的「机器人」「会话与话题」「任务记录」「消息模板」页面，不照搬合租业务字段 |

---

## 6. NexBot 新增能力与现有缺口

对比两个基线与 `docs/NexBot-DESIGN-DECISIONS.md`，NexBot 需新建以下核心能力：

1. **多机器人配置与人工切换（NB-D05）**：
   - 缺口：NexSub 与 NexBridge 均仅支持单机器人（`id=1` 或单 Env Token）。
   - 需求：多机器人注册表（主用/备用/其他状态、独立加密 Token 与 Webhook Secret、独立 Webhook 路径 `/telegram/webhook/:botKey`、`getMe` 健康巡检）；人工切换前执行预检（目标 Bot 权限、管理员私聊可达性、私聊话题/群组/频道权限校验），切换后展示实际生效身份，不自动故障转移。
2. **Telegram 私聊话题管理（NB-D01）**：
   - 缺口：NexSub 仅支持群组/超级群 `message_thread_id`（`telegram_targets`），NexBridge 完全不支持话题。
   - 需求：支持 Bot 私聊话题（Private Chat Topics）的创建、登记、映射与生命周期管理（按业务服务或私人联络访客划分话题），需在 NB-01/NB-02 核实 Telegram Bot API 当前对私聊话题的官方支持方法与前提条件。
3. **统一消息收发、相册聚合与跨 Bot 媒体处理**：
   - 缺口：NexSub 缺 `getFile` 与 `sendMediaGroup`，且不含视频/语音；NexBridge 缺 `unknown` 状态保护、文件/语音支持及二进制重传回退。
   - 需求：统一入站事件标准化（含 `media_group_id` 防抖聚合）、统一出站接口（文本/图片/相册/文件/语音、HTML 安全转义、长文本与长 caption 自动降级）、按 `(bot_id, media_key)` 缓存 `file_id` 与源媒体回退机制（按需引入 R2 `nexbot-media`）。
4. **双向消息路由与服务接入协议**：
   - 缺口：两项目均为单体内置逻辑，无网关服务注册与路由表。
   - 需求：逻辑路由键（如 `route_key -> bot_id + chat_id + topic_id`）、服务注册（Service Binding / HTTP Endpoint + 独立接入密钥 + 允许事件/路由范围）、入站路由（按会话/话题/命令/回调 Token 前缀分发到目标服务）与出站推送 API。
5. **私人联络与双向消息中继（NB-D06）**：
   - 缺口：两项目均无此功能。
   - 需求：访客私聊机器人 → 网关为该访客创建/映射管理员侧专属联络话题 → 双向中继文字、图片、文件、语音；默认隐藏管理员账号；严格隔离访客消息与业务话题；配套黑名单、基础限流与开放策略。
6. **统一通信任务记录、去重与重试**：
   - 缺口：NexSub 仅单目标 Outbox，NexBridge 依赖 Cloudflare Queue 但缺 `unknown` 保护与死信收敛。
   - 需求：整合 NexSub Outbox（`pending/leased/sent/retry/unknown/dead/cancelled` + 租约恢复 + 人工核销）与 NexBridge 多目标子状态追踪；评估免费额度下采用 D1 Outbox + Cron/即时触发还是 Cloudflare Queues（注意 Workers 免费计划是否包含 Queues 需核实）。
7. **个人自用轻量安全机制（NB-D12）**：
   - 复用 NexSub 单所有者登录 + CSRF + 独立加密主密钥；所有私人业务与路由默认拒绝（修复 NexBridge `ALLOWED_USER_IDS` 空值放行问题）；禁止仅凭话题名称、用户输入 ID 或命令菜单可见性做权限判断；强制校验 Webhook Secret（常数时间比对）。

---

## 7. 迁移风险及待确认事项

### 7.1 风险与缺口登记表

| 编号 | 风险描述 | 证据位置 | 影响 | 严重度 | 候选处理方案 | 验证方法 |
| --- | --- | --- | --- | --- | --- | --- |
| **R-01** | NexBridge 缺少完整源码、D1 migration、wrangler 配置与测试 | `docs/NexBridge-REFERENCE.md:5-8`、`references/nexbridge-worker.bundle.js:757` | 无法确认线上真实版本与表约束，直接迁移可能遗漏隐性行为 | **高** | 在 NB-05 前由用户提供 NexBridge 原仓库或基于 bundle 冻结功能等价基线并补齐测试 | 对比线上运行行为与 bundle 逻辑清单 |
| **R-02** | NexBridge 白名单为空默认放行、Webhook Secret 可选 | `references/nexbridge-worker.bundle.js:414-418, 714` | 未配置时任意 Telegram 用户可触发同步与频道发布 | **高** | NexBot 强制默认拒绝（Deny-by-default），强制配置并常数时间校验 Webhook Secret | 单元测试覆盖空配置与错误 Secret 返回 401/503 |
| **R-03** | 创建型发送超时/5xx 重复发送与多目标状态不收敛 | `references/nexbridge-worker.bundle.js:17-19, 638-643` | 重试导致频道重复发文、Memos 重复建笔记，或状态卡死在 `retrying` | **高** | 统一采用 NexSub `unknown` 状态机（`outbox.ts:170-185`）+ 达到重试上限强制收敛为终态 `partial/failed` | 集成测试模拟 502/超时/3 次失败 |
| **R-04** | 跨机器人切换后 `file_id`、私聊话题与旧回调按钮失效 | `docs/NexBot-DESIGN-DECISIONS.md` §5、`nexsub/src/worker/telegram/batchSync.ts:442-502` | 切换备用机器人后图片发送失败、旧按钮无响应、话题映射断开 | **高** | 源媒体保留在业务侧或临时 R2，`file_id` 按 `bot_id` 缓存失效重传；切换前执行预检清单；旧 Bot 按钮给出明确提示 | NB-07 实机切换演练（主 Bot ↔ 备用 Bot） |
| **R-05** | Telegram 私聊话题（Private Chat Topics）API 能力与限制未实机核实 | `docs/NexBot-DESIGN-DECISIONS.md` §2 NB-D01 | 若 Bot API 对私聊话题的创建/回复/编辑有限制，将影响话题路由与私人联络设计 | **中-高** | NB-01 查阅 Telegram Bot API 官方文档并在测试 Bot 实机验证话题创建与 `message_thread_id` 行为 | 测试 Bot 实机调用记录 |
| **R-06** | Cloudflare Workers 免费额度限制（CPU 时间、子请求数、Queues 可用性、Cron 频率） | `docs/NexBot-DESIGN-DECISIONS.md` NB-D09、`nexsub/src/worker/scheduler/runner.ts:557` | 高频相册转发或 Queues 付费限制可能导致部署受阻 | **中** | NB-01 核实 Workers Free 套餐是否支持 Queues；若不支持，统一采用 NexSub 验证成熟的 D1 Outbox + `waitUntil` 即时派发 + Cron 兜底 | 实际 Cloudflare Worker 部署压测与日志核验 |
| **R-07** | 新旧入口切换期重复消费或重复推送 | `docs/NexBot-DESIGN-DECISIONS.md` §8 | NexSub/NexBridge 迁移期间同一账单或同步事件被双发 | **中** | Webhook 切换前暂停旧 Cron 推送、使用新旧互斥开关与 `event_key` 幂等键，保留一键回滚步骤 | NB-08 切换与回滚演练 |
| **R-08** | NexBridge `sessionId` 碰撞与 D1/Queue 非原子入队 | `references/nexbridge-worker.bundle.js:495, 550-553` | 多会话/多话题场景会话冲突，入队失败产生孤立任务 | **中** | 会话键包含 `bot_id + chat_id + topic_id + media_group_id/msg_id`；统一走 D1 Outbox 事务落库后再异步触发派发 | 并发与入队失败注入测试 |

### 7.2 待用户/设计方确认事项（进入 NB-01 前/中决策）

1. **NexBridge 业务归属**：选择方案 1（保持独立 NexBridge Worker，通过协议接入 NexBot，推荐）还是方案 2（作为 NexBot 内置独立插件模块）？是否可提供 NexBridge 原始仓库以替代 bundle？
2. **后台菜单简化方案**（`NexBot-DESIGN-DECISIONS.md` §7）：是否确认取消独立「访问权限」菜单（保留 9 个菜单，将管理员 ID/密码归入系统设置、接入密钥归入服务接入、访问范围归入消息路由、访客黑名单归入私人联络）？
3. **私人联络开放与风控规则**（NB-D06）：是否默认面向任意访客开放，还是仅白名单/口令开启？单访客限流频率、消息留存周期及拉黑策略如何设定？
4. **手动机器人切换粒度与旧任务策略**（NB-D05）：切换是全局生效还是支持按服务单独切换？切换后旧 Bot 收到的消息/旧按钮点击是静默忽略、提示迁移还是有限兼容？原 `pending/retry` 任务是否自动迁移到新 Bot（`unknown` 任务保持人工确认）？
5. **异步派发机制选型**：优先沿用 NexSub 的 D1 Outbox + `waitUntil` + Cron（零 Queues 依赖，兼容免费套餐）还是引入 Cloudflare Queues？
6. **合租账单 `telegram_message_bindings` 归属**：由 NexBot 按逻辑消息键托管消息 ID/分片/置顶状态，还是保留在 NexSub？

---

## 8. NB-01 详细设计阶段建议

### 8.1 最小产品范围（MVP 聚焦）

为避免过度设计，建议 NexBot MVP 严格收敛为：
- **核心网关**：多机器人加密配置与人工切换预检 + 统一 Bot API 客户端 + Webhook 验签/标准化/相册聚合 + 私聊话题与群组目标管理 + D1 Outbox 四态通信任务引擎。
- **接入与中继**：轻量服务接入协议（Service Binding + HTTP API）+ 不透明回调 Token 路由 + 私人联络双向中继。
- **管理后台**：直接复用 NexSub Vue 3 + 原生 CSS 基线（电光蓝青品牌色适配），覆盖确认后的 9/10 个核心菜单。

### 8.2 NB-01 详细设计核心交付物建议

1. **架构与协议规范**：定义 `InboundEvent`、`OutboundCommand`、`CallbackDispatch`、`MediaProxy` 的标准 JSON 契约，明确 Service Binding 与 HTTP API 鉴权方式及幂等键规范。
2. **D1 数据模型与迁移设计**：设计 `bots`、`bot_secrets`、`chats_topics`、`services`、`routes`、`private_contacts`、`callback_tokens`、`delivery_jobs`、`delivery_targets`、`media_cache`、`job_leases`、`audit_events` 等核心表（严禁混入业务表）。
3. **多机器人切换与回滚状态机**：定义切换前置检查清单、媒体降级重传路径、旧机器人消息处理策略与回滚方案。
4. **Telegram 私聊话题与 Cloudflare 免费额度核实**：在 NB-01 形成可验证的技术核查记录（官方 Bot API 规范 + Workers Free 配额约束）。
5. **UI 设计基线文档**：固化 NexBot CSS Token 映射表（浅/深色电光蓝青对比度校验）与页面信息架构。

### 8.3 后续阶段衔接建议

维持 `docs/NexBot-DESIGN-DECISIONS.md` §8 的 NB-01 → NB-09 路线，并在 **NB-05（NexBridge 接入）前**补齐 NexBridge 真实源码核对或功能等价测试清单，在 **NB-06（NexSub 接入）前**冻结 NexSub 账单通知与回调的等价回归用例。

---

## 9. 专项梳理最终裁决

### 裁决结论：**`READY_WITH_LIMITATIONS`**

### 裁决依据

- **具备进入 NB-01 的充分条件**：NexSub 完整源码、D1 迁移、测试套件与全局 UI 基线均已直接核实；NexBridge 参考附件核心通信与同步能力已完整拆解；通用能力与业务边界清晰，无阻断 NB-01 详细设计启动的致命障碍。
- **存在明确限制与待决项（Limitations）**：
  1. NexBridge 缺少原始源码仓库、Git 基线、D1 migration、wrangler 配置与自动化测试，当前仅能以 `references/nexbridge-worker.bundle.js` 作为参考基线（影响 NB-05 前的精确迁移核对）。
  2. Telegram Bot API 私聊话题能力、Cloudflare Workers 免费额度对 Queues/子请求的约束尚未在线实机核验（需在 NB-01 详细设计中核实）。
  3. §7.2 所列 6 项产品/架构待决策项需用户与设计方在 NB-01 阶段拍板确认。

> 本报告已完成 NB-00 全部梳理工作，现按门禁要求停止，等待用户及架构设计方审阅确认后再进入 NB-01。
