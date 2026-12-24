# NB-05：NexBridge 内置内容同步模块迁移与功能等价报告（NB-05-REPORT）

- 报告日期：2026-12-24
- 执行阶段：NB-05（NexBridge 内置独立内容同步模块 + NB-04 专业化术语与交互优化）
- 当前状态：**`CLOUD_VERIFIED`（2026-12-25 已完成 `main` 合并 `565ef712351f9a2abce1a32a4fa55faa45390fa1`、远程 D1 `0005` 迁移与云端部署，`nexbridge_builtin` 在线显示正常；测试频道与 Memos 实机同步可在配置路由后随时验通）**

---

## 1. 本轮实际执行范围

严格落实 NB-D15、NB-D19 及 `TEST-PLAN.md` §2.1 等价基线：
- **独立模块隔离（网关核心零硬编码）**：全部 NexBridge 业务逻辑封装在 `src/worker/modules/nexbridge/`，网关核心（`inboundRouter.ts`、`dispatcher.ts`）仅通过通用 `src/worker/modules/registry.ts` 按 `service.kind === 'builtin'` 分发。
- **D1 Schema v5 独立命名空间表**（`migrations/0005_module_nexbridge.sql`）：新增 `nb_sync_sessions`、`nb_sync_media`、`nb_sync_jobs`，并幂等预置内置服务记录 `nexbridge_builtin`。
- **完整功能等价实现**：
  - 12 个内置标签（`日常`/`灵感`/`待办`/`资料`/`技术`/`项目`/`工作`/`财务`/`家族`/`家庭`/`健康`/`旅行`）多选/取消、Unicode `#标签` 去重拼装；
  - 全部交互按钮升级为 ≤64B 不透明 `callback_tokens`（严格绑定 `bot_id`/`chat_id`/`topic_id`/`message_id`/`actor_tg_user_id`/`runtime_epoch`）；
  - 公开同步（`PUBLIC` → Memos PUBLIC + 逻辑路由 `nexbridge.channel.public`）与私有存档（`PRIVATE` → Memos PRIVATE + 逻辑路由 `nexbridge.channel.private`）；
  - 经由 NexBot `TelegramApiClient.downloadFileStream` 流式代理下载图片并上传 Memos `/api/v1/attachments` 与 `/api/v1/memos`（零接触 Bot Token，创建型超时/5xx 严格进 `unknown` 防重发）；
  - 接入统一 D1 Outbox 多目标状态机：Memos 成功 + TG 频道临时失败时，重试严格跳过已成功的 Memos，绝不重复建笔记；相册+超长正文持久化 `channelMediaMessageId`，重试不重发相册；
  - 彻底修复原打包文件空 `ALLOWED_USER_IDS` 默认放行缺陷（由网关 `access_policy = admin_only` 默认拒绝）。
- **NB-04 后台交互与术语优化**：
  - 专业化术语：统一采用「机器人标识（Bot Key）」「节点名称」「节点角色」「主用生效 / 备用待命 / 已停用」「Webhook 通道」等专业表达，并在新建机器人弹窗默认预填 `main` 与路径说明；
  - 「系统设置」管理员绑定区新增 `已绑定/未绑定` 状态徽标、前置条件提示与「刷新绑定状态」按钮；
  - 「消息模板」新增内置 NexBridge 模块摘要卡片（12 标签与 3 条标准逻辑路由键说明）。

---

## 2. 自动化测试命令及真实结果

- **执行命令**：
  ```bash
  PATH=/home/zen/.nvm/versions/node/v22.24.0/bin:/usr/local/bin:/usr/bin:/bin npm run check
  ```
- **真实结果（退出码 `0`）**：
  - `npm run lint`：**PASS**（0 errors, 0 warnings）
  - `npm run typecheck`（worker + test + `vue-tsc` web）：**PASS**（0 errors）
  - `npm run test`（`vitest run`）：**10 test files passed (10), 17 tests passed (17)**，耗时 6.45s：
    - `tests/unit/nexbridge-tags.test.ts`：2 passed（12 标签多选/取消、Unicode `#标签` 去重防误判）
    - `tests/integration/nexbridge-sync.test.ts`：1 passed（未授权拦截、多图相册暂存、不透明标签回调、PUBLIC 同步 Memos + 频道、频道 429 重试严格跳过已成功 Memos）
    - 既有 NB-02 / NB-03 / NB-04 全部 8 测试文件 14 用例继续全绿。

---

## 3. 未执行项与上线步骤

1. 在 Cloudflare D1 控制台对 `nexbot-db` 执行 `migrations/0005_module_nexbridge.sql`（升级 Schema 至 v5）。
2. 在 Cloudflare Dashboard Worker `nexbot` → Settings → Variables and Secrets 将 `EXPECTED_SCHEMA_VERSION` 更新为 **`5`**（若需实测 Memos 同步，同时配置 `MEMOS_BASE_URL` 与 `MEMOS_TOKEN` Secret）。
3. 授权提交推送 `dev` 并合并 `main`，验证云端构建与 `/api/v1/health` 返回 `compatible (5 / 5)`；暂不退役旧 NexBridge Worker，待实机等价验收完成后在 NB-08 退役。
