# NexBridge 与 NexSub 迁移契约（MIGRATION-CONTRACT）

- 版本：v1.0（NB-01 详细设计）
- 日期：2026-12-24
- 落实决策：NB-D03、NB-D04、NB-D14、NB-D15、NB-D19、NB-D20（覆盖 SUP-04）

---

## 1. NexBridge 迁移契约（内置独立内容同步模块）

### 1.1 基线限制声明（重要）

当前 NexBridge 仅有只读打包参考文件 `references/nexbridge-worker.bundle.js`（SHA-256: `7008caf1145c1d6584e39bb6fc3b511008005229370211f48c71c133b43ab627`，757 行），**缺失独立源码仓库、Git 提交记录、`wrangler` 配置、D1 SQL 迁移脚本、Queue 配置与自动化测试**。本文档不得将其视为已核实的完整生产工程；在 **NB-05 实施前**，须与用户核对线上实际运行行为并冻结下述功能等价清单与自动化测试用例。

### 1.2 功能等价清单与迁移归属

| 原 NexBridge 功能（bundle 位置） | 迁移后归属 | 改进与安全加固 |
| --- | --- | --- |
| Webhook 校验、Bot API 调用、`getFile`、`sendMediaGroup`、频道长图文拆分（`telegram.js:110-268`、`index.js:705-757`） | **抽取至 NexBot 网关核心** | 强制 Webhook Secret 常数时间校验；补充创建型发送 `unknown` 状态保护 |
| 文本/单图/多图 `media_group_id` 聚合与 1200ms 防抖（`webhook.js:399-568`） | **聚合能力抽取至网关核心**（`inbound_media_groups`） | 会话键升级为 `bot_id + chat_id + topic_id + media_group_id`，消除多会话碰撞 |
| 12 个内置标签（日常/灵感/待办/资料/技术/项目/工作/财务/家族/家庭/健康/旅行）、多选切换、`hasHashtag` 去重拼装（`tags.js:27-109`） | **保留于 `src/worker/modules/nexbridge/`** | 不硬编码至网关核心；回调 Token 走网关不透明 `callback_tokens` 并校验会话所有者与过期时间 |
| 公开同步（PUBLIC）与私有存档（PRIVATE）决策及目标频道映射 | **保留于 `src/worker/modules/nexbridge/`** | 通过 NexBot 逻辑路由键（如 `nexbridge.channel.public` / `nexbridge.channel.private`）调用网关发频道 |
| Memos 附件上传（`/api/v1/attachments`）与笔记创建（`/api/v1/memos`）（`memos.js:569-633`） | **保留于 `src/worker/modules/nexbridge/memos.ts`** | 通过网关内部媒体接口拉取图片字节流（不直触 Bot Token）；按实际 MIME 推断文件名后缀；**Memos 服务本体持续独立运行** |
| 异步任务执行、Memos + TG 频道双目标独立状态与结果消息回写（`queue.js:634-704`） | **接入 NexBot `delivery_jobs` + `delivery_targets`** | 修复原 bundle 重试耗尽状态卡死 `retrying` 与 D1/Queue 非原子入队问题；采用 D1 Outbox + `waitUntil` + Cron（NB-D19） |
| 用户白名单（`ALLOWED_USER_IDS`） | **由 NexBot 路由鉴权接管** | 彻底移除原 bundle 空白名单放行逻辑，强制 `admin_only` 或显式白名单默认拒绝 |

### 1.3 配置与数据迁移策略

- **配置迁移**：原 `MEMOS_BASE_URL`、`MEMOS_TOKEN` 迁为 NexBot Worker Secret/变量（仅 `modules/nexbridge` 读取）；原 `CHANNEL_ID_PUBLIC` / `CHANNEL_ID_PRIVATE` 登记为 NexBot `chat_targets` 并绑定逻辑路由键；原 `TELEGRAM_TOKEN`、`TELEGRAM_WEBHOOK_SECRET`、`SECRET_PATH` 废弃，统一使用 NexBot 多机器人配置。
- **数据迁移**：NexBridge 原 D1 表仅存短期同步会话与任务记录（`expires_at = +1 day`），**无需迁移历史暂存会话**；新模块使用全新 `nb_sync_*` 表，切流前等待旧队列清空即可。

### 1.4 切换、回滚与旧 NexBridge Worker 退役条件

- **并行验证**：NB-05 阶段先在测试机器人与测试频道/测试 Memos 实例完成全量功能等价验收（单文、单图、多图相册、超长文本 >4096、超长图文 >1024、多标签切换、公开/私有发布、单目标失败重试、结果回写）。
- **生产切换**：在 NexBot 管理员私聊建立「NexBridge 内容同步」专属话题并绑定路由 → 试发一条公开与一条私有验证成功 → 停用旧 NexBridge 机器人 Webhook（**防止同一内容经新旧双发**）。
- **回滚**：若新模块异常，暂停 NexBot 对应路由，重新注册旧 NexBridge Worker Webhook 即可在分钟级回滚。
- **退役条件（须全部满足）**：NexBot 内置 NexBridge 在生产稳定运行 ≥7 天无严重故障 + 公开/私有/相册/长文/失败恢复均经实际运行验证 + 用户明确确认 → 下线并删除旧 NexBridge Worker、旧 Queue 与旧 Webhook。

