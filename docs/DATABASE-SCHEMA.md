# NexBot 数据库模型设计（DATABASE-SCHEMA）

- 版本：v1.0（NB-01 详细设计）
- 数据库：Cloudflare D1（建议资源名 `nexbot-db`，SQLite 兼容）
- 设计原则：复用 NexSub 成熟 D1 约束与租约机制；绝不混入 NexSub 账单/财务表；内置 NexBridge 模块采用独立 `nb_sync_*` 前缀表，保持清晰边界。

---

## 1. 核心数据表总览

| 分组 | 表名 | 用途 |
| --- | --- | --- |
| **系统与认证** | `installation`、`admin_sessions`、`system_settings`、`audit_events` | Schema 版本、维护/自动化开关、单管理员登录与审计 |
| **多机器人与凭据** | `bots`、`bot_secrets`、`admin_bind_codes`、`bot_switch_logs` | 主备机器人配置、AES-GCM 加密凭据、管理员绑定与切换审计 |
| **会话与逻辑映射** | `chat_targets`、`logical_messages`、`tracked_messages` | 私聊话题/群组/频道登记（含自动清理时长）、逻辑消息映射（NB-D20）与话题消息到期清理追踪 |
| **服务与路由** | `services`、`routes`、`message_templates` | 外部/内置服务注册与作用域、双向消息路由表、通用通知模板 |
| **入站与回调** | `inbound_events`、`inbound_media_groups`、`callback_tokens` | 重要入站持久化与去重、相册防抖聚合、不透明回调 Token 校验 |
| **通信任务引擎** | `delivery_jobs`、`delivery_targets`、`job_leases`、`job_runs` | D1 Outbox、多目标独立状态、分布式租约与 Cron 心跳记录 |
| **媒体与私人联络** | `media_assets`、`media_bot_cache`、`private_contacts`、`rate_limit_buckets` | 源媒体引用、按 Bot 缓存 `file_id`、访客话题映射与黑名单/限流 |
| **内置 NexBridge** | `nb_sync_sessions`、`nb_sync_media`、`nb_sync_jobs` | NexBridge 独立内容同步暂存、12 标签选择与 Memos/频道同步记录 |

---

## 2. 详细表结构与约束

### 2.1 系统与认证（复用 NexSub 模式）

- **`installation`**（单行 `id = 1`）：`schema_version INTEGER NOT NULL`, `runtime_epoch INTEGER NOT NULL DEFAULT 1`, `owner_password_hash TEXT`, `maintenance_mode INTEGER DEFAULT 0`, `automation_paused INTEGER DEFAULT 0`, `admin_tg_user_id TEXT`, `admin_tg_username TEXT`, `admin_private_chat_id TEXT`, `active_bot_id TEXT REFERENCES bots(id)`, `updated_at TEXT NOT NULL`。
- **`admin_sessions`**：`id TEXT PRIMARY KEY`, `token_hash TEXT NOT NULL UNIQUE`, `csrf_token TEXT NOT NULL`, `remember_me INTEGER NOT NULL DEFAULT 0`, `expires_at TEXT NOT NULL`, `revoked_at TEXT`, `created_at TEXT NOT NULL`。
- **`system_settings`**（单行 `id = 1`）：`timezone TEXT DEFAULT 'Asia/Shanghai'`, `theme TEXT DEFAULT 'system'`, `contact_enabled INTEGER DEFAULT 1`, `contact_rate_limit_per_min INTEGER DEFAULT 6`, `contact_rate_limit_per_hour INTEGER DEFAULT 30`, `inbound_retention_days INTEGER DEFAULT 7`, `job_retention_days INTEGER DEFAULT 30`, `updated_at TEXT NOT NULL`。
- **`audit_events`**：`id TEXT PRIMARY KEY`, `actor TEXT NOT NULL`, `action TEXT NOT NULL`, `entity_type TEXT NOT NULL`, `entity_id TEXT NOT NULL`, `summary TEXT NOT NULL`, `request_id TEXT NOT NULL`, `created_at TEXT NOT NULL`。索引：`(created_at DESC)`。

### 2.2 多机器人与加密凭据

