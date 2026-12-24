# NexBot Telegram 能力与多机器人设计（TELEGRAM-DESIGN）

- 版本：v1.0（NB-01 详细设计）
- 日期：2026-12-24
- 落实决策：NB-D01、NB-D02、NB-D05、NB-D06、NB-D17、NB-D18、NB-D20

---

## 1. 证据分级声明（官方文档 vs 源码 vs 实机待验）

| 能力项 | 验证来源与状态 | 说明 |
| --- | --- | --- |
| 原生 `fetch` Bot API 调用、四态错误分类、`unknown` 语义、429 `retry_after`、AES-GCM 加密凭据、超级群迁移 | **源码已验证**（NexSub `client.ts` / `webhook.ts` / `db/telegram.ts`） | 已有完整集成测试支撑 |
| `getFile`、`sendMediaGroup`、超长图文拆分发送频道 | **参考源码已验证**（NexBridge `bundle.js:110-268`） | 需在 NexBot 补齐 `unknown` 语义与测试 |
| **私聊话题（Private Chat Topics）**：`User.has_topics_enabled`、`User.allows_users_to_create_topics`、`createForumTopic` 支持私聊 `chat_id`、`message_thread_id`、`https://t.me/<bot>/<thread_id>` | **Telegram Bot API 官方文档已验证**（`core.telegram.org/bots/api`） | 须在 `@BotFather` 开启 Threaded Mode；具体编辑/关闭/删除行为及客户端呈现**仍需实际测试 Bot 实机验证（SUP-05）** |
| 公网 Bot API 文件大小上限：`getFile` ≤20 MB、`sendPhoto` ≤10 MB、`sendDocument/sendVideo` ≤50 MB | **Telegram Bot API 官方文档已验证**（`core.telegram.org/bots/api`） | 结合 Workers 128 MB 内存限制，网关单文件流式上限建议约束在 ≤15 MB（图片 ≤10 MB） |
| 候选用户名 `nexzen_bot` / `nexzen_backup_bot`、A 方案圆形头像裁切、主备 Bot 实际切换演练 | **待实机验证** | 在 NB-02 / NB-04 / NB-07 阶段经用户授权使用测试 Bot 验证 |

---

## 2. 多机器人注册与 Webhook 管理

1. **多机器人注册**：
   - 在「机器人」菜单登记多个机器人（角色：`primary` / `backup` / `other`），系统自动生成不含敏感信息的 `bot_key`（如 `main`、`backup`）与独立 48 位随机 `webhook_secret`。
   - Bot Token 与 Webhook Secret 经 `NEXBOT_CREDENTIALS_KEY`（≥32 字符独立 Worker Secret）AES-GCM 加密写入 `bot_secrets`，前端与日志仅显示 `bot_token_hint`（前 6 位…后 4 位）。
2. **连通性与能力探测**：
   - 保存或巡检时调用 `getMe`，记录 `tg_bot_id`、`tg_username` 及 `has_topics_enabled`（用于检查私聊话题前提是否已开启）。
   - 调用 `setWebhook`，注册独立路径 `https://<nexbot-host>/telegram/webhook/<bot_key>`、`secret_token` 与 `allowed_updates: ["message", "callback_query", "my_chat_member", "chat_member"]`。
3. **强制 Webhook 校验**：
   - 仅当 `bot_key` 存在且机器人非 `disabled`、且请求头 `X-Telegram-Bot-Api-Secret-Token` 通过常数时间比对（`timingSafeEqualStrings`）时放行；未配置 Secret 返回 `503`，校验失败返回 `401`。

---

## 3. 私聊话题、群组与频道管理

### 3.1 私聊话题（Private Chat Topics）

