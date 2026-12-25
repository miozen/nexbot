# NexBot 跨机器开发接力文档（HANDOFF）

- 更新时间：2026-12-26
- 当前状态：**NB-00～NB-06、UX-01～UX-04 及代码审查可靠性/安全修复已完成并通过全量本地校验**（14 test files / 30 tests 全绿，`schema_version = 8`）
- 目标仓库：`miozen/nexbot`

---

## 1. 仓库、分支与推送通道

- **GitHub 仓库**：`miozen/nexbot`
- **SSH 443 通道（默认/推荐推送地址）**：
  ```bash
  git clone ssh://git@ssh.github.com:443/miozen/nexbot.git
  cd nexbot
  git checkout dev
  ```
  - 若已有本地仓库使用默认 22 端口受阻，可直接通过 443 通道推送，或更新 `origin`：
    ```bash
    git push ssh://git@ssh.github.com:443/miozen/nexbot.git dev
    git push ssh://git@ssh.github.com:443/miozen/nexbot.git main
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
| **NB-02** | `DONE` | 工程骨架、D1 迁移 0001–0003、Telegram 客户端、多机器人加密凭据、Webhook 入站持久化去重、D1 Outbox 多目标引擎、媒体处理（见 `docs/NB-02-REPORT.md`） |
| **NB-03～NB-06 / UX-01～UX-04** | `DONE` | 8 级入站路由、`/api/gw/v1/*` 服务接入协议、私人联络双向中继、9 菜单管理后台与全局手动主备切换、内置 NexBridge 内容同步模块、应用用途目录与 D1 迁移 `0004`–`0008`（见 `docs/NB-03-REPORT.md`～`docs/NB-UX-04-REPORT.md`） |
| **源码审查专项修复（2026-12-26）** | `DONE` | 修复 NexBridge Outbox 误用专用 Executor、带按钮消息幂等重放 409 与孤儿 Token、NexBridge 结果刷新 `queueMicrotask` 竞态、路由前缀通配符（`nexsub.car.*`）不一致、多图 `photoMediaKeys` 与空 `targets` 防护、Memos 请求超时、未绑 R2 时 D1 内联媒体 700 KB 上限与保留期生效、登录/恢复限流与 `NaN` 过期绕过、封堵 `/bots/:botId/status` 直接设 `active`、`admin_sessions` 定期清理、手动结案同步子目标、概览按配置时区统计；新增 `tests/integration/audit-fixes.test.ts`，全量 `npm run check` 14 files / 30 tests 全绿 |

### 当前 Cloudflare 云端已就绪资源（单一云端实例策略）
- **Worker**：`nexbot`（`https://nexbot.miozen.workers.dev`），仅连接 `main` 分支，Cron `*/5 * * * *`。
- **D1 数据库**：`nexbot-db`，`database_id = 5a0bd971-1841-4df5-a59a-5a59ee0ba8f8`（已写入 `wrangler.jsonc`），当前期望 `EXPECTED_SCHEMA_VERSION = "8"`（迁移文件 `0001`–`0008`）。
- **无需绑定 KV**：NexBot 及内置 NexBridge 所有状态均统一落 D1，不再使用 KV。
- **R2（按需）**：未绑定 `MEDIA_BUCKET` 时，D1 内联媒体托管（`PUT /api/gw/v1/media/:mediaKey`）单文件上限 700 KB（Telegram `file_id` 中转与 NexBridge 相册同步不落 D1，不受此限）；如需托管 >700 KB 文件，按需绑定 R2 `MEDIA_BUCKET` 即可自动切换。
- **已配置运行时 Secrets**：`NEXBOT_CREDENTIALS_KEY`、`ADMIN_BOOTSTRAP_SECRET`（`wrangler.jsonc` 已设 `"keep_vars": true`）。
- **构建配置**：`NODE_VERSION=22.23.4`、构建命令 `npm run build`（或 `npm ci && npm run build`）、部署命令 `npx wrangler deploy`。
- **操作注意**：在 Cloudflare Dashboard 控制台手动修改 Secrets 后，若发现线上脚本意外退回旧版本，只需在 Deployments 中对最新 Git 构建点击「重新运行构建（Retry build）」即可恢复并保留 Secrets。
- **不建独立测试库/测试 Worker**：全部开发验收完成后，再经用户确认清理 `nexbot-db` 测试数据并重新初始化。

---

## 4. 新会话 / 新机器必读文档顺序

接力启动新会话时，建议按以下顺序定向阅读（避免全仓盲扫）：
1. `AGENTS.md`（AI 开发红线与门禁）
2. `docs/NexBot-DESIGN-DECISIONS.md`（v0.4，NB-D01～NB-D20 权威决策）
3. `docs/CURRENT-PLAN.md`（阶段进度与后续目标）
4. `docs/DEPLOYMENT.md`（云端构建、D1 迁移与验收红线）
5. 按需定向阅读：`docs/API-CONTRACT.md`、`docs/DATABASE-SCHEMA.md`、`docs/MESSAGE-ROUTING.md`、`docs/TELEGRAM-DESIGN.md`、`docs/TEST-PLAN.md`。