- **`bots`**：
  - `id TEXT PRIMARY KEY`（如 `bot_main`）
  - `bot_key TEXT NOT NULL UNIQUE`（用于 Webhook URL `/telegram/webhook/:botKey`，不含敏感信息）
  - `display_name TEXT NOT NULL`
  - `role TEXT NOT NULL CHECK (role IN ('primary', 'backup', 'other'))`
  - `tg_bot_id TEXT`, `tg_username TEXT`
  - `has_topics_enabled INTEGER NOT NULL DEFAULT 0`
  - `webhook_url TEXT`, `webhook_verified_at TEXT`
  - `status TEXT NOT NULL DEFAULT 'inactive' CHECK (status IN ('active', 'standby', 'disabled', 'error'))`
  - `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`
  - 唯一部分索引：`CREATE UNIQUE INDEX idx_bots_single_active ON bots(status) WHERE status = 'active'`（强制同时仅一个主生效机器人，落实 NB-D18）。
- **`bot_secrets`**（严禁导出至普通业务备份）：
  - `bot_id TEXT PRIMARY KEY REFERENCES bots(id) ON DELETE CASCADE`
  - `bot_token_enc TEXT NOT NULL`（AES-GCM `v2:<iv>:<cipher>`，密钥由 `NEXBOT_CREDENTIALS_KEY` 派生）
  - `bot_token_hint TEXT NOT NULL`（脱敏提示，如 `123456…abcd`）
  - `webhook_secret_enc TEXT NOT NULL`
  - `updated_at TEXT NOT NULL`
- **`admin_bind_codes`**：`id TEXT PRIMARY KEY`, `code_hash TEXT NOT NULL UNIQUE`, `expires_at TEXT NOT NULL`, `consumed_at TEXT`, `created_at TEXT NOT NULL`。
- **`bot_switch_logs`**：`id TEXT PRIMARY KEY`, `from_bot_id TEXT`, `to_bot_id TEXT NOT NULL`, `precheck_json TEXT NOT NULL`, `result TEXT NOT NULL CHECK (result IN ('succeeded', 'failed', 'rolled_back'))`, `note TEXT`, `created_at TEXT NOT NULL`。

### 2.3 会话目标与逻辑消息映射（NB-D20）

- **`chat_targets`**：
  - `id TEXT PRIMARY KEY`
  - `bot_id TEXT NOT NULL REFERENCES bots(id)`
  - `chat_id TEXT NOT NULL`
  - `topic_id TEXT`, `topic_key TEXT NOT NULL DEFAULT ''`
  - `chat_type TEXT NOT NULL CHECK (chat_type IN ('private', 'private_topic', 'group', 'supergroup', 'channel'))`
  - `title TEXT NOT NULL DEFAULT ''`, `topic_title TEXT NOT NULL DEFAULT ''`
  - `bot_can_send INTEGER NOT NULL DEFAULT 1`, `bot_can_pin INTEGER NOT NULL DEFAULT 0`
  - `is_active INTEGER NOT NULL DEFAULT 1`
  - `auto_delete_hours INTEGER CHECK (auto_delete_hours IS NULL OR auto_delete_hours IN (6, 24, 47))`（`NULL` 表示永久保留；仅业务话题可配置）
  - `last_seen_at TEXT NOT NULL`, `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`
  - 唯一约束：`UNIQUE (bot_id, chat_id, topic_key)`。
- **`tracked_messages`**（Migration `0009`，`schema_version = 9`）：
  - `id TEXT PRIMARY KEY`
  - `bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE`
  - `chat_id TEXT NOT NULL`, `topic_key TEXT NOT NULL DEFAULT ''`
  - `message_id INTEGER NOT NULL`
  - `sent_at TEXT NOT NULL`, `delete_after TEXT NOT NULL`
  - 唯一约束：`UNIQUE (bot_id, chat_id, message_id)`；索引：`(delete_after, bot_id, chat_id)`、`(bot_id, chat_id, topic_key)`。
  - 仅记录已设置 `auto_delete_hours` 的话题内发出与收到的消息；Cron 清理时自动排除经网关 `pin` 置顶的 `logical_messages`，删除成功后移除对应 `logical_messages` 映射；超过 48 小时或话题改回永久时自动移除记录。
