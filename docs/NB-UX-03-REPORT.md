# NB-UX-03 阶段交付与验证报告（上手引导清单、消息去向场景化向导与机器人极简登记）

- **所属阶段**：Stage 3 (`UX-03`) —— 概览 4 步上手引导清单、消息去向场景化向导卡片与自然语言预览、机器人极简登记表单
- **分支与工作区**：`dev`（`/home/zen/projects/nexbot/nexbot`），基于 `UX-02`（`59e255c`），本阶段改动尚未提交推送，未合并 `main`
- **范围约束**：无新增 D1 迁移（仍为 Schema v6），保留现有 9 菜单结构，未触碰 `nexsub`，未执行本地部署构建或 `wrangler deploy`。

---

## 一、交付项清单

### 1. 概览页「上手配置清单」（`src/worker/admin/routes.ts` & `src/web/views/OverviewView.vue`）
- `GET /api/v1/overview` 新增 `setup` 汇总字段：`hasActiveBot`、`webhookVerified`、`adminBound`、`businessChatCount`（自动排除访客私信话题）、`enabledRouteCount`。
- 概览页在配置未全部就绪时自动展示 4 步上手清单卡片：
  1. 登记主用机器人并注册 Webhook → 跳转「机器人」
  2. 绑定管理员 Telegram 身份（`/bind`）→ 跳转「系统设置」
  3. 准备收发位置 → 跳转「收发位置」
  4. 配置第一条消息去向 → 跳转「消息去向」
- 4 步全部完成后清单自动隐藏，概览页恢复清爽的日常监控视图。

### 2. 「消息去向」场景化向导与自然语言可读化（`src/web/views/RoutesView.vue`）
- **顶部「常用场景一键配置」6 张卡片**：
  - NexBridge 笔记收集箱
  - NexBridge 公开同步频道
  - NexBridge 私有存档频道
  - NexSub 管理员通知
  - 群组通知（含按钮回传）
  - 群组命令交互
- **场景优先的新建/编辑弹窗**：
  - 日常配置只需 3 步：① 选择使用场景 → ② 确认归属应用 → ③ 从中文下拉选择收发位置（仅命令场景展示触发命令输入框）。
  - 弹窗内置**实时自然语言规则预览**（例如：“「NexSub 合租管理」发送的通知（含按钮点击回传）将投递到「合租核心群」。”）。
  - 将 `routeKey`、手填 `Chat ID / Topic ID`、方向/权限微调、优先级与白名单收进可折叠的「高级参数（一般无需修改）」`<details>` 区域。
- **列表白话摘要**：每条消息去向直接在主列展示一句白话说明其实际行为，无需对照技术字段猜含义。

### 3. 「机器人」极简登记表单（`src/web/views/BotsView.vue`）
- 打开「登记机器人」弹窗时，按已有机器人数量自动填入推荐的节点角色与 `botKey`（首个自动为 `main` + 主用，第二个自动为 `backup` + 备用）。
- 将「节点角色」与「Webhook 路径标识（Bot Key）」收入可折叠高级参数区；日常登记只需填写 **机器人名称** 与 **Bot Token** 即可完成。

### 4. 配套样式（`src/web/style.css`）
- 新增 `.scenario-grid`、`.scenario-card`、`.advanced-details`、`.rule-preview`，复用原有深浅色 CSS 变量，保持与 NexSub 视觉基线一致。

---

## 二、实际变更文件清单

- 新增文件：`docs/NB-UX-03-REPORT.md`
- 修改文件：
  - `src/worker/admin/routes.ts`
  - `src/web/style.css`
  - `src/web/views/OverviewView.vue`
  - `src/web/views/RoutesView.vue`
  - `src/web/views/BotsView.vue`
  - `tests/integration/ux02-topics-and-admin-edits.test.ts`（补充 `GET /api/v1/overview` `setup` 字段断言）

---

## 三、验证命令与结果

- 命令：`PATH=/home/zen/.nvm/versions/node/v22.24.0/bin:/usr/local/bin:/usr/bin:/bin npm run check`
- 结果：**退出码 0（全部通过）**
  - `eslint .`：0 errors, 0 warnings
  - `tsc -p tsconfig.worker.json --noEmit && tsc -p tsconfig.test.json --noEmit && vue-tsc -p tsconfig.web.json --noEmit`：0 errors
  - `vitest run`：**12 / 12 测试文件通过，24 / 24 测试用例通过**

---

## 四、未执行与待云端验证项（显式声明）

1. **未执行 Git 提交、推送与 Cloudflare Worker 云端构建**：等待阶段门禁批准。
2. **未执行真实浏览器交互体验实测**：本地已完成 `vue-tsc` 严格类型检查与后端接口测试，真实桌面/移动端视觉排版与深浅色主题观感需在云端部署后实测确认。
