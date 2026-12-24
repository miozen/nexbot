# NB-02：工程初始化与公共通信能力开发报告（NB-02-REPORT）

- 报告日期：2026-12-24
- 执行阶段：NB-02（基础工程初始化与公共通信核心开发）
- 最终裁决：**`PASSED`（NB-02 已完成云端构建与在线运行验收并正式关闭）**

---

## 1. 本轮实际执行范围

严格按照 NB-02 授权范围实施，完成了 NB-02.1～NB-02.7 全部基础工程与公共通信核心能力：
- 基础工程骨架（TypeScript 5.9、Hono 5、Vue 3.5、Vite 8、Vitest 5 + `@cloudflare/vitest-plugin`、ESLint 10、SVG/Favicon 集成、Cloudflare Workers Git 构建配置）。
- D1 基础数据模型与 3 步增量迁移脚本（`0001`～`0003`）。
- 统一 `TelegramApiClient`、多机器人加密凭据管理、强制验签 Webhook 与入站持久化去重、D1 Outbox 多目标任务引擎与 Cron 调度恢复、基础媒体处理与跨 Bot `file_id` 隔离回退。
- 未超范围提前实现完整消息路由管理、私聊话题全生命周期、私人联络完整交互、九菜单完整后台、NexBridge 业务迁移或 NexSub 改造；未修改 NexSub，未创建云资源，未执行本地部署构建或 Wrangler 发布，未提交推送。

---

## 2. 分支及 HEAD 信息

- **仓库**：`miozen/nexbot`（`/home/mio/projects/nexbot/nexbot`）
- **当前分支**：`dev`（基于 `main` 创建，未修改 `main`）
- **当前 HEAD**：`d2ab4d41119083cafcb7f6ca38146ed6bf4f5b88`（所有 NB-00/NB-01/NB-02 产出均保留在本地工作区，待用户确认后统一提交）
- **NexSub 只读校验**：`/home/mio/projects/nexbot/nexsub` 位于 `main`，工作区干净未改动。

---

## 3. 实际新增与修改的文件（待提交清单）

### 3.1 工程配置与基础前端（NB-02.1）
- `.nvmrc`（固化 `22.23.4`）、`package.json`（含 `engines: node >=22.19.0, npm >=10.9.0`）、`package-lock.json`（已于 Node `v22.23.4` / npm `10.9.9` 下无 `--legacy-peer-deps` 干净重建）
- `tsconfig.json`、`tsconfig.worker.json`、`tsconfig.web.json`、`tsconfig.test.json`
- `wrangler.jsonc`、`vite.config.ts`、`vitest.config.ts`、`eslint.config.js`
- `.dev.vars.example`、`.gitignore`、`index.html`
- `public/favicon.svg`、`public/favicon-16.png`（由 `assets/nexbot-logo.svg` 与 `assets/favicon-16.png` 集成）
- `src/web/main.ts`、`src/web/App.vue`、`src/web/style.css`（复用 NexSub CSS Token 体系，适配电光蓝青 `#3B82F6` / `#67E8F9`）

### 3.2 D1 迁移与共享/领域层（NB-02.2）
- `migrations/0001_core_installation_auth.sql`
- `migrations/0002_bots_services_messages.sql`
- `migrations/0003_outbox_inbound_media.sql`
- `src/shared/api.ts`
- `src/domain/auth/crypto.ts`
- `src/domain/system/schema.ts`
- `src/domain/telegram/formatting.ts`

### 3.3 Worker 公共通信核心（NB-02.3～NB-02.7）
- `src/worker/env.ts`、`src/worker/index.ts`、`src/worker/http/errors.ts`、`src/worker/http/app.ts`
- `src/worker/db/audit.ts`、`src/worker/db/installation.ts`、`src/worker/db/bots.ts`、`src/worker/db/inbound.ts`、`src/worker/db/media.ts`、`src/worker/db/logicalMessages.ts`、`src/worker/db/outbox.ts`
- `src/worker/telegram/client.ts`、`src/worker/telegram/media.ts`、`src/worker/telegram/webhook.ts`
- `src/worker/outbox/engine.ts`、`src/worker/outbox/scheduler.ts`

### 3.4 自动化测试与文档
- `tests/unit/telegram-client-and-crypto.test.ts`
- `tests/integration/migrations-and-bots.test.ts`
- `tests/integration/webhook-and-inbound.test.ts`
- `tests/integration/outbox-and-media.test.ts`
- `docs/CURRENT-PLAN.md`（同步更新 NB-02 实际进度）
- `docs/NB-02-REPORT.md`（本报告）

