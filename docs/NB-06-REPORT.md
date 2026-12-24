# NB-06：NexSub 接入与完整业务回归报告（NB-06-REPORT）

- 报告日期：2026-12-25
- 执行阶段：NB-06（NexSub `TELEGRAM_GATEWAY_MODE = "nexbot"` 适配层与零财务退化回归）
- 当前状态：**`LOCAL_VERIFIED`（NexSub 独立特性分支 `feat/nexbot-gateway` 全部 23 测试文件 / 115 用例全绿，零账务核心改动；待用户授权推送分支与云端联调验证）**

---

## 1. 仓库分支与隔离边界

- **NexSub 仓库**：`/home/zen/projects/nexbot/nexsub`
- **特性分支**：`feat/nexbot-gateway`（基于 `main` `2e3ac31` 创建，未改动 `main`）
- **零财务入侵核验**：本次改造仅触及通信接入层与环境变量配置，**未修改任何账单计算、分摊、结算、账户余额、加权汇率或报表核心文件**（`bills.ts`、`settlements.ts`、`accounts.ts`、`weightedRates.ts`、`reports.ts` 均 0 改动）。
- **双向回退保障**：`TELEGRAM_GATEWAY_MODE` 默认为 `"direct"`，现有直连 Telegram Bot API 路径 100% 保留；配置 `TELEGRAM_GATEWAY_MODE = "nexbot"` 后无需 `TELEGRAM_BOT_TOKEN` 即可经由 NexBot 统一网关收发。

---

## 2. NexSub 实际改动文件清单（`feat/nexbot-gateway`）

- `src/worker/telegram/nexbotGateway.ts`（新增）：
  - `NexBotGatewayAdapter`：优先使用 Cloudflare Service Binding（`env.NEXBOT_SERVICE`），支持 HTTP API 回退（`env.NEXBOT_API_BASE_URL`），封装 `dispatchMessage`、`uploadMedia`、`lookupMember`；
  - `syncBillBatchViaNexBot` & `dispatchOutboxRowViaNexBot`：通过 `POST /api/gw/v1/messages/dispatch`（`mode: "upsert"`, `logicalMessageKey: "nexsub:batch:<id>"`, `pin`/`unpinOnUpdate`）推送合租账单、上传可复用收款二维码、发送催款提醒（`replyToLogicalMessageKey`）与管理员审核/预警私聊；
  - `verifyNexBotInboundSignature` & `handleNexBotInboundRequest`：实现 `POST /api/v1/nexbot/inbound` 的 ±300s 防重放 + HMAC-SHA256 常数时间验签，分发 `pay_bill`（含首次未绑定认领 Scheme B）、`claim_accept` / `claim_reject`、`register_member`、`/register` 与 `chat_member` 发现，并复用 NexSub 原有 `submitPaymentClaim` / `reviewPaymentClaim` 与 `command_receipts` 幂等校验。
- `src/worker/env.ts` & `.dev.vars.example`：新增 `TELEGRAM_GATEWAY_MODE`、`NEXBOT_SERVICE`、`NEXBOT_API_BASE_URL`、`NEXBOT_SERVICE_KEY`、`NEXBOT_API_TOKEN`、`NEXBOT_CALLBACK_SECRET`、`NEXBOT_ADMIN_ROUTE_KEY`。
- `src/worker/http/routesTelegram.ts`：挂载 `POST /api/v1/nexbot/inbound`（仅 HMAC 验签，严禁接受 Web Cookie）。
- `src/worker/scheduler/outbox.ts`：`nexbot` 模式下通过 `NexBotGatewayAdapter` 派发 Outbox 任务（不依赖 `TELEGRAM_BOT_TOKEN`）。
- `src/worker/telegram/lookup.ts`：`nexbot` 模式下通过 `/api/gw/v1/targets/lookup-member` 在线核实成员。
- `tests/integration/nb06-nexbot-gateway.test.ts`（新增）：覆盖无 Bot Token 网关出站 `upsert` + 置顶、HMAC 验签拦截、信任模式付款、`pay_bill` 重复回调幂等防重复记账、结清自动取消置顶与移除按钮、`lookup-member` 代理。

---

## 3. NexSub 完整自动化回归结果

- **执行命令**：
  ```bash
  cd /home/zen/projects/nexbot/nexsub && PATH=/home/zen/.nvm/versions/node/v22.24.0/bin:/usr/local/bin:/usr/bin:/bin npm run check
  ```
- **真实结果（退出码 `0`）**：
  - `npm run lint`（`eslint .`）：**PASS**（0 errors, 0 warnings）
  - `npm run typecheck`（worker + test + `vue-tsc` web）：**PASS**（0 errors）
  - `npm run test`（`vitest run`）：**23 test files passed (23), 115 tests passed (115)**，耗时 11.38s：
    - NexSub 原有 S01–S08 全部 22 测试文件 / 114 用例 100% 通过（零退化）；
    - 新增 `tests/integration/nb06-nexbot-gateway.test.ts`：1 passed。

---

## 4. 未执行项与后续联调步骤

- 本轮未在 `nexsub` 执行提交/推送、未改动 `nexsub/main`、未执行本地部署构建或生产切换。
- 待用户确认后，可分别：
  1. 在 `nexbot` 推送刚完成的「消息路由一键预设与下拉选择」UX 改造；
  2. 在 `nexsub` 提交并推送 `feat/nexbot-gateway` 分支；
  3. 进入 **NB-07（全链路联合测试、故障模拟、主备切换演练与独立审查）**。