- **`logical_messages`**：
  - `id TEXT PRIMARY KEY`
  - `service_key TEXT NOT NULL`, `logical_message_key TEXT NOT NULL`
  - `bot_id TEXT NOT NULL REFERENCES bots(id)`
  - `chat_id TEXT NOT NULL`, `topic_id TEXT`
  - `primary_message_id TEXT NOT NULL`
  - `chunk_message_ids_json TEXT NOT NULL DEFAULT '[]'`（长文本多片原地更新）
  - `media_message_id TEXT`（图文拆分时的媒体消息 ID）
  - `render_mode TEXT NOT NULL CHECK (render_mode IN ('text', 'photo', 'text_split', 'media_group'))`
  - `is_pinned INTEGER NOT NULL DEFAULT 0`
  - `runtime_epoch INTEGER NOT NULL DEFAULT 1`
  - `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`
  - 唯一约束：`UNIQUE (service_key, logical_message_key, bot_id)`；索引：`(bot_id, chat_id, primary_message_id)`（用于回调来源消息校验）。

### 2.4 服务注册、消息路由与模板

- **`services`**：
  - `id TEXT PRIMARY KEY`
  - `service_key TEXT NOT NULL UNIQUE`（如 `nexsub`, `nexbridge_builtin`, `nexpos`）
  - `display_name TEXT NOT NULL`
  - `kind TEXT NOT NULL CHECK (kind IN ('builtin', 'service_binding', 'http'))`
  - `binding_name TEXT`, `endpoint_url TEXT`
  - `api_token_hash TEXT`, `callback_secret_enc TEXT`
  - `allowed_actions_json TEXT NOT NULL DEFAULT '[]'`
  - `is_enabled INTEGER NOT NULL DEFAULT 1`
  - `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`
- **`routes`**：
  - `id TEXT PRIMARY KEY`
  - `route_key TEXT NOT NULL UNIQUE`（逻辑路由键，如 `nexsub.car.family_4k`、`nexbridge.inbox`）
  - `service_key TEXT NOT NULL REFERENCES services(service_key)`
  - `direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound', 'bidirectional'))`
  - `target_chat_id TEXT`, `target_topic_id TEXT`（与当前 `active_bot_id` 结合解析，或在目标表按 `bot_id` 映射）
  - `command_patterns_json TEXT NOT NULL DEFAULT '[]'`（如 `["/register", "/start"]`）
  - `access_policy TEXT NOT NULL DEFAULT 'admin_only' CHECK (access_policy IN ('admin_only', 'bound_group', 'allowlist', 'public_contact'))`
  - `allowlist_tg_ids_json TEXT NOT NULL DEFAULT '[]'`
  - `priority INTEGER NOT NULL DEFAULT 100`
  - `is_enabled INTEGER NOT NULL DEFAULT 1`
  - `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`
- **`message_templates`**：`id TEXT PRIMARY KEY`, `template_key TEXT NOT NULL UNIQUE`, `service_key TEXT`, `title TEXT NOT NULL`, `body_template TEXT NOT NULL`, `parse_mode TEXT NOT NULL DEFAULT 'HTML'`, `updated_at TEXT NOT NULL`。

### 2.5 重要入站持久化、相册聚合与回调 Token

- **`inbound_events`**（NB-D19 / SUP-02）：
  - `id TEXT PRIMARY KEY`
  - `bot_id TEXT NOT NULL REFERENCES bots(id)`
  - `update_id INTEGER NOT NULL`
  - `event_type TEXT NOT NULL`
  - `chat_id TEXT`, `topic_id TEXT`, `actor_tg_user_id TEXT`
  - `payload_summary_json TEXT NOT NULL`（仅存可靠处理所需元数据与必要文本/file_id 引用，按 `inbound_retention_days` 定期清理）
  - `status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'failed', 'ignored'))`
  - `attempts INTEGER NOT NULL DEFAULT 0`, `last_error TEXT`
  - `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`
  - 唯一约束：`UNIQUE (bot_id, update_id)`；索引：`(status, created_at)`。
- **`inbound_media_groups`**：
  - `group_key TEXT PRIMARY KEY`（`${bot_id}:${chat_id}:${topic_id || ''}:${media_group_id}`，修复 NexBridge 单维度碰撞）
  - `bot_id TEXT NOT NULL`, `chat_id TEXT NOT NULL`, `topic_id TEXT`, `actor_tg_user_id TEXT NOT NULL`
  - `caption TEXT NOT NULL DEFAULT ''`, `media_items_json TEXT NOT NULL DEFAULT '[]'`
  - `settle_token TEXT NOT NULL`, `last_item_at TEXT NOT NULL`, `dispatched_at TEXT`
  - `expires_at TEXT NOT NULL`