---

## 2. NexSub 迁移契约（外部独立业务服务接入）

### 2.1 边界划分与零业务入侵原则（NB-D04、NB-D20）

| 能力 | 迁移后归属 | 说明 |
| --- | --- | --- |
| 订阅、合租车、周期日历、账单出账、分摊、付款申报、信任/审核模式、账户余额与预测、加权汇率、财务报表、CSV 导入、加密备份 `.nxbk`、`command_receipts` 幂等、定时出账与催款决策（`runner.ts`） | **完全保留在 NexSub** | NexBot 绝不触碰账务计算与 NexSub D1 数据库 |
| 合租账单文案模板渲染（`templates.ts`）、收款二维码原始二进制（`qr_assets`）、成员与 TG 身份业务绑定（`tg_identities.member_id`） | **保留在 NexSub** | NexSub 渲染好最终 HTML 文本与按钮动作载荷后提交 NexBot |
| Bot Token/Webhook Secret 存储、Webhook 接收验签、Bot API 收发/编辑/置顶/相册、群组与超级群迁移发现、不透明回调 Token 签发校验、Outbox 派发与 `unknown` 通信状态管理、`telegram_message_bindings`（物理消息 ID/分片/置顶映射） | **迁入 NexBot 网关** | NexSub 仅保留 `bill_batch_id <-> logicalMessageKey`（如 `nexsub:batch:<id>`）与 `car_id <-> routeKey` |

### 2.2 NexSub 接入 NexBot 接口清单

1. **出站推送**：
   - 合租账单发送/原地更新 → `POST /api/gw/v1/messages/dispatch`（`mode: "upsert"`, `logicalMessageKey: "nexsub:batch:<id>"`, `pin/unpinOnUpdate`）。
   - 催款提醒（引用原账单）→ `POST /api/gw/v1/messages/dispatch`（`mode: "create"`, `replyToLogicalMessageKey: "nexsub:batch:<id>"`）。
   - 管理员审核私聊（含确认/驳回按钮）、续费/低余额预警、每日摘要 → `POST /api/gw/v1/messages/dispatch`（`routeKey: "nexsub.admin.dm"`）。
   - 加密备份 `.nxbk` 发送 → `PUT /api/gw/v1/media/<key>`（`ephemeral`）+ `dispatch` 发送文档。
   - 收款二维码同步 → `PUT /api/gw/v1/media/nexsub:qr:<id>`（`reusable`）。
2. **入站接收（NexBot → NexSub Service Binding / HTTP）**：
   - `callback_query`：`pay_bill`（付款申报/首次未绑定认领）、`claim_accept` / `claim_reject`（管理员审核）、`register_member`（群成员登记）。
   - `command`：群内 `/register`、成员登记交互。
   - `chat_member` / `my_chat_member`：同步群成员发现记录（仅更新 `telegram_member_discoveries`，不自动上车）。
3. **成员在线核实**：NexSub `lookup.ts` 改为调用 `GET /api/gw/v1/targets/lookup-member`。

### 2.3 新旧入口切换、防重与回滚方案

- **改造开关（NB-06）**：在 NexSub 引入通信驱动模式开关 `TELEGRAM_GATEWAY_MODE = "direct" | "nexbot"`（默认 `direct`，确保 NB-06 开发与回归期间旧逻辑完好可回退）。
- **防止双发与重复消费**：
  1. 切换前开启 NexSub 自动化暂停（`automation_paused = 1`），排空 NexSub 现有 `outbox_events`。
  2. 将群组/管理员路由在 NexBot 侧配置完毕并完成测试私聊预览。
  3. 同步执行：停用 NexSub 旧 Bot Webhook → 切换 `TELEGRAM_GATEWAY_MODE = "nexbot"` → 恢复 NexSub 自动化。
  4. **幂等兜底**：NexSub 的 `submitPaymentClaim`、`reviewPaymentClaim` 与 `reminder_dispatches` 仍保留原有 `command_key` 与唯一约束，即使网关重投入站事件也绝不产生重复记账。
- **回滚策略**：若生产切换异常，暂停 NexSub 自动化 → 切回 `TELEGRAM_GATEWAY_MODE = "direct"` → 重新注册 NexSub 原 Webhook → 恢复自动化。待 NexBot 渠道稳定运行并通过 NB-08 验收后，再移除 NexSub 内置旧 Telegram 直连代码与旧 Bot Token 配置。
