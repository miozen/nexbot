# NB-04：Vue 3 九菜单管理后台与全局手动机器人切换开发报告（NB-04-REPORT）

- 报告日期：2026-12-24
- 执行阶段：NB-04（管理后台 UI、单管理员认证/CSRF 与全局手动机器人切换）
- 当前状态：**`LOCAL_VERIFIED`（本地 lint / typecheck / vue-tsc / 8 测试文件 14 用例全绿；无需新增 D1 迁移，待用户授权提交推送 `dev` 并合并 `main` 触发 Cloudflare 云端构建与实机验收）**

---

## 1. 本轮实际执行范围

严格按 NB-04 授权范围与 [UI-SPEC.md](file:///home/zen/projects/nexbot/nexbot/docs/UI-SPEC.md) 实施：
- **单管理员认证与安全边界**（`src/worker/admin/auth.ts`）：PBKDF2-SHA256 密码哈希（≥12 位）、首次部署 `ADMIN_BOOTSTRAP_SECRET` 初始化、日常登录（HttpOnly Cookie）、部署侧 `ADMIN_RECOVERY_SECRET` 一次性密码恢复与全会话注销、所有写接口强制常数时间 `X-CSRF-Token` 校验、Webhook 严禁接受 Web Cookie、维护模式门禁（系统设置支持关闭维护模式）。
- **全局手动机器人切换闭环**（`src/worker/admin/botSwitch.ts`）：5 项预检（目标 Bot 连通性与 Webhook 阻断核验、私聊话题模式检查、管理员私聊可达性核验、群组/频道权限核验、旧 Bot 未完成任务提醒）、单事务原子切换、旧 Bot 待发/重试任务人工迁移（严格跳过 `unknown` 任务）、一键回滚与 `bot_switch_logs` 审计。
- **9 个一级菜单完整后台 API 与 Vue 3 界面**（无独立「访问权限」菜单，落实 NB-D08、NB-D11、NB-D16、NB-D18）：
  1. 概览（`OverviewView.vue`）
  2. 机器人（`BotsView.vue`）
  3. 会话与话题（`ChatsView.vue`）
  4. 服务接入（`ServicesView.vue`）
  5. 消息路由（`RoutesView.vue`）
  6. 私人联络（`ContactsView.vue`）
  7. 消息模板（`TemplatesView.vue`）
  8. 任务记录（`JobsView.vue`）
  9. 系统设置（`SettingsView.vue`）
- **数据库 Schema**：全部所需表已在 NB-03 `0004` 迁移就绪，**本阶段无新增 D1 迁移（仍为 Schema v4）**。
- 未超范围改动 NexSub 仓库、未开发 NB-05 NexBridge 同步模块、未执行本地部署构建或 `wrangler deploy`、未提交推送或合并 `main`。

---

## 2. 实际新增与修改文件清单

### 2.1 后端管理 API 与认证/切换引擎
- `src/worker/admin/auth.ts`（新增）
- `src/worker/admin/botSwitch.ts`（新增）
- `src/worker/admin/routes.ts`（新增）
- `src/worker/http/app.ts`（挂载 `registerAdminRoutes`）

### 2.2 前端管理后台（Vue 3.5 + TypeScript + 原生 CSS Design Tokens）
- `src/web/api/client.ts`（新增：统一 JSON 包络解析、自动注入 `X-CSRF-Token`、401 全局退出回调）
- `src/web/components/FloatingNotice.vue`（新增：顶部居中悬浮提示、4s/7s/10s 分级计时、悬停暂停）
- `src/web/components/NavIcon.vue`（新增：24×24 `stroke-width="1.9"` 线性 SVG 图标集）
- `src/web/views/AuthGateView.vue`（新增：Schema 检测 / 首次初始化 / 登录 / 部署侧恢复）
- `src/web/views/OverviewView.vue`、`BotsView.vue`、`ChatsView.vue`、`ServicesView.vue`、`RoutesView.vue`、`ContactsView.vue`、`TemplatesView.vue`、`JobsView.vue`、`SettingsView.vue`（新增）
- `src/web/App.vue`、`src/web/style.css`（升级为完整 `.app-shell` 响应式布局壳、浅/深色主题与电光蓝青品牌色）

### 2.3 自动化测试与文档
- `tests/integration/admin-auth-and-bot-switch.test.ts`（新增）
- `docs/NB-04-REPORT.md`（本报告）、`docs/CURRENT-PLAN.md`

---

## 3. 自动化测试命令及真实结果

- **执行命令**：
  ```bash
  PATH=/home/zen/.nvm/versions/node/v22.24.0/bin:/usr/local/bin:/usr/bin:/bin npm run check
  ```
- **执行结果（退出码 `0`）**：
  - `npm run lint`（`eslint .`）：**PASS**（0 errors, 0 warnings）
  - `npm run typecheck`（`tsconfig.worker.json` + `tsconfig.test.json` + `vue-tsc -p tsconfig.web.json`）：**PASS**（0 errors）
  - `npm run test`（`vitest run`）：**8 test files passed (8), 14 tests passed (14)**，耗时 4.88s：
    - 既有 NB-02 / NB-03 全部 7 文件 13 用例继续全绿
    - `tests/integration/admin-auth-and-bot-switch.test.ts`：1 passed（覆盖初始化/登录/恢复/CSRF 403/Webhook 拒收 Cookie/5 项切换预检阻断与放行/人工迁移跳过 `unknown`/`unknown` 核销/一键回滚/配置导出零密钥泄露）

---

## 4. 未执行项与云端验收准备

- 本轮未执行本地 `vite build` 部署构建、未执行 `wrangler deploy`、未提交推送。
- **无需新增 D1 迁移**：`nexbot-db` 保持 Schema v4，授权提交推送 `dev` 并合并 `main` 后，Cloudflare Workers Builds 将直接构建完整九菜单管理后台并部署上线。
- 上线后可直接在管理后台完成：首次设置管理员密码（使用已配置的 `ADMIN_BOOTSTRAP_SECRET`）、登记测试机器人并顺带完成 **SUP-05 私聊话题实机验证**。