- **`callback_tokens`**：
  - `token TEXT PRIMARY KEY`（随机高熵短串，≤64B）
  - `service_key TEXT NOT NULL`, `bot_id TEXT NOT NULL`, `action TEXT NOT NULL`
  - `payload_json TEXT NOT NULL`
  - `bound_chat_id TEXT`, `bound_topic_id TEXT`, `bound_message_id TEXT`
  - `bound_actor_tg_user_id TEXT`（可选，限制仅指定用户可点）
  - `single_use INTEGER NOT NULL DEFAULT 0`
  - `runtime_epoch INTEGER NOT NULL DEFAULT 1`
  - `expires_at TEXT NOT NULL`, `consumed_at TEXT`, `created_at TEXT NOT NULL`
  - 索引：`(expires_at)`、`(service_key, created_at)`。

### 2.6 通信任务引擎（D1 Outbox + 多目标状态）

- **`delivery_jobs`**：
  - `id TEXT PRIMARY KEY`
  - `service_key TEXT NOT NULL`, `idempotency_key TEXT NOT NULL`
  - `request_hash TEXT NOT NULL`
  - `bot_id TEXT NOT NULL REFERENCES bots(id)`（创建时锁定归属，全局切换不自动改写，支持人工迁移，落实 NB-D18）
  - `job_kind TEXT NOT NULL CHECK (job_kind IN ('send', 'upsert', 'edit', 'pin', 'multi_target', 'contact_relay'))`
  - `logical_message_key TEXT`
  - `status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'leased', 'sent', 'partial', 'retry', 'unknown', 'dead', 'cancelled'))`
  - `attempts INTEGER NOT NULL DEFAULT 0`, `max_attempts INTEGER NOT NULL DEFAULT 5`
  - `next_attempt_at TEXT NOT NULL`, `lease_until TEXT`, `last_error TEXT`
  - `payload_json TEXT NOT NULL`
  - `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`, `completed_at TEXT`
  - 唯一约束：`UNIQUE (service_key, idempotency_key)`；索引：`(status, next_attempt_at)`、`(bot_id, status)`。
- **`delivery_targets`**（多目标独立状态）：
  - `id TEXT PRIMARY KEY`, `job_id TEXT NOT NULL REFERENCES delivery_jobs(id) ON DELETE CASCADE`
  - `target_key TEXT NOT NULL`（如 `primary`, `memos`, `tg_channel_public`）
  - `target_type TEXT NOT NULL CHECK (target_type IN ('telegram_chat', 'telegram_channel', 'memos', 'service_webhook'))`
  - `status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'retry', 'unknown', 'failed', 'skipped'))`
  - `attempts INTEGER NOT NULL DEFAULT 0`, `last_error TEXT`
  - `external_ref_json TEXT NOT NULL DEFAULT '{}'`（如已发的 `channel_media_message_id`）
  - `updated_at TEXT NOT NULL`
  - 唯一约束：`UNIQUE (job_id, target_key)`。
- **`job_leases`**：`lease_key TEXT PRIMARY KEY`, `holder_id TEXT NOT NULL`, `expires_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`。
- **`job_runs`**：`id TEXT PRIMARY KEY`, `run_kind TEXT NOT NULL`, `status TEXT NOT NULL`, `started_at TEXT NOT NULL`, `finished_at TEXT`, `inbound_recovered INTEGER DEFAULT 0`, `jobs_sent INTEGER DEFAULT 0`, `jobs_retried INTEGER DEFAULT 0`, `jobs_unknown INTEGER DEFAULT 0`, `jobs_dead INTEGER DEFAULT 0`, `error_summary TEXT DEFAULT ''`。

### 2.7 媒体引用与私人联络

- **`media_assets`**：`id TEXT PRIMARY KEY`, `service_key TEXT NOT NULL`, `media_key TEXT NOT NULL`, `storage_kind TEXT NOT NULL CHECK (storage_kind IN ('d1_inline', 'r2', 'inbound_ref'))`, `r2_object_key TEXT`, `inline_base64 TEXT`, `content_type TEXT NOT NULL`, `filename TEXT NOT NULL`, `byte_size INTEGER NOT NULL`, `retention TEXT NOT NULL CHECK (retention IN ('ephemeral', 'reusable'))`, `expires_at TEXT`, `created_at TEXT NOT NULL`。唯一约束：`UNIQUE (service_key, media_key)`。
- **`media_bot_cache`**：`media_asset_id TEXT NOT NULL REFERENCES media_assets(id) ON DELETE CASCADE`, `bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE`, `telegram_file_id TEXT NOT NULL`, `updated_at TEXT NOT NULL`。主键：`(media_asset_id, bot_id)`。
- **`private_contacts`**：`id TEXT PRIMARY KEY`, `bot_id TEXT NOT NULL REFERENCES bots(id)`, `visitor_tg_user_id TEXT NOT NULL`, `visitor_username TEXT`, `visitor_display_name TEXT NOT NULL DEFAULT ''`, `admin_topic_id TEXT`, `is_blocked INTEGER NOT NULL DEFAULT 0`, `blocked_reason TEXT`, `last_active_at TEXT NOT NULL`, `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`。唯一约束：`UNIQUE (bot_id, visitor_tg_user_id)`；索引：`(bot_id, admin_topic_id)`。
- **`rate_limit_buckets`**：`bucket_key TEXT PRIMARY KEY`, `window_start TEXT NOT NULL`, `count INTEGER NOT NULL DEFAULT 0`, `expires_at TEXT NOT NULL`。

