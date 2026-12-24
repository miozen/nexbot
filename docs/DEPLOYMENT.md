# NexBot 部署与运维方案（DEPLOYMENT）

- 版本：v1.0（NB-01 详细设计）
- 日期：2026-12-24
- 落实决策：NB-D09、NB-D10、NB-D19

---

## 1. 部署模式与分支治理（NB-D09）

- **唯一标准发布链路**：通过 Git 推送至 GitHub 仓库 `miozen/nexbot`，由 **Cloudflare Workers Builds（Git 集成）** 在云端自动执行安装、构建与部署。
- **严格禁止**：不在 WSL 本地执行生产部署构建、不以本地构建产物作为验收依据、不采用本地 `wrangler deploy` 作为常规发布手段，原则上不依赖本地 Cloudflare API 凭据。
- **分支与环境映射（单一云端实例策略）**：
  - `dev` 分支：仅用于本地开发与自动化测试（`lint` / `typecheck` / `vitest`），**不触发** Cloudflare 构建。
  - `main` 分支：Cloudflare Worker `nexbot` 始终仅连接 `main` 分支；每阶段成果经确认后，由 `dev` 合并至 `main` 触发云端自动构建与实机验收。
  - 不创建独立测试 Worker 或测试数据库；全部开发与验收完成后，经用户确认清理测试数据并重新初始化。

---

## 2. Cloudflare 资源命名与分类

| 资源类型 | 建议名称 | 必需 / 按需 | 用途与说明 |
| --- | --- | --- | --- |
| **Worker（含 Static Assets）** | `nexbot` | **必需** | 单 Worker 承载网关 API、Webhook、Cron、内置 NexBridge 与 Vue 后台（始终连接 `main` 分支） |
| **D1 数据库** | `nexbot-db` | **必需** | 唯一 D1 数据库，承载配置、路由、加密凭据、Outbox 与内置 NexBridge 状态 |
| **Cron Trigger** | `*/5 * * * *`（或 `*/2 * * * *`，按实际负载调整） | **必需** | 定时回收崩溃租约、兜底恢复未消费 `inbound_events`、派发到期重试任务及每日清理 |
| **R2 存储桶** | `nexbot-media` | **按需** | 仅当需要跨 Bot 暂存 >1 MB 源媒体或中转较大附件时启用；小尺寸二维码/图片第一版可按需先走 D1 inline 或业务回源，启用 R2 后配置对象生命周期自动清理 |
| **Cloudflare Queues** | `nexbot-jobs`（预留） | **可选扩展** | 第一版不强制依赖（NB-D19）；未来并发显著增长时可平滑接入 |
| **Service Bindings** | `NEXSUB_SERVICE`（按需） | **按需（NB-06）** | 同账号 Worker 间高速内网互通，需在 `wrangler.jsonc` 声明 |

---

## 3. 环境变量与 Secrets 规范

| 名称 | 类型 | 必需 | 用途与安全要求 |
| --- | --- | --- | --- |
| `APP_ENV` | Plain Var | 是 | `development` / `staging` / `production` |
| `APP_VERSION` | Plain Var | 是 | 版本号，用于健康检查与部署核对 |
| `EXPECTED_SCHEMA_VERSION` | Plain Var | 是 | 期望 D1 Schema 版本号，不匹配时自动拒绝业务写入 |
| `ADMIN_BOOTSTRAP_SECRET` | **Secret** | 首次初始化 | ≥16 位随机串，用于首次设置单管理员密码，初始化后可移除 |
| `ADMIN_RECOVERY_SECRET` | **Secret** | 按需 | 一次性密码恢复凭据，使用后即失效 |
| `NEXBOT_CREDENTIALS_KEY` | **Secret** | **是** | **≥32 字符独立随机主密钥**，用于 AES-GCM 加密存储多机器人 Token、Webhook Secret 与服务回调签名密钥 |
| `MEMOS_BASE_URL` | Plain Var / Secret | 启用 NexBridge 时 | 独立 Memos 服务基础 URL |
| `MEMOS_TOKEN` | **Secret** | 启用 NexBridge 时 | Memos API 访问令牌，仅 `modules/nexbridge` 读取 |
| `BACKUP_ENCRYPTION_KEY` | **Secret** | 按需 | 配置加密备份导出密钥 |
| `TELEGRAM_API_BASE_URL` | Plain Var | 否 | 默认 `https://api.telegram.org`，仅测试或自建反代时覆盖 |

