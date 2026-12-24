# NB-01：系统详细设计与正式文档审阅报告（NB-01-REVIEW）

- 报告日期：2026-12-24
- 执行阶段：NB-01（系统详细设计及正式项目文档编制）
- 开发分支：`dev`（仅编制文档，未编写业务功能代码、未修改 NexSub、未创建云资源、未部署、未提交推送）
- 最终裁决：**`READY_WITH_LIMITATIONS`**

---

## 1. 本轮实际完成内容

以 NB-00 双基线梳理成果与 `docs/NexBot-DESIGN-DECISIONS.md`（v0.4，NB-D01～NB-D20）为权威依据，结合 Telegram Bot API 与 Cloudflare 官方文档核验结果，完成全部 **10 份正式项目技术文档** 的编制，并执行了文档级交叉一致性审查。

---

## 2. 正式文档目录

| 序号 | 文档路径 | 核心内容 |
| --- | --- | --- |
| 1 | `docs/ARCHITECTURE.md` | 单 Worker 模块化架构、技术选型、模块单向依赖、内置 NexBridge 边界、目录结构与安全边界 |
| 2 | `docs/API-CONTRACT.md` | `/api/gw/v1/*` 标准服务接入协议（Service Binding & HTTP）、出入站载荷、回调同步应答与媒体代理 |
| 3 | `docs/DATABASE-SCHEMA.md` | D1 数据模型（系统/认证、多机器人加密凭据、逻辑消息映射、入站持久化、Outbox 多目标、媒体、私人联络与 `nb_sync_*` 独立表）及 4 阶段迁移顺序 |
| 4 | `docs/MESSAGE-ROUTING.md` | 8 级确定性入站路由优先级、防环与去重、8 态 `delivery_jobs` 状态机、多目标收敛、租约崩溃恢复与 `unknown` 人工闭环 |
| 5 | `docs/TELEGRAM-DESIGN.md` | 多机器人配置、私聊话题官方核查与降级方案、全局手动切换 5 项预检/回滚、跨 Bot 媒体与私人联络双向中继 |
| 6 | `docs/MIGRATION-CONTRACT.md` | NexBridge 内置化迁移与退役条件、NexSub 零账务入侵接入与 `direct/nexbot` 回退方案 |
| 7 | `docs/UI-SPEC.md` | NexSub Vue 3 + 原生 CSS 复用清单、电光蓝青品牌色深浅色 Token、9 个一级菜单职责与移动端响应式规范 |
| 8 | `docs/DEPLOYMENT.md` | Cloudflare Workers Builds Git 集成部署、资源命名、Secrets 规范、官方免费额度评估与云端验收流程 |
| 9 | `docs/TEST-PLAN.md` | 10 类自动化测试矩阵、NexBridge 功能等价、NexSub 财务零回归红线与真实云端验收清单 |
| 10 | `docs/CURRENT-PLAN.md` | NB-02～NB-09 分阶段实施目标、依赖、交付物、门禁与回滚措施 |

---

## 3. 核心技术选型与设计结论

1. **单 Worker 模块化 + 零过度设计**：沿用 NexSub 成熟技术栈（TypeScript 5.9 + Hono 5 + D1 + Vue 3.5 原生 CSS + `grammy/types` 仅类型），不引入微服务、Redis、复杂 RBAC、工作流引擎或 AI 意图识别。
2. **可靠任务引擎**：采用 `D1 Outbox + waitUntil 即时触发 + Cron 租约恢复与重试`（NB-D19）；重要入站事件先以 `(bot_id, update_id)` 落盘 `inbound_events` 再异步路由；创建型发送超时/5xx 及租约过期一律转入 `unknown` 禁止盲目重发；重试耗尽强制收敛终态。
3. **严格边界隔离**：
   - `modules/nexbridge` 与网关核心单向解耦，使用独立 `nb_sync_*` 表，仅通过标准内部接口使用网关能力；Memos 服务本体持续独立。
   - NexSub 仅保留业务对象与 `logicalMessageKey` 关联，Telegram 物理消息/分片/置顶映射由 NexBot `logical_messages` 托管（NB-D20）。
   - 管理 API（`/api/v1/*`）、服务协议（`/api/gw/v1/*`）与 Webhook（`/telegram/webhook/:botKey`）三通道鉴权严格隔离；私人业务默认拒绝未授权访问。