### 2.8 内置 NexBridge 模块表（独立命名空间 `nb_sync_*`）

- **`nb_sync_sessions`**：`session_id TEXT PRIMARY KEY`, `bot_id TEXT NOT NULL`, `chat_id TEXT NOT NULL`, `topic_id TEXT`, `actor_tg_user_id TEXT NOT NULL`, `source_message_id TEXT NOT NULL`, `control_message_id TEXT`, `content TEXT NOT NULL DEFAULT ''`, `selected_tags_json TEXT NOT NULL DEFAULT '[]'`, `expires_at TEXT NOT NULL`, `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`。
- **`nb_sync_media`**：`session_id TEXT NOT NULL REFERENCES nb_sync_sessions(session_id) ON DELETE CASCADE`, `message_id INTEGER NOT NULL`, `media_ref_id TEXT NOT NULL`, `sort_order INTEGER NOT NULL`, PRIMARY KEY `(session_id, message_id)`。
- **`nb_sync_jobs`**：`id TEXT PRIMARY KEY`, `session_id TEXT NOT NULL REFERENCES nb_sync_sessions(session_id)`, `delivery_job_id TEXT NOT NULL REFERENCES delivery_jobs(id)`, `visibility TEXT NOT NULL CHECK (visibility IN ('PUBLIC', 'PRIVATE'))`, `selected_tags_json TEXT NOT NULL`, `result_chat_id TEXT NOT NULL`, `result_message_id TEXT NOT NULL`, `created_at TEXT NOT NULL`。唯一约束：`UNIQUE (session_id, visibility)`。

---

## 3. 数据清理、备份与迁移顺序

### 3.1 自动清理策略（Cron 每日低优先级执行）

- `inbound_events`：默认清理 > 7 天且状态为 `done / ignored` 的记录（不长期保留私人联络正文，落实 NB-D17）。
- `media_assets`（`retention = 'ephemeral'`）：过期（默认 24 小时）或任务完成后删除 D1 记录及对应 R2 对象（落实 SUP-06）。
- `callback_tokens`、`admin_bind_codes`、`rate_limit_buckets`、`nb_sync_sessions`、`inbound_media_groups`：过期 7 天后清理。
- `delivery_jobs`（`sent / cancelled`）与 `job_runs`（`succeeded`）：保留 30 天后清理；`unknown / dead` 与 `audit_events` 不自动删除。

### 3.2 备份与恢复

- 支持导出加密配置备份（排除 `bot_secrets`、会话 Token 与临时媒体），恢复时递增 `installation.runtime_epoch`，自动作废旧回调 Token（沿用 NexSub 代次隔离机制）。
- D1 Free 自带 7 天 Time Travel 作为底层数据库灾备。

### 3.3 迁移顺序

1. `0001_core_installation_auth.sql`：`installation`, `admin_sessions`, `system_settings`, `audit_events`, `_d1_guards`。
2. `0002_bots_chats_routes.sql`：`bots`, `bot_secrets`, `admin_bind_codes`, `bot_switch_logs`, `chat_targets`, `logical_messages`, `services`, `routes`, `message_templates`。
3. `0003_outbox_inbound_media_contact.sql`：`inbound_events`, `inbound_media_groups`, `callback_tokens`, `delivery_jobs`, `delivery_targets`, `job_leases`, `job_runs`, `media_assets`, `media_bot_cache`, `private_contacts`, `rate_limit_buckets`。
4. `0004_module_nexbridge.sql`：`nb_sync_sessions`, `nb_sync_media`, `nb_sync_jobs`。