---

## 4. NexSub 与 NexBridge 公共能力复用情况

| 来源 | 复用/演进内容 | 落点 |
| --- | --- | --- |
| **NexSub** | `TelegramApiClient` 原生 `fetch` + 8s 超时 + 可注入 `TelegramTransport` + 四态分类（`ok/retryable/permanent/unknown`）+ `429 retry_after` + 编辑幂等 + `fileIdInvalid` + 创建型 `unknown` 防重发 | `src/worker/telegram/client.ts` |
| **NexSub** | AES-GCM 加密凭据（`v2:<iv>:<cipher>`）+ 常数时间字符串比对 + 脱敏掩码 + Hono 安全头与 Schema 门禁 | `src/domain/auth/crypto.ts`、`src/worker/db/bots.ts`、`src/worker/http/app.ts` |
| **NexSub** | D1 Outbox + `job_leases` 互斥租约 + 崩溃租约按创建型/幂等型差异恢复 + 阶梯退避 | `src/worker/db/outbox.ts`、`src/worker/outbox/engine.ts` |
| **NexSub** | Vue 3 + 原生 CSS Design Tokens 浅/深色变量体系 | `src/web/style.css`、`src/web/App.vue` |
| **NexBridge** | `getFile` / 流式文件下载、`sendMediaGroup` 多图相册、超长图文拆分发送与 `mediaMessageId` 重试防重发、多目标独立状态收敛（修复原 bundle 耗尽卡死 `retrying` 与空白名单放行缺陷） | `src/worker/telegram/client.ts`、`src/worker/telegram/media.ts`、`src/worker/outbox/engine.ts` |

---

## 5. 已实现功能及接口

- **HTTP 接口**：
  - `GET /api/v1/health`：返回数据库连接、Schema 兼容状态、维护/暂停状态与当前主用机器人 ID。
  - `POST /telegram/webhook/:botKey`：按 `botKey` 解析多机器人身份，强制常数时间校验 `X-Telegram-Bot-Api-Secret-Token`，标准化 Update 并以 `UNIQUE(bot_id, update_id)` **先落盘 `inbound_events` 再返回 HTTP 200**，随后由 `waitUntil` 触发异步处理。
- **Worker Cron 入口**：`scheduled`（`*/5 * * * *`）调用 `runScheduledMaintenanceCycle`，依次执行：① 恢复中断未消费的 `inbound_events`；② 在 `outbox_dispatch` 租约下小批量（≤10 条）派发到期 `delivery_jobs` 并回收崩溃租约；③ 分批清理过期入站/临时媒体/已完成任务（严禁删除未解决 `unknown` 与在途任务依赖媒体）。
- **暂定默认运维参数**（按 NB-02 §5.1 记为可调整初始默认值，非不可变最终决策）：私人联络限流 6 条/分、30 条/时；入站去重保留 7 天（可提前清理已完成事件敏感正文）；临时媒体 24 小时；已发送/取消任务 30 天；Cron 恢复每 5 分钟。

---

## 6. 实际数据库迁移文件

1. `migrations/0001_core_installation_auth.sql`：`_d1_guards`、`installation`、`admin_sessions`、`system_settings`、`audit_events`（Schema v1）。
2. `migrations/0002_bots_services_messages.sql`：`bots`（含单活跃主 Bot 部分唯一索引 `idx_bots_single_active`）、`bot_secrets`、`services`、`logical_messages`（Schema v2）。
3. `migrations/0003_outbox_inbound_media.sql`：`inbound_events`、`inbound_media_groups`、`delivery_jobs`、`delivery_targets`、`job_leases`、`job_runs`、`media_assets`、`media_bot_cache`（Schema v3）。

> 未混入任何 NexSub 账单/财务/成员业务表；本轮未执行任何生产数据库迁移。

---

## 7. 自动化测试命令及真实结果

- **运行环境**：WSL Ubuntu，使用本机 nvm 已有的 Node `v22.23.4` + npm `10.9.9`（不改动全局环境；依赖中 `hono@5`/`vitest@5`/`miniflare@5`/`undici@8` 要求 Node `>=22.19`）。
- **实际执行命令**：
  ```bash
  PATH="/home/mio/.nvm/versions/node/v22.23.4/bin:$PATH" npm ci --offline && PATH="/home/mio/.nvm/versions/node/v22.23.4/bin:$PATH" npm run check
  ```