- **前提条件（官方文档已验证）**：管理员需先在 `@BotFather` 为目标 Bot 开启 **Threaded Mode**（使 `getMe()` 返回 `has_topics_enabled = true`），并按需配置是否允许普通用户自建话题（建议对访客关闭自建话题，由网关统一管控）。
- **业务话题划分**：管理员在私聊中为不同业务建立/绑定专属话题（如「NexBridge 内容同步」「NexSub 管理通知」「系统告警」），由网关通过 `createForumTopic(chat_id=admin_private_chat_id, name=...)` 创建或接收首次消息后登记到 `chat_targets`（`chat_type = 'private_topic'`），再在 `routes` 中将 `route_key` 映射到 `(chat_id, topic_id)`。
- **降级兼容**：若某 Bot 尚未开启私聊话题或目标客户端异常，管理员私聊仍可退化为无 `message_thread_id` 的普通私聊接收系统告警，但依赖话题隔离的多业务路由将在预检时提示未就绪。

### 3.2 群组、超级群与频道

- **自动发现与权限同步**：复用 NexSub `my_chat_member` 处理逻辑，自动登记群组/超级群并记录 `bot_can_send`、`bot_can_pin`；支持普通群升级 `-100` 超级群（`migrate_to_chat_id / migrate_from_chat_id`）自动合并 `chat_targets` 与 `logical_messages`。
- **频道管理**：频道需手工将 Bot 设为管理员并授予发帖权限；在后台「会话与话题」登记频道 ID 后，可通过一键诊断调用 `getChat` / `getChatMember(bot_id)` 核验发送权限。

---

## 4. 全局手动机器人切换设计（NB-D05、NB-D18）

第一版仅支持**全局手动切换**，不自动故障转移，不自动迁移旧任务。

### 4.1 切换前强制预检清单（Pre-check）

管理员在后台点击「切换为主用机器人」前，系统自动执行以下预检并逐项展示结果（阻断项未通过禁止切换）：

1. **目标 Bot 连通性（阻断）**：`getMe()` 成功，Webhook 已注册且 `getWebhookInfo()` 无阻断性 URL 冲突。
2. **私聊话题支持（告警/按需阻断）**：检查 `has_topics_enabled`，若当前路由使用了私聊话题则要求目标 Bot 已开启并已与管理员建立私聊（管理员先向新 Bot 发送 `/start`）。
3. **管理员私聊可达性（阻断）**：目标 Bot 已验证可向 `admin_private_chat_id` 发送消息。
4. **核心群组与频道权限（告警/确认项）**：逐一调用 `getChatMember` 校验目标 Bot 在已启用路由对应的群组/频道内是否为成员/管理员且具备发帖/置顶权限。
5. **未完成任务提醒（信息确认）**：展示当前旧 Bot 名下仍处于 `pending / retry / unknown` 状态的任务数量，明确告知切换后不会自动迁移。

### 4.2 切换执行、旧资产处理与回滚

- **原子切换**：单事务更新 `bots.status`（旧主 Bot → `standby`，目标 Bot → `active`）、更新 `installation.active_bot_id`、写入 `bot_switch_logs` 与 `audit_events`。
- **新旧任务处理（NB-D18）**：
  - 切换后所有**新建任务**自动归属新主 Bot。
  - 旧 Bot 名下 `pending / retry` 任务**保持原归属**；若旧 Bot 已不可用，管理员可在「任务记录」中勾选并执行**人工迁移到当前主 Bot**（迁移前自动校验目标权限与源媒体可用性，重新生成目标 Bot 所需的 `callback_tokens`）。
  - `unknown` 任务**严禁自动迁移或自动重发**，必须人工确认。
- **旧按钮有限兼容（NB-D18）**：旧 Bot 处于 `standby` 且仍可接收 Webhook 时，历史未过期按钮点击继续按原 `bot_id` 与原 `callback_tokens` 处理；若旧 Bot 已被禁用或失效，提示“该消息由旧机器人发出，请使用最新消息操作”。
- **旧话题与消息映射**：Telegram 私聊话题与 `message_id` 无法跨 Bot 继承。切换后 `logical_messages` 按 `(service_key, logical_message_key, bot_id)` 隔离，业务方下一次 `upsert` 将在新 Bot 下平滑新建消息并建立新映射；私人联络访客再次发消息时会在新 Bot 下为管理员自动新建联络话题。
- **切换失败与回滚**：若切换后发现权限遗漏或业务异常，管理员可直接在「机器人」页面一键切回原 `standby` 机器人（同样走预检与 `bot_switch_logs` 记录，无需修改任何外部业务服务配置）。

