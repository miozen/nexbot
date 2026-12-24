# NexBot 跨机器开发接力文档（HANDOFF）

- 更新时间：2026-12-24
- 当前状态：**NB-00 / NB-01 / NB-02 已全部验收关闭**；**NB-03 待用户授权后启动**
- 目标仓库：`miozen/nexbot`

---

## 1. 仓库、分支与推送通道

- **GitHub 仓库**：`miozen/nexbot`
- **推荐 SSH 443 远端地址**（如新机器网络需走 443 端口）：
  ```bash
  git clone ssh://git@ssh.github.com:443/miozen/nexbot.git
  cd nexbot
  git checkout dev
  ```
- **分支策略（已确认）**：
  - `dev`：日常开发与自动化测试分支，**不触发** Cloudflare 构建。
  - `main`：Cloudflare Worker `nexbot` **唯一连接分支**；仅在阶段成果验收并经用户明确授权后，由 `dev` 合并至 `main` 触发云端自动构建。
- **参考目录（只读）**：若新机器需要查阅 NexSub 源码或 UI 基线，需另行拉取 `nexsub` 仓库并严格保持只读，不得修改其文件或分支；NexBridge 参考附件已随本仓保存在 `references/nexbridge-worker.bundle.js`。

---

## 2. 本地开发环境要求

- **操作系统**：WSL Ubuntu / Linux 文件系统。
- **Node.js / npm 版本（重要）**：
  - 必须使用 **Node `>= 22.19.0`**（仓库 `.nvmrc` 固化为 `22.23.4`）及 **npm `>= 10.9.0`**（`hono@5` / `vitest@5` / `miniflare@5` / `undici@8` 强依赖 Node 22+；Node 20 会触发 npm 10.8 `#loadPeerSet` 报错及 `undici` 启动失败）。
- **新机器初始化与自检命令**：
  ```bash
  nvm use            # 自动读取 .nvmrc (22.23.4)
  npm ci             # 无需 --legacy-peer-deps，已验证 0 警告 0 漏洞
  npm run check      # 等价于 npm run lint && npm run typecheck && npm run test
  ```
- **禁止本地部署构建**：不在本地执行生产部署构建或 `wrangler deploy`，所有构建部署均由 Cloudflare Workers Builds 在 `main` 分支云端托管完成。

---

## 3. 已完成阶段与当前云端状态

| 阶段 | 状态 | 关键交付与验证结果 |
| --- | --- | --- |
| **NB-00** | `DONE` | 双基线专项梳理完成，见 `docs/NB-00-REVIEW.md` |
| **NB-01** | `DONE` | 10 份正式技术设计文档 + `docs/NB-01-REVIEW.md`（落实 NB-D01～NB-D20） |
| **NB-02** | `DONE` | 工程骨架、D1 迁移 0001–0003、Telegram 客户端、多机器人加密凭据、Webhook 入站持久化去重、D1 Outbox 多目标引擎、媒体处理、10 项单元/D1 集成测试全部通过，并已完成云端构建与在线验收（见 `docs/NB-02-REPORT.md`） |

### 当前 Cloudflare 云端已就绪资源（单一云端实例策略）
- **Worker**：`nexbot`（`https://nexbot.miozen.workers.dev`），仅连接 `main` 分支，Cron `*/5 * * * *`。
- **D1 数据库**：`nexbot-db`，`database_id = 5a0bd971-1841-4df5-a59a-5a59ee0ba8f8`（已写入 `wrangler.jsonc`），已按序完成 `0001`～`0003` 迁移（`schema_version = 3`）。
- **已配置运行时 Secrets**：`NEXBOT_CREDENTIALS_KEY`、`ADMIN_BOOTSTRAP_SECRET`（`wrangler.jsonc` 已设 `"keep_vars": true`）。
- **构建配置**：`NODE_VERSION=22.23.4`、构建命令 `npm run build`（或 `npm ci && npm run build`）、部署命令 `npx wrangler deploy`。
- **操作注意**：在 Cloudflare Dashboard 控制台手动修改 Secrets 后，若发现线上脚本意外退回旧版本，只需在 Deployments 中对最新 Git 构建点击「重新运行构建（Retry build）」即可恢复并保留 Secrets。
- **不建独立测试库/测试 Worker**：全部开发验收完成后，再经用户确认清理 `nexbot-db` 测试数据并重新初始化。

---

## 4. 新会话 / 新机器必读文档顺序

接力启动新会话时，建议按以下顺序定向阅读（避免全仓盲扫）：
1. `AGENTS.md`（AI 开发红线与门禁）
2. `docs/NexBot-DESIGN-DECISIONS.md`（v0.4，NB-D01～NB-D20 权威决策）
3. `docs/CURRENT-PLAN.md`（NB-02～NB-09 进度与下阶段目标）
4. `docs/NB-02-REPORT.md`（NB-02 实际文件与验收基线）
5. 进入 NB-03 前定向阅读：`docs/API-CONTRACT.md`、`docs/DATABASE-SCHEMA.md`、`docs/MESSAGE-ROUTING.md`、`docs/TELEGRAM-DESIGN.md`、`docs/TEST-PLAN.md`。

---

## 5. 下一阶段入口：NB-03（待用户授权启动）

**NB-03 目标**：双向消息路由、私聊话题管理、`/api/gw/v1/*` 服务接入协议与私人联络双向中继。

**NB-03 启动前准备清单**：
1. 在新机器 `dev` 分支执行 `npm ci && npm run check`，确认基线全绿（4 test files / 10 tests）。
2. 待用户明确授权后启动 NB-03 开发，按 `docs/DATABASE-SCHEMA.md` 增量补充 NB-03 所需表（`chat_targets`、`routes`、`callback_tokens`、`private_contacts`、`rate_limit_buckets`、`admin_bind_codes`、`bot_switch_logs`、`message_templates`，并递增 `EXPECTED_SCHEMA_VERSION`）。
3. 如需在 NB-03 执行私聊话题实机核验（SUP-05），提前向用户确认并获取 1 个已开启 `@BotFather` Threaded Mode 的**测试机器人**，严禁使用生产凭据。
