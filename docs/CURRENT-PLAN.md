# NexBot 分阶段实施计划（CURRENT-PLAN）

- 版本：v1.0（NB-01 详细设计产出）
- 日期：2026-12-24
- 依据：`docs/NexBot-DESIGN-DECISIONS.md`（v0.4）与 NB-01 全套技术文档
- 治理原则：严格按阶段审批推进，所有开发在 `dev` 分支进行，验收并经用户确认后方可合并 `main`；不擅自跨阶段编码或发布。

---

## 阶段总览与依赖关系

```text
NB-01 (详细设计·当前) ──▶ NB-02 (核心工程/收发/媒体/Outbox)
                            │
                            ▼
                      NB-03 (路由/话题/服务协议/私人联络)
                            │
                            ▼
                      NB-04 (Vue 管理后台 & 手动切换)
                            │
                  ┌─────────┴─────────┐
                  ▼                   ▼
        NB-05 (NexBridge 迁入)   NB-06 (NexSub 接入回归)
                  └─────────┬─────────┘
                            ▼
              NB-07 (联合测试/切换演练/独立审查)
                            │
                            ▼
              NB-08 (生产切换/回滚演练/旧实现退役)
                            │
                            ▼
              NB-09 (NexPOS/NexVia/第三方接入)
```

---

## NB-02：工程骨架、公共消息收发、媒体处理与 Outbox 引擎

- **当前状态**：**`DONE`（已验收关闭，2026-12-24）**
  - 本地验证：Node `v22.23.4` / npm `10.9.9`，`npm ci --offline && npm run check` 全绿（lint 0 错、typecheck 0 错、4 测试文件 10 用例全通过）。
  - 云端验收：合并至 `main`（Commit `f887552bb88936971eec7aa9ba922917b4514b24`），Cloudflare Workers Builds 自动构建部署至 `https://nexbot.miozen.workers.dev` 成功；`nexbot-db`（`5a0bd971-1841-4df5-a59a-5a59ee0ba8f8`）完成 `0001–0003` 迁移；在线首页与 `/api/v1/health` 实测返回 `ok`、`production · 0.1.0`、`connected / compatible (3 / 3)`。
- **开发目标**：初始化 NexBot Worker 工程骨架、D1 迁移（0001–0003）、统一 `TelegramApiClient`、加密凭据管理、媒体代理与 D1 Outbox 状态机。
- **授权范围**：仅编写 NexBot 后端核心代码与单元/集成测试；不修改 NexSub，不建生产云资源。
- **前置依赖**：NB-01 审阅通过并批准进入 NB-02。
- **实施任务**：
  1. 初始化 `package.json`、`tsconfig*.json`、`wrangler.jsonc`、`migrations/0001–0003` 与 Hono 应用骨架（复用 NexSub 安全头、错误处理、Schema 门禁与认证模块）。
  2. 抽取并扩展 `TelegramApiClient`（含 `getFile`、`sendMediaGroup`、`sendVoice`、`createForumTopic`、四态与 `unknown` 语义）。
  3. 实现多机器人 AES-GCM 凭据读写与 `/telegram/webhook/:botKey` 强制常数时间验签 + `inbound_events` 持久化去重。
  4. 实现 `inbound_media_groups` 防抖聚合、`media_assets` / `media_bot_cache` 跨 Bot 缓存与回退、D1 Outbox + `job_leases` + 多目标状态机 + Cron 恢复。
- **预期交付物**：核心源码、D1 迁移文件、单元与 D1 集成测试套件、`docs/NB-02-REPORT.md`。
- **验收与门禁**：`npm run lint && npm run typecheck && npm run test` 全绿；覆盖四态错误、`unknown` 保护、租约恢复与并发去重；通过独立审查后进入 NB-03。
- **风险与回滚**：尚无生产流量，失败直接保留在 `dev` 分支修复。

---

## NB-03：双向消息路由、私聊话题、服务接入协议与私人联络

