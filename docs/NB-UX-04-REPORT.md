# NB-UX-04 阶段交付与验证报告（应用用途绑定工作台、新侧边栏菜单结构与一键开通清单）

- **所属阶段**：Stage 4 (`UX-04`) —— 应用目录与用途绑定工作台、新侧边栏菜单结构（常用 / 系统 / 高级）、概览内联绑定码生成与文档同步
- **分支与工作区**：`dev`（`/home/zen/projects/nexbot/nexbot`），基于 `UX-03`（`7e7e4e1`），本阶段改动尚未提交推送，未合并 `main`
- **范围约束**：不改现有 Gateway API（`/api/gw/v1/*`）契约与已有 `routeKey`，无新增 D1 迁移（仍为 Schema v6），未触碰 `nexsub`，未执行本地部署构建或 `wrangler deploy`。

---

## 一、交付项清单

### 1. 应用用途目录与 4 个应用绑定接口
- 新增 `src/shared/appCatalog.ts`：声明 NexBridge（`nexbridge.inbox`、`nexbridge.channel.public`、`nexbridge.channel.private`）和 NexSub（`nexsub.admin.dm` + 可重复添加的 `nexsub.car.<标识>` 合租群）的用途清单、允许位置类型、默认方向与权限、以及回调地址要求。
- `src/worker/admin/routes.ts` 新增 4 个管理接口（沿用管理员 Cookie + CSRF 鉴权）并增强 `GET /api/v1/services`：
  - `GET /api/v1/services`：每条应用返回 `bindingSummary`（`boundCount`、`requiredCount`、`missingRequired`、`status: "ready" | "incomplete" | "disabled"`）。
  - `GET /api/v1/apps/:serviceKey/bindings`：返回用途清单、已有绑定、自定义用途、回调通道状态与就绪摘要。
  - `PUT /api/v1/apps/:serviceKey/bindings/:routeKey`：创建或更新绑定；拦截跨应用抢占同一 `routeKey`（返回 `409 CONFLICT`）；若应用 `allowedRouteKeys` 尚未包含该用途则自动追加并返回 `addedToAllowedRouteKeys: true`。
  - `DELETE /api/v1/apps/:serviceKey/bindings/:routeKey`：解除指定用途绑定。
  - `POST /api/v1/apps/:serviceKey/bindings/:routeKey/test`：发送类用途真实发送固定测试消息，接收类用途返回最近收到入站消息的时间而不发测试消息。

### 2. 「应用」页内嵌用途绑定工作台（`src/web/views/ServicesView.vue`）
- 应用列表新增就绪状态徽章（`已就绪` / `还差 N 项必填` / `已停用`）与「配置用途」入口。
- 点击「配置用途」在当前页展开用途绑定工作台：
  - 支持直接内联「+ 新建私聊话题」，无需跳转即可创建并立即选中。
  - 固定用途与可重复添加用途（如 NexSub 多车队合租群 `nexsub.car.<标识>`）均支持下拉选位置、保存、测试与解绑；群组/频道发测试消息前弹出二次确认。
  - 历史自定义路由保留在「自定义用途」区，不丢失、不删除；第三方应用可直接新增自定义用途。

### 3. 新侧边栏菜单结构与概览内联绑定码
- `src/web/App.vue` 按既定重构方案调整侧栏 3 组 9 菜单：
  - **常用**：概览、应用、收发位置、访客私信
  - **系统**：机器人、系统设置、任务记录
  - **高级**：路由总表、消息模板
- `src/web/views/OverviewView.vue`：在 4 步上手清单的第 2 步直接内嵌「一键生成绑定码」按钮与 `/bind <code>` 展示框，并将第 4 步引导直达「应用」完成用途绑定与测试。
- `docs/UI-SPEC.md`：同步更新 §5 九菜单分组与页面职责规范。

---

## 二、实际变更文件清单

- 新增文件：
  - `src/shared/appCatalog.ts`
  - `tests/integration/ux04-app-bindings-and-catalog.test.ts`
  - `docs/NB-UX-04-REPORT.md`
- 修改文件：
  - `src/worker/admin/routes.ts`
  - `src/web/App.vue`
  - `src/web/views/OverviewView.vue`
  - `src/web/views/ServicesView.vue`
  - `docs/UI-SPEC.md`

---

## 三、验证命令与结果

- 命令：`PATH=/home/zen/.nvm/versions/node/v22.24.0/bin:/usr/local/bin:/usr/bin:/bin npm run check`
- 结果：**退出码 0（全部通过）**
  - `eslint .`：0 errors, 0 warnings
  - `tsc -p tsconfig.worker.json --noEmit && tsc -p tsconfig.test.json --noEmit && vue-tsc -p tsconfig.web.json --noEmit`：0 errors
  - `vitest run`：**13 / 13 测试文件通过，25 / 25 测试用例通过**（含新增 `tests/integration/ux04-app-bindings-and-catalog.test.ts`）

---

## 四、未执行与待云端验证项（显式声明）

1. **未执行 Git 提交、推送、合并 `main` 与 Cloudflare Worker 云端构建**：等待您确认批准。
2. **上线前云端配置核对**：
   - 若尚未在生产 D1 Console（`nexbot-db`）执行 `migrations/0006_ux_reliability.sql`，需先执行并确认 `schema_version = 6`。
   - 合并 `main` 触发云端构建前，需将 Cloudflare Worker Dashboard 普通环境变量 `EXPECTED_SCHEMA_VERSION` 从 `5` 更新为 `6`（因 `wrangler.jsonc` 启用了 `keep_vars: true`）。
3. **未执行真实 Telegram Bot 与真实浏览器端到端联调**：全部自动化测试运行在本地 Vitest + Miniflare D1 模拟环境；上线后建议在「应用」页对 NexBridge 与 NexSub 实际点击一次「测试」完成真实链路验收。
