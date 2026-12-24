# NexBot 管理后台 UI 设计规范（UI-SPEC）

- 版本：v1.0（NB-01 详细设计）
- 日期：2026-12-24
- 权威基线：NexSub 实际 UI（`nexsub/src/web/`）+ NB-D07、NB-D08、NB-D11、NB-D16（覆盖 SUP-07）

---

## 1. 设计基线与复用原则

- **零重造原则**：直接沿用 NexSub 已验证的 **Vue 3.5 + TypeScript + 原生 CSS Design Tokens（零第三方 UI 库）** 架构，保持相同的排版密度、圆角、阴影、表单/表格/弹窗交互习惯与深浅色切换机制。
- **品牌适配**：仅替换品牌标识（`assets/nexbot-logo.svg`，A 方案双向消息图标）、产品名称（`NexBot · 统一消息网关`）与品牌强调色（电光蓝青 `#3B82F6` / `#67E8F9`，家族底色 `#0F172A`）。
- **禁止照搬业务页面**：移除 NexSub 合租/订阅/账单/资金/财务页面及 `BillReminderTicker` 跑马灯。

---

## 2. 主题变量与深浅色规范

继承 `nexsub/src/web/style.css:1-79` 变量体系，适配 NexBot 电光蓝青品牌色：

| CSS Token | 浅色模式 (`light`) | 深色模式 (`dark` / `prefers-color-scheme: dark`) | 用途 |
| --- | --- | --- | --- |
| `--bg` | `#f3f5f8` | `#0f172a`（家族底色） | 页面底色 |
| `--surface` | `#ffffff` | `#1e293b` | 卡片、侧栏、弹窗背景 |
| `--surface-subtle` | `#f8fafc` | `#162033` | 嵌套分组、消息预览底色 |
| `--border` | `#e2e8f0` | `#334155` | 边框与分隔线 |
| `--text` / `--muted` | `#0f172a` / `#64748b` | `#f8fafc` / `#94a3b8` | 主文字 / 次要说明 |
| `--accent`（品牌主色） | `#3b82f6` | `#3b82f6`（或高亮态 `#60a5fa`） | 主按钮、选中导航、焦点边框 |
| `--accent-secondary`（辅助色） | `#0ea5e9` / `#67e8f9` | `#67e8f9` | 光轨/双向状态高亮、次级徽标 |
| `--accent-text` | `#ffffff` | `#ffffff`（确保与 `#3b82f6` 对比度 ≥4.5:1） | 主色按钮/高亮导航文字 |
| `--ok-bg` / `--ok-text` | `#dcfce7` / `#166534` | `#14532d` / `#bbf7d0` | 成功 / 在线 / 已送达 |
| `--warn-bg` / `--warn-text` | `#fef3c7` / `#92400e` | `#78350f` / `#fde68a` | 告警 / 重试中 / `unknown` 待确认 |
| `--err-bg` / `--err-text` | `#fee2e2` / `#991b1b` | `#7f1d1d` / `#fecaca` | 失败 / 死信 / 已拉黑 |

> 同步清理 NexSub `style.css:98-110` 中 `.page` 重复定义，并统一 `DateInput.vue` 中 `--primary` / `--text-muted` 映射至 `--accent` / `--muted`。

---

## 3. 全局布局、登录界面与响应式规范

1. **未登录 / 环境未就绪态**（复用 `App.vue:269-310` & `AuthGateView.vue`）：
   - 居中卡片（`.auth-wrap` max-width 480px），展示 `NexBot` 标识。
   - 支持三种状态：数据库/Schema 未就绪检测页、首次部署初始化（`ADMIN_BOOTSTRAP_SECRET` + ≥12 位强密码）、日常登录（支持记住设备，默认 30 分钟无操作自动登出）与部署侧一次性恢复（`ADMIN_RECOVERY_SECRET`）。
2. **主应用壳（`.app-shell`）**：
   - **桌面端（≥900px）**：左侧固定侧栏（`sticky`，`.sidebar` 宽 ≥180px）+ 右侧主内容区（`.main-shell`，`.page-wide` max-width 1320px）。侧栏顶部展示 NexBot 图标、名称及维护模式徽标，中部为分组导航，底部为当前生效主机器人状态指示 + 退出登录按钮。
   - **移动端（≤899px）**：顶部吸附 `.mobile-topbar`（汉堡菜单按钮 + 品牌 + 当前页名），点击打开滑出抽屉 `.sidebar.open` + `.drawer-backdrop`，支持 `Esc` 键关闭。
   - **列表与头部收敛（≤640px）**：复用 `.card-header` 与 `.list-item:has(> .actions-row)` 自动纵向堆叠规范，避免操作按钮挤压溢出。

---

## 4. 公共组件与视觉原语复用清单