- **真实执行结果（退出码 `0`）**：
  - `npm ci --offline`：**PASS**（无 `--legacy-peer-deps`，0 `EBADENGINE` 警告，0 漏洞，17s 完成）
  - `npm run lint`（`eslint .`）：**PASS**（0 errors, 0 warnings）
  - `npm run typecheck`（`tsc -p tsconfig.worker.json --noEmit && tsc -p tsconfig.test.json --noEmit && vue-tsc -p tsconfig.web.json --noEmit`）：**PASS**（0 errors）
  - `npm run test`（`vitest run`）：**4 test files passed (4), 10 tests passed (10)**，耗时 2.65s：
    - `tests/unit/telegram-client-and-crypto.test.ts`：5 passed
    - `tests/integration/migrations-and-bots.test.ts`：1 passed
    - `tests/integration/webhook-and-inbound.test.ts`：1 passed
    - `tests/integration/outbox-and-media.test.ts`：3 passed
- **未执行项声明**：按 NB-02 约束，未执行本地 `vite build` 部署构建、未执行 `wrangler deploy`、未连接真实 Cloudflare 云端环境与真实 Telegram Bot。

---

## 8. 安全及可靠性验证结果

- **明文零落盘**：D1 `bot_secrets` 实测校验不含任何明文 Bot Token 或 Webhook Secret，全部为 AES-GCM `v2:` 密文；`NEXBOT_CREDENTIALS_KEY` 缺失或不足 32 字符直接拒绝写入。
- **日志脱敏**：错误消息自动抹除 Bot Token 与 `Bearer` 密钥。
- **Webhook 强制验签**：缺头/错 Secret 返回 `401`，未注册 `botKey` 返回 `404`，停用 Bot 返回 `503`。
- **入站先持久化去重与恢复**：重复 `update_id` 仅写入 1 条记录；未消费 `pending` 事件由 Cron 成功恢复并按需清理敏感正文。
- **`unknown` 保护与多目标收敛**：创建型超时/5xx 与崩溃租约转 `unknown`（严禁自动重试与自动删除），幂等编辑租约转 `retry`；多目标重试严格跳过已 `sent` 目标，重试耗尽强制收敛为 `partial`/`dead`。
- **媒体隔离与保护**：`file_id` 按 `bot_id` 隔离缓存，遇 `fileIdInvalid` 自动回退源二进制重传；在途/未完成任务依赖的临时媒体不被清理。

---

## 9. 未完成事项及限制

1. **云端构建与实机运行尚未执行**：本地测试不可替代 Cloudflare Workers Builds 实际构建与在线运行验收。
2. **Node 版本约束**：本机默认 shell 为 Node `v20.20.2`，仓库已通过 `.nvmrc`（`22.23.4`）和 `package.json` `engines`（`>=22.19.0`）固化版本；Cloudflare Workers Builds 建议显式配置 `NODE_VERSION=22.23.4`（或 `22`）。
3. **npm 依赖兼容问题已闭环**：原 `--legacy-peer-deps` 仅因 Node 20 / npm 10.8.2 的 Arborist `#loadPeerSet` 缺陷触发；切换 Node `v22.23.4` / npm `10.9.9` 后已干净重建 `package-lock.json` 并通过标准 `npm ci --offline`，云端构建不再依赖 `--legacy-peer-deps`。
4. **遗留元数据文件与远程推送通道**：`docs/NexBot-DESIGN-DECISIONS.md:Zone.Identifier` 已加入 `.gitignore`（不会被提交）；当前 `origin` 为 HTTPS（`https://github.com/miozen/nexbot.git`），待用户授权推送时将按要求使用 SSH 443 通道（`ssh://git@ssh.github.com:443/miozen/nexbot.git`）。

---

## 10. Cloudflare Git 构建准备情况

- `wrangler.jsonc` 已就绪：配置 `name: "nexbot"`、`main: "src/worker/index.ts"`、`assets`（`run_worker_first: ["/api/*", "/telegram/*"]`）、D1 绑定 `DB -> nexbot-db`（占位 `database_id` 待替换为实际 UUID）、Cron `*/5 * * * *` 与默认变量 `EXPECTED_SCHEMA_VERSION=3`。
- **Cloudflare Workers Builds 参数（单一 `nexbot` Worker + `main` 分支）**：
  - Worker 名称：`nexbot`
  - 连接仓库：`miozen/nexbot`
  - 生产触发分支：**仅连接 `main` 分支**（`dev` 分支仅用于本地开发与自动化测试，不触发云端构建）
  - 构建环境变量：`NODE_VERSION=22.23.4`（仓库 `.nvmrc` 同步固化为 `22.23.4`）
  - 构建命令：`npm ci && npm run build`（已验证标准 `npm ci` 零警告通过，无需 `--legacy-peer-deps`）
  - 部署命令：`npx wrangler deploy`（由 Cloudflare Workers Builds 云端托管执行，不在本地运行）