---

## 4. 已确认决策落实追溯矩阵（NB-D01～NB-D20 & SUP-02～SUP-07）

| 决策 / 补充项 | 落实文档与章节 | 验收要求对应 |
| --- | --- | --- |
| **NB-D01 / D02** 统一网关、私聊话题、Token 集中 | `ARCHITECTURE.md` §1/§3、`TELEGRAM-DESIGN.md` §2/§3 | `TEST-PLAN.md` §1(6), §3 |
| **NB-D03** 优先复用 NexSub/NexBridge 成熟能力 | `ARCHITECTURE.md` §2、`UI-SPEC.md` §4、`MIGRATION-CONTRACT.md` | `CURRENT-PLAN.md` NB-02/04/05 |
| **NB-D04 / D15** NexSub 保留业务，NexBridge 迁为内置独立模块，Memos 独立 | `ARCHITECTURE.md` §4.2、`DATABASE-SCHEMA.md` §2.8、`MIGRATION-CONTRACT.md` §1/§2 | `TEST-PLAN.md` §2.1, §2.2 |
| **NB-D05 / D18** 多机器人全局手动切换、不自动迁移、旧按钮有限兼容 | `TELEGRAM-DESIGN.md` §4、`DATABASE-SCHEMA.md` §2.2/§2.6、`MESSAGE-ROUTING.md` §1.1 | `TEST-PLAN.md` §1(9) |
| **NB-D06 / D17** 私人联络默认开放、独立话题、四类媒体、黑名单限流、短期清理 | `TELEGRAM-DESIGN.md` §6、`MESSAGE-ROUTING.md` §1.1、`DATABASE-SCHEMA.md` §2.7/§3.1 | `TEST-PLAN.md` §1(10) |
| **NB-D07 / D08 / D11 / D16** 品牌 A 方案、NexSub UI 基线、9 个一级菜单 | `UI-SPEC.md` §1–§5 | `CURRENT-PLAN.md` NB-04 |
| **NB-D09 / D10** WSL 开发 + Workers Git 集成云端构建验收 | `DEPLOYMENT.md` §1/§5 | `TEST-PLAN.md` §3 |
| **NB-D12 / D13** 个人自用轻量安全 + 协作分工 | `ARCHITECTURE.md` §7、`CURRENT-PLAN.md` NB-07 | `TEST-PLAN.md` §1(6) |
| **NB-D14** NexBridge 仅作参考附件，NB-05 前补齐基线与测试 | `MIGRATION-CONTRACT.md` §1.1、`CURRENT-PLAN.md` NB-05 | `TEST-PLAN.md` §2.1 |
| **NB-D19** D1 Outbox + waitUntil + Cron，重要入站先落盘 | `DATABASE-SCHEMA.md` §2.5/§2.6、`MESSAGE-ROUTING.md` §2/§3 | `TEST-PLAN.md` §1(4)(5) |
| **NB-D20** 逻辑消息映射归 NexBot 管理 | `API-CONTRACT.md` §2.1、`DATABASE-SCHEMA.md` §2.3、`MIGRATION-CONTRACT.md` §2.1 | `TEST-PLAN.md` §2.2 |
| **SUP-02～SUP-07** 入站落盘/越权隔离/NexBridge 基线/实机方案/媒体清理/UI 规范 | 分别落实于 `DATABASE-SCHEMA.md`、`MESSAGE-ROUTING.md`、`MIGRATION-CONTRACT.md`、`TELEGRAM-DESIGN.md`、`UI-SPEC.md` | `TEST-PLAN.md` & `CURRENT-PLAN.md` |

---

## 5. 官方技术能力核查结果及来源

1. **Telegram Bot API 官方文档（`core.telegram.org/bots/api`，2026-12 核查）**：
   - **私聊话题已官方支持**：通过 `@BotFather` 开启 Threaded Mode 后，`User` 对象返回 `has_topics_enabled` 与 `allows_users_to_create_topics`；`createForumTopic` 支持传入私聊用户 `chat_id` 创建话题，消息携带 `message_thread_id` 与 `is_topic_message`，支持直达链接 `https://t.me/<bot_username>/<message_thread_id>`。
   - **公网 API 文件限制**：`getFile` 下载上限 20 MB，`sendPhoto` 上传上限 10 MB，`sendDocument/sendVideo` 上传上限 50 MB。
   - **仍需实机验证项**：私聊话题的编辑/关闭/删除客户端表现、访客关闭自建话题后的交互体验（计划于 NB-03 经授权使用测试 Bot 验证）。