| 组件 / 原语 | 来源 | 复用方式 |
| --- | --- | --- |
| `FloatingNotice.vue` | `nexsub/src/web/components/FloatingNotice.vue` | **直接复用**：顶部居中悬浮 Toast，自动分级时长（4s/7s/10s）+ 悬停暂停计时 + 手动关闭 |
| `AuthGateView.vue` | `nexsub/src/web/views/AuthGateView.vue` | **轻改复用**：替换品牌名与副标题，保留全部认证与恢复流程 |
| `NavIcon.vue` | `nexsub/src/web/components/NavIcon.vue` | **扩展复用**：沿用 24×24、`stroke-width="1.9"` 线性 SVG 规范，为 9 个菜单绘制图标 |
| `DateInput.vue` | `nexsub/src/web/components/DateInput.vue` | **按需复用**：用于「任务记录」按日期范围筛选 |
| `api/client.ts` | `nexsub/src/web/api/client.ts` | **直接复用**：统一 JSON 包络解析、`X-CSRF-Token` 注入、401 全局退出回调 |
| 视觉原语 CSS | `nexsub/src/web/style.css` | **直接复用**：`.card`、`.kpi-grid/.kpi-card`、`.data-table`、`.form-section/.form-grid`、`.button`（主/ghost/warn/danger/small）、`.badge`、`.modal-backdrop/.modal-dialog`、`.tabs/.tab`、`.skeleton-line`、`.tg-preview-bubble/.tg-preview-btn` |

---

## 5. 九个一级菜单与页面职责（NB-D08、NB-D16）

侧栏按 3 组组织 9 个固定一级菜单（**不设独立「访问权限」菜单**）：

| 分组 | 一级菜单 | 核心页面职责、必要操作与状态展示 |
| --- | --- | --- |
| **总览** | **1. 概览** | 4 个 KPI 卡片（当前主机器人在线状态、今日入站/出站任务数、`unknown`/死信告警数、Cron 心跳健康）；快速状态提示（维护模式/自动化暂停/私人联络开关）；快捷入口跳转到机器人切换与异常任务处理 |
| **通信** | **2. 机器人** | 多机器人卡片列表（显示角色、`@username`、脱敏 Token、私聊话题开启状态、Webhook 状态）；操作：新增/编辑机器人凭据、一键连通测试与 Webhook 注册、**发起全局手动切换（弹窗展示 5 项预检清单与未完成任务数）**、一键回滚与切换历史日志 |
| **通信** | **3. 会话与话题** | 按 Tab 查看「私聊话题」「群组/超级群」「频道」；展示目标 ID、话题 ID、Bot 发送/置顶权限、活跃状态；操作：在管理员私聊新建业务话题、手动登记频道/群组、权限复检、停用/删除未绑定目标 |
| **路由** | **4. 服务接入** | 展示内置模块（NexBridge）与外部服务（NexSub/NexPOS/第三方）列表；管理服务类型（Service Binding / HTTP）、Endpoint、**独立接入 Token 签发/轮换（仅创建时明文展示一次）**、回调签名密钥、允许动作范围（`allowed_actions`）与启停开关 |
| **路由** | **5. 消息路由** | 维护逻辑路由键（`route_key`）到服务、方向（入站/出站/双向）、目标会话/话题、命令前缀与**访问范围（`admin_only` / `bound_group` / `allowlist`）**的映射；支持优先级排序与启停 |
| **路由** | **6. 私人联络** | 顶部全局开关（开启/关闭私人联络）与限流配置摘要；访客会话映射列表（显示昵称、TG ID、对应管理员话题 ID、最后活跃时间、状态）；操作：**拉黑/解除拉黑**、重建/查看话题关联（不展示或存储历史聊天正文） |
| **运维** | **7. 消息模板** | 复用 NexSub `.tg-preview-bubble` 实现通用通知模板编辑、HTML 转义实时预览与管理员私聊试发（如欢迎语、拒收提示、通用推送模板；同时提供内置 NexBridge 标签与频道映射摘要入口） |
| **运维** | **8. 任务记录** | 按状态筛选（全部 / `unknown` / `dead` / `partial` / `retry` / `pending` / `sent`）与按服务/机器人/日期筛选；展开查看多目标子状态（如 Memos vs TG 频道）；核心操作：**`unknown` 人工核销（标已送达/确认重发/取消）**、失败重试、**将旧 Bot 待发任务人工迁移至当前主 Bot**、查看 Cron 心跳历史 |
| **运维** | **9. 系统设置** | 管理员 Telegram 绑定（生成一次性 `/bind` 绑定码或直填 ID + 解绑）、后台密码修改与全会话注销、时区与深浅色主题切换、只读维护模式与自动化暂停开关、短期日志与临时媒体清理周期设置、系统诊断与配置加密备份 |