---

## 5. 媒体处理与跨机器人 `file_id` 策略

| 媒体类型 | 支持方向 | Telegram 限制 | 网关处理策略 |
| --- | --- | --- | --- |
| **图片（Photo）** | 入站 / 出站 / 中继 | 单图 ≤10 MB，caption ≤1024 字符 | 出站优先用 `media_bot_cache.telegram_file_id`；遇 `fileIdInvalid` 自动回退源二进制重传并刷新缓存；超长说明自动降级为文本分片 + 回复发图 |
| **多图相册（Media Group）** | 入站聚合 / 出站频道与中继 | 单组 2–10 张媒体 | 入站按 `(bot_id, chat_id, topic_id, media_group_id)` 防抖 1200ms 聚合；出站调用 `sendMediaGroup`，超长说明先发相册并记录 `media_message_id` 再回复分段文本 |
| **文档（Document）** | 入站 / 出站 / 中继 | 下载 ≤20 MB，上传 ≤50 MB（建议 ≤15 MB） | 支持 NexSub 加密备份 `.nxbk` 与私人联络文件流式转发，发送后及时清理临时存储 |
| **语音（Voice）** | 入站 / 出站 / 中继 | 同文档限制 | 主要用于私人联络双向中继（`sendVoice`） |

**跨机器人源媒体恢复**：业务侧持久化资产（如 NexSub `qr_assets`）可在缓存失效时通过 `PUT /api/gw/v1/media/:mediaKey` 补传，或短期托管于 R2 `nexbot-media`（自动过期清理，不长期冗余存储，落实 SUP-06）。

---

## 6. 私人联络与双向中继机制（NB-D06、NB-D17）

1. **访客入口与透明度**：
   - 默认开放（`system_settings.contact_enabled = 1`），支持在后台一键全局关闭。
   - 非管理员用户私聊机器人时，首次自动发送欢迎说明，明确告知“您正在通过 NexBot 联系管理员，回复将由机器人转达”，**绝不暴露管理员真实用户名或 ID**。
2. **访客独立话题映射**：
   - 网关调用 `createForumTopic` 在管理员私聊中为该访客创建独立话题（命名如 `联络 · <显示名> (#<uid后4位>)`），写入 `private_contacts(bot_id, visitor_tg_user_id, admin_topic_id)`。
   - 话题首条系统卡片展示访客昵称、ID 与快捷管理提示（拉黑/解除拉黑在后台或管理员专属命令操作）。
3. **双向中继（文字 / 图片 / 文件 / 语音）**：
   - **访客 → 管理员**：访客发送的内容经当前 Bot 转发至对应的 `admin_topic_id`（优先同 Bot `file_id` 零拷贝重发，免二次下载上传，节省 Workers 内存与子请求）。
   - **管理员 → 访客**：管理员在对应 `admin_topic_id` 内回复的内容，由同 Bot 中继发送至 `visitor_tg_user_id`；若访客已屏蔽 Bot（403），向管理员话题回执明确提示。
4. **防越权、限流与隐私最小化**：
   - **严格隔离**：访客发送的任何 `/` 业务命令或伪造回调均无法命中私人业务路由（`access_policy = admin_only`）。
   - **基础限流（建议默认阈值，可在系统设置调整）**：单访客每分钟 ≤6 条、每小时 ≤30 条（`rate_limit_buckets` 计数），超限返回冷却提示；黑名单访客直接拒收或静默丢弃。
   - **数据最小化**：`private_contacts` 仅保留会话映射与状态，不建立长期聊天记录库；`inbound_events` 仅短期保留用于可靠投递，默认 7 天自动清理，媒体不长期落盘。