- **当前状态**：**`PASSED_WITH_LIMITATIONS`（2026-12-24 已完成 `main` 合并 `4bcae31`、远程 D1 `0004` 迁移与云端 `ok / compatible (4 / 4)` 验收；SUP-05 真实测试 Bot 私聊话题实机核验待接入测试机器人后补测，详见 `docs/NB-03-REPORT.md`）**
- **开发目标**：打通入站确定性路由优先级、逻辑消息映射（NB-D20）、不透明回调 Token 路由、`/api/gw/v1/*` 服务接入协议与私人联络双向中继（NB-D17）。
- **授权范围**：NexBot 路由、协议与私人联络模块及测试；可在用户授权下使用测试 Bot 验证私聊话题实机行为（SUP-05）。
- **前置依赖**：NB-02 验收通过。
- **实施任务**：
  1. 实现 8 级确定性入站路由与 `access_policy` 默认拒绝鉴权。
  2. 实现 `logical_messages` 原地编辑/分片/置顶映射与 `callback_tokens` 归属校验/有限兼容逻辑。
  3. 实现 `/api/gw/v1/*`（Service Binding & HTTP 认证、作用域校验、`Idempotency-Key`、3 秒同步回调应答、媒体代理）。
  4. 实现私人联络模块（访客独立话题、四类媒体双向中继、全局开关、黑名单、限流与防越权）。
- **预期交付物**：路由/协议/私人联络源码、契约与防越权集成测试、`docs/NB-03-REPORT.md`（含私聊话题实机核验记录）。
- **验收与门禁**：全部防越权、防循环转发、回调伪造拦截与限流测试通过；私聊话题实机验证记录闭环。
- **风险与回滚**：若实机测试发现 Telegram 私聊话题某 API 存在未文档化限制，立即按 `TELEGRAM-DESIGN.md` §3.1 启用普通私聊/群组话题降级方案并更新设计文档。

---

## NB-04：管理后台 UI 与全局手动机器人切换

- **当前状态**：**`DONE`（2026-12-24 已合并 `main` `976163b` 完成云端构建，管理员初始化、9 菜单切换、深浅色主题、测试机器人 Webhook 注册与 `/bind` 实机绑定均已验通）**
- **开发目标**：基于 NexSub UI 基线完成 NexBot Vue 3 管理后台（9 个一级菜单）与全局手动机器人切换预检/执行/回滚闭环（NB-D11、NB-D16、NB-D18）。
- **授权范围**：`src/web/*` 与 `src/worker/admin/*`；验收确认后合并 `main` 触发 `nexbot` 云端构建验证。
- **前置依赖**：NB-03 验收通过。
- **实施任务**：
  1. 复用 NexSub CSS Token、布局壳、`FloatingNotice`、`AuthGateView`、`NavIcon` 与 API 客户端，适配电光蓝青品牌色与 `assets/nexbot-logo.svg`。
  2. 实现 9 个一级菜单页面与对应管理 API。
  3. 实现全局手动切换 5 项预检、原子切换、旧待发任务人工迁移、一键回滚与 `unknown` 任务人工核销界面。
- **预期交付物**：完整前后端管理后台、管理 API 集成测试、预发环境云端构建成功日志与桌面/移动端响应式验收记录。
- **验收与门禁**：9 菜单完整可用、深浅色对比度合格、A 方案图标与 Favicon 适配通过、预发云端构建与登录/CSRF/切换流程实测通过。

---

## NB-05：NexBridge 内置内容同步模块迁移与功能等价验收

- **当前状态**：**`CLOUD_VERIFIED`（2026-12-25 已完成 `main` 合并 `565ef71`、D1 `0005` 迁移与云端部署，`nexbridge_builtin` 已在线显示；待后续测试频道/Memos 实机验收后在 NB-08 退役旧 NexBridge Worker，详见 `docs/NB-05-REPORT.md`）**
- **开发目标**：将 NexBridge 迁入 `src/worker/modules/nexbridge/`，补齐独立表（`0005_module_nexbridge.sql`）与全量功能等价测试，完成预发环境实机等价验收（NB-D15）。
- **授权范围**：仅开发 `modules/nexbridge/` 与后台模板/路由摘要对接；不改动线上旧 NexBridge Worker。
- **前置依赖**：NB-04 验收通过 + 与用户冻结 NexBridge 线上行为等价清单（SUP-04）。
- **实施任务**：
  1. 实现 12 标签多选与 `#标签` 去重、公开/私有频道逻辑路由、Memos 附件上传（经网关媒体接口）与笔记创建适配器。
  2. 接入 NexBot `delivery_jobs` + `delivery_targets` 多目标状态机与结果消息回写。
  3. 编写并执行 `TEST-PLAN.md` §2.1 全部等价用例及预发实机测试（测试频道 + 测试 Memos）。