2. **Cloudflare 官方文档（`developers.cloudflare.com`，2026-12 核查）**：
   - **Workers Free**：100,000 请求/天、10 ms CPU/次、50 子请求/次、128 MB 内存；Cron Triggers 3 个/Worker（5 个/账号，最小 1 分钟）；Workers Builds 3,000 构建分钟/月、1 并发。
   - **D1 Free**：500 万行读/天、10 万行写/天、5 GB 总存储（单库 500 MB）、7 天 Time Travel。
   - **R2**：10 GB/月免费存储额度、零出站费。
   - **Queues**：Free 套餐已开放（10,000 操作/天、24 小时固定保留）；按 NB-D19 第一版仍优先 D1 Outbox，Queues 留作后续扩展。

---

## 6. 文档交叉审查结果

逐项执行 10 维交叉审查，结论如下：
- **架构与迁移边界**：10 份文档对 NexBridge 内置边界、Memos 独立、NexSub 外部独立与 `logical_messages` 归属完全一致，无冲突。
- **协议与数据模型**：`API-CONTRACT.md` 全部核心字段均在 `DATABASE-SCHEMA.md` 具备明确表、唯一约束与索引支撑。
- **任务状态机**：`delivery_jobs`（8 态）与 `delivery_targets`（6 态）转换闭合，无卡死状态，覆盖 `unknown` 与租约崩溃恢复。
- **安全与防越权**：Webhook、服务接入、管理后台三套认证互不混用；私人业务默认拒绝；访客无法触及业务路由与管理命令。
- **反过度设计检查**：无多余基础设施与框架，严格契合个人自用规模。

---

## 7. 未解决风险及待确认事项

1. **NexBridge 缺失原始工程（继承限制）**：NB-05 实施前须与用户核对线上 NexBridge 实际配置/行为并冻结等价测试清单。
2. **私聊话题与实机资产验证（计划内待验）**：需在 NB-03/NB-04 经用户授权使用测试 Bot 验证私聊话题实机行为、候选用户名可用性与 A 方案头像裁切。
3. **默认运维参数确认（非阻塞，可在 NB-02/NB-03 微调）**：
   - 私人联络默认限流：建议 `6 条/分钟`、`30 条/小时`（后台可调）。
   - 短期数据清理周期：建议 `inbound_events` 保留 `7 天`、`ephemeral` 临时媒体保留 `24 小时`、`sent/cancelled` 任务记录保留 `30 天`。
   - Cron 默认频率：建议 `*/5 * * * *`（每 5 分钟兜底恢复与重试，日常由 `waitUntil` 秒级即时派发）。

---

## 8. NB-02 开发准备情况

- NexBot `dev` 分支状态清晰，架构、协议、D1 迁移顺序（0001–0003）、测试基线与验收门禁均已固化。
- NexSub 可复用源码路径（`client.ts`、`webhook.ts`、`db/telegram.ts`、`outbox.ts`、`reminders.ts`、`app.ts`）已在 NB-00 精确定位。
- 待用户及设计方审阅通过 NB-01 后，即可立即启动 NB-02 工程初始化与核心模块开发。

---

## 9. 最终裁决

### 裁决结论：**`READY_WITH_LIMITATIONS`**

- **判定理由**：NB-01 全部 10 份正式技术文档已编制完成并通过交叉一致性审查，NB-D01～NB-D20 全部落实，官方能力核查清晰，具备进入 NB-02 开发的完备设计依据；现存限制（NexBridge 原始工程缺失、私聊话题与云端实机验证待后续阶段执行、3 项默认运维参数微调确认）均已在后续阶段设置前置门禁与降级方案，不阻塞 NB-02 启动。

> 本轮 NB-01 已完成并按授权边界停止，现提交全部文档供用户与设计方审阅，未自动进入 NB-02。