> **隔离红线**：严禁将任何真实 Secret、Bot Token、生产凭据写入 Git 仓库、`wrangler.jsonc` 或日志；预发环境必须使用独立测试 Bot Token，绝不与生产共用。

---

## 4. Cloudflare 官方免费额度核查与负载评估

以下数据核查自 **Cloudflare 官方文档（`developers.cloudflare.com`，2026-12 核验）**：

| 服务 | 官方 Free 套餐核心限额 | NexBot 个人自用预计消耗与架构适配 |
| --- | --- | --- |
| **Workers Free** | 100,000 请求/天；**10 ms CPU 时间/次调用**；**50 子请求/次调用**；128 MB 内存 | 个人自用日请求量预计 <2,000 次，远低于上限。关键约束为 **10 ms CPU 与 50 子请求**：因此 Cron 单轮 Outbox 限批 ≤10 条，多图相册与媒体上传采用流式传输（避免大数组 Base64 高 CPU 峰值） |
| **Workers Builds（Git 集成）** | 3,000 构建分钟/月；1 并发构建；20 分钟单次超时；2 vCPU / 8 GB RAM；90 天构建日志 | 单次 Vite + Worker 构建约 1–2 分钟，完全充裕 |
| **Cron Triggers** | Free 套餐最多 **3 个 Cron / Worker**（账号总计 5 个），最小粒度 1 分钟 | NexBot 仅需 **1 个** 统一 Cron Trigger 驱动恢复、重试与清理，留足余量给 NexSub |
| **D1 Free** | 500 万行读/天；10 万行写/天；总存储 5 GB（单库上限 500 MB）；7 天 Time Travel | 配合短期日志（7/30 天）与临时媒体自动清理，个人自用库体积常年 <50 MB，远低于限额 |
| **R2（按需）** | 每月免费额度含 10 GB 存储、零出站流量费（Class A/B 操作含月度免费额度） | 仅作短期临时媒体中转，单月占用预计 <100 MB |
| **Queues（可选扩展）** | 官方文档确认 Free 套餐已支持（10,000 操作/天，24 小时固定保留） | 按 NB-D19 第一版暂不引入，保留后续平滑扩展能力 |

---

## 5. D1 迁移、云端验收与回滚流程

### 5.1 受控 D1 数据库迁移

- 遵循 NexSub 已验证的受控迁移模式：**Worker 请求路径绝不自动建表**。
- `wrangler.jsonc` 声明 `migrations_dir: "migrations"`；Schema 变更通过 Workers Builds 部署命令（或在 Cloudflare 控制台/受控 CI 步骤执行远程 D1 迁移）与 `EXPECTED_SCHEMA_VERSION` 门禁配合，未迁移完成时系统自动降级为只读健康提示页。

### 5.2 云端构建与实际运行验收流程

每次向 `dev` 或 `main` 推送后，必须按序核验：
1. **提交一致性**：核对 Cloudflare Workers Builds 部署记录的 Git Commit SHA 与目标分支 HEAD 一致。
2. **构建日志**：确认云端 `npm run build` / TypeScript / 资源打包日志无错误成功完成。
3. **在线健康检查**：访问 `GET /api/v1/health`，确认返回 `200 OK`、`database: connected`、`schema: compatible` 与预期 `appVersion`。
4. **实机功能与异常验证**：验证登录与 CSRF、Webhook 验签（正确/错误 Secret）、消息收发、Cron 心跳写入 `job_runs` 及失败任务状态记录。

### 5.3 部署失败、回滚与灾备

- **代码回滚**：在 Cloudflare Dashboard Workers Deployments 一键回滚至上一个已验收版本，或通过 Git `revert` 触发重新构建。
- **数据灾备**：重大迁移前先开启后台「只读维护模式」，导出加密配置备份；异常时可结合 D1 7 天 Time Travel 恢复至迁移前时间点。