- **必需环境变量（Plain Vars）**：`APP_ENV=production`、`APP_VERSION=0.1.0`、`EXPECTED_SCHEMA_VERSION=3`。
- **必需 Secrets（仅在 Cloudflare Dashboard 加密配置）**：`NEXBOT_CREDENTIALS_KEY`（≥32 位随机串）、`ADMIN_BOOTSTRAP_SECRET`（≥16 位随机串）；按需配置 `ADMIN_RECOVERY_SECRET`、`MEMOS_TOKEN`、`BACKUP_ENCRYPTION_KEY`。

---

## 11. 用户需要执行的 Cloudflare 控制台配置与数据库迁移步骤

不创建独立测试 Worker 或测试库；在授权合并 `main` 前按序在 Cloudflare Dashboard 操作：
1. **创建 D1 数据库**：新建 `nexbot-db`，记录生成的 `database_id`（后续在 `wrangler.jsonc` 或 Worker D1 Binding 中绑定 `DB -> nexbot-db`）。
2. **执行 D1 控制台迁移**（按序执行 `migrations/0001` → `0002` → `0003` SQL）：
   - `migrations/0001_core_installation_auth.sql`
   - `migrations/0002_bots_services_messages.sql`
   - `migrations/0003_outbox_inbound_media.sql`
3. **创建 Worker `nexbot` 并连接 GitHub**：连接 `miozen/nexbot` 的 **`main` 分支**，绑定 D1 `DB -> nexbot-db`，配置 `NODE_VERSION=22.23.4`、构建命令 `npm ci && npm run build`、部署命令 `npx wrangler deploy`、环境变量与 Secrets。
4. **合并 `main` 并核验云端构建**：用户确认数据库就绪并授权合并 `dev -> main` 后，核对 Workers Builds Commit SHA 与构建日志，访问 `https://<nexbot-host>/api/v1/health` 确认返回 `200 OK`、`schema: compatible (3/3)`。
5. **验收后清理**：全部开发验收完成后，经用户确认清理测试数据并重新初始化 `nexbot-db`。

---

## 12. NB-03 前置条件

1. `dev` 分支提交并通过 SSH 443 推送至 `miozen/nexbot`。
2. 用户在 Cloudflare 完成 `nexbot-db` 创建、0001–0003 迁移及 `nexbot` Worker 配置，并授权合并 `dev -> main` 完成首次云端构建与 `/api/v1/health` 验收。
3. （NB-03 实机核验项）准备 1 个已开启 `@BotFather` Threaded Mode 的测试机器人，用于 NB-03 私聊话题实机验证（SUP-05）。

---

## 13. 云端构建验收结果与最终裁决

### 云端实机验收记录（2026-12-24）
- **部署提交**：`main` 分支 `f887552bb88936971eec7aa9ba922917b4514b24`（Cloudflare Workers Builds 自动构建 `nodejs@22.23.4` + `npm ci` + `vite build` + `wrangler deploy` 全程成功）。
- **数据库迁移**：`nexbot-db`（`5a0bd971-1841-4df5-a59a-5a59ee0ba8f8`）已按序完成 `0001`～`0003` 迁移，校验 `schema_version = 3, runtime_epoch = 1, maintenance_mode = 0`。
- **在线运行验证**：访问 `https://nexbot.miozen.workers.dev/` 与 `/api/v1/health`，确认返回 `status: ok`、`production · 0.1.0`、`connected / compatible (3 / 3)`、当前主用机器人 `未配置`，NexBot A 方案图标及基础壳渲染正常；Secrets `NEXBOT_CREDENTIALS_KEY` 与 `ADMIN_BOOTSTRAP_SECRET` 已就绪。
- **排障备忘**：在控制台添加 Secrets 时曾短暂触发旧版本脚本回退（返回 `Hello world`），通过重跑 Git 构建（配合 `wrangler.jsonc` 中 `keep_vars: true`）后已彻底恢复且保留 Secrets。

### 最终裁决：**`PASSED`（NB-02 正式关闭）**

NB-02 全部开发、本地自动化测试、D1 远程迁移、Cloudflare Git 云端构建与在线运行验收已闭环。下一阶段为 **NB-03（待用户授权启动）**。