- **预期交付物**：内置 NexBridge 模块源码、迁移文件、等价测试报告与实机验证记录。
- **验收与门禁**：确认网关核心零硬编码 NexBridge 逻辑；单目标失败重试不重复建笔记/不重发相册；空配置默认拒绝。

---

## NB-06：NexSub 接入与完整业务回归

- **当前状态**：**`LOCAL_VERIFIED`（2026-12-25 已在 NexSub 独立分支 `feat/nexbot-gateway` 完成 `TELEGRAM_GATEWAY_MODE = "direct" | "nexbot"` 适配层，NexSub 全部 23 测试文件 / 115 用例全绿且零账务改动，详见 `docs/NB-06-REPORT.md`）**
- **开发目标**：为 NexSub 新增 `TELEGRAM_GATEWAY_MODE = "nexbot"` 适配层，通过 Service Binding / HTTP 接入 NexBot，完成零财务退化的全量业务回归（NB-D04、NB-D20）。
- **授权范围**：经用户单独批准后，在 NexSub 新建独立特性分支进行接入改造（保留 `direct` 回退路径），严禁改动 NexSub 账务核心逻辑。
- **前置依赖**：NB-04 验收通过（可与 NB-05 并行准备，联调在 NB-04 后）。
- **实施任务**：
  1. 在 NexSub 实现 `NexBotGatewayAdapter`（出站推送/更新/置顶、QR 媒体同步、加密备份发送、入站回调验签与成员核实）。
  2. 在预发环境完成 NexSub ↔ NexBot 全量回归（账单首推/原地更新/结清取消置顶、信任与审核付款、首次认领绑定、催款、重复回调幂等）。
- **预期交付物**：NexSub 适配分支代码、全量业务回归测试结果、预发联调验收报告。
- **验收与门禁**：NexSub 原有 S01–S08 测试全绿 + 网关模式回归全绿 + `direct/nexbot` 双向回退验证通过。

---

## NB-07：联合测试、故障模拟、手动切换演练与独立审查

- **开发目标**：在预发环境对 NexBot + 内置 NexBridge + NexSub 进行全链路联合压测、故障注入、主备 Bot 手动切换与独立代码审查（可由 Codex 执行独立复核，NB-D13）。
- **前置依赖**：NB-05 与 NB-06 均通过验收。
- **实施任务**：模拟 Telegram 429/502/超时（验证 `unknown` 人工闭环）、Memos 故障、主备 Bot 实机切换与回滚、私人联络防越权与限流、10ms CPU / 50 子请求边界核验、独立安全与架构审查。
- **验收与门禁**：零高危未闭环问题，形成《NB-07 联合验收与独立审查报告》。

---

## NB-08：生产切换、回滚验证与旧实现退役

- **开发目标**：在全部开发与验收完成后，经用户确认清理 `nexbot-db` 测试数据并重新初始化，配置正式生产 Bot 与 Secrets，分步完成 NexBridge 与 NexSub 生产切流，验证回滚预案，并在稳定期后退役旧实现。
- **前置依赖**：NB-07 独立审查 `PASS` 且获用户生产发布授权。
- **实施任务**：
  1. 合并 `main` 并核对云端构建 Commit、日志与健康状态；配置生产 Secrets 与主备生产 Bot。
  2. 先切流 NexBridge（停旧 Webhook防双发），再切流 NexSub（暂停自动化 → 排空旧 Outbox → 切网关模式 → 恢复自动化）。
  3. 观察 ≥7 天稳定运行无严重故障后，经用户确认退役旧 NexBridge Worker 及 NexSub 旧直连代码。

---

## NB-09：NexPOS、NexVia 及第三方服务接入

- **开发目标**：在 NexBot 生产稳定后，直接通过「服务接入」与「消息路由」配置接入 NexPOS、NexVia 及其他个人工具，验证“新增常规业务无需修改网关核心代码”的设计目标。
- **前置依赖**：NB-08 生产稳定运行。
