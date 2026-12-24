# NexBot 消息路由与任务状态机设计（MESSAGE-ROUTING）

- 版本：v1.0（NB-01 详细设计）
- 日期：2026-12-24
- 落实决策：NB-D01、NB-D06、NB-D15、NB-D17、NB-D18、NB-D19、NB-D20

---

## 1. 路由模型与优先级

NexBot 使用 **逻辑路由键（`route_key`）** 解耦业务与 Telegram 物理标识（`bot_id`, `chat_id`, `topic_id`）。

### 1.1 入站消息路由优先级（从高到低）

当 Webhook 收到已验签的 Telegram Update 并持久化至 `inbound_events` 后，按以下确定性顺序匹配（命中即停止，严禁二次分发）：

1. **系统级生命周期事件**：
   - `my_chat_member` / `chat_member` / `migrate_to_chat_id` / `migrate_from_chat_id` → 更新 `chat_targets`（含普通群升级 `-100` 超级群自动合并），并向订阅该群组的业务服务转发标准化事件。
2. **管理员绑定命令（最高命令优先级）**：
   - 仅限私聊（非群组）：`/bind <code>` → 校验一次性绑定码并绑定单管理员身份。
3. **按钮回调（`callback_query`）**：
   - 严格按 `callback_tokens.token` 查找归属（`service_key`、`bot_id`、`bound_chat_id`、`bound_topic_id`、`bound_message_id`、`runtime_epoch`、`expires_at`）。
   - **严禁**仅凭回调文本或话题名称猜测归属；校验失败立即 `answerCallbackQuery` 提示失效。
   - 若旧 Bot 收到历史按钮点击：仅当该旧 Bot 仍处于 `standby`（非 `disabled`）且 Token 未过期、代次一致时，提供有限兼容（NB-D18）。
4. **管理员在专属私人联络话题内的回复**：
   - 条件：`actor.tgUserId === installation.admin_tg_user_id` 且 `chat.type === 'private'` 且 `(bot_id, topic_id)` 命中 `private_contacts.admin_topic_id`。
   - 动作：路由至 **私人联络模块**，中继回复给对应访客（严禁进入任何业务路由）。
5. **精确话题 / 群组路由匹配（按 `routes.priority ASC`）**：
   - 精确匹配 `(chat_id, topic_id)`（如管理员私聊中的 NexBridge 专属话题、NexSub 绑定的合租群/话题）。
   - 匹配前强制执行 `access_policy` 鉴权（`admin_only` / `bound_group` / `allowlist`）；未授权的私人业务请求直接拒绝并记录审计，**绝不降级**到私人联络或公开路由。
6. **精确命令路由匹配**：
   - 仅处理 `/` 开头命令（如群内 `/register`、私聊 `/start`、`/contact`、`/help`），忽略普通群聊闲聊文本（沿用 NexSub 防噪音策略）。
7. **非管理员私聊兜底 → 私人联络入口（NB-D17）**：
   - 条件：`chat.type === 'private'` 且 `actor.tgUserId !== admin_tg_user_id`。
   - 若 `system_settings.contact_enabled === 1` 且访客不在黑名单且未超限流 → 进入 **私人联络模块**（首次发送明确提示“您正在通过 NexBot 联络管理员”，并建立专属联络话题）。
   - 若私人联络已关闭或访客已被拉黑 → 返回简洁拒收提示（黑名单可配置静默丢弃），绝不透出业务信息。
8. **未命中默认行为**：
   - 群组非命令普通消息直接标为 `ignored`；管理员在未绑定业务的私聊默认话题发送消息时回复简短帮助，不做猜测性路由。

### 1.2 出站与外部推送路由

- 外部业务服务通过 `route_key`（如 `nexsub.car.family_4k`、`nexsub.admin.dm`）请求发送。
- 网关校验 `service_key` 对该 `route_key` 的写权限 → 解析当前 `active_bot_id` 对应的 `(chat_id, topic_id)` → 若提供 `logicalMessageKey` 且 `mode === 'upsert'`，查询 `logical_messages` 判断原地编辑或新建 → 写入 `delivery_jobs` 与 `delivery_targets`。

### 1.3 防止消息循环转发与重复执行

1. **Bot 自身消息过滤**：Webhook 层直接忽略 `from.is_bot === true` 的消息，防止机器人自触发。
2. **中继防环**：私人联络中继消息不带触发命令前缀，且仅响应“访客私聊 → 管理员联络话题”与“管理员联络话题 → 访客私聊”两个严格互斥方向。
3. **入站去重**：`inbound_events` 以 `(bot_id, update_id)` 唯一索引防 Telegram 重复推送。
4. **相册去重与防抖**：`inbound_media_groups` 以 `(bot_id, chat_id, topic_id, media_group_id)` 聚合，防抖窗口（默认 1200ms）内更新 `settle_token`，仅最后一个到达的处理协程在窗口结束后一次性触发业务路由。
5. **出站去重**：`delivery_jobs` 以 `(service_key, idempotency_key)` 唯一约束防业务方重试导致的重复建单；回调触发的业务副作用由业务系统自行幂等（如 NexSub `command_receipts`）。

---

## 2. 通信任务状态机（D1 Outbox + 多目标）

### 2.1 `delivery_jobs` 状态转换图

```mermaid
stateDiagram-v2
    [*] --> pending: 业务/模块提交任务(D1落盘)
    pending --> leased: 抢占租约(waitUntil或Cron)
    retry --> leased: 到达next_attempt_at后抢占租约

    leased --> sent: 全部目标sent/skipped
    leased --> partial: 终态收敛(部分目标sent,部分failed)
    leased --> retry: 存在可重试目标且attempts<max
    leased --> unknown: 创建型发送超时/5xx或租约崩溃过期
    leased --> dead: 永久错误或重试耗尽且全失败

    unknown --> retry: 管理员人工核实未发出→触发重试
    unknown --> sent: 管理员人工核实已发出→核销
    unknown --> cancelled: 管理员人工取消

    dead --> retry: 管理员人工重试
    dead --> cancelled: 管理员人工取消
    partial --> retry: 管理员人工重试失败子目标
    pending --> cancelled: 管理员人工取消
    retry --> cancelled: 管理员人工取消
```

### 2.2 合法状态转换规则表

| 当前状态 | 允许目标状态 | 触发条件 |
| --- | --- | --- |
| `pending` | `leased`, `cancelled` | 派发器领取租约 / 管理员取消 |
| `leased` | `sent`, `partial`, `retry`, `unknown`, `dead` | 执行完成或租约超时恢复 |
| `retry` | `leased`, `cancelled` | 到达退避时间 / 管理员取消 |
| `unknown` | `retry`, `sent`, `cancelled` | **严禁自动转换**，仅允许管理员人工核实后操作 |
| `partial` | `retry`, `sent`, `cancelled` | 管理员重试失败子目标或核销 |
| `dead` | `retry`, `cancelled` | 管理员修复配置后人工重试或取消 |
| `sent`, `cancelled` | （终态） | 不允许再变更 |

### 2.3 多目标状态收敛规则（如 NexBridge 的 Memos + 频道）

每个 `delivery_targets` 独立维护状态：`pending / sent / retry / unknown / failed / skipped`。

- 重试同一 `delivery_job` 时，**严格跳过已 `sent` 或 `skipped` 的子目标**，仅重试 `retry` 子目标；若某子目标为 `unknown`，整个任务进入 `unknown` 挂起，等待人工核实。
- 每次执行后按子目标汇总 `delivery_jobs.status`：
  1. 任一子目标为 `unknown` → `unknown`（停止自动重试）。
  2. 任一子目标为 `retry` 且 `job.attempts < max_attempts` → `retry`。
  3. 达到 `max_attempts` 时，将剩余 `retry` 子目标**强制收敛为 `failed`**（修复 NexBridge bundle 状态卡死在 `retrying` 的缺陷）。
  4. 全部子目标为 `sent/skipped` → `sent`；全部为 `failed` → `dead`；部分 `sent` 部分 `failed` → `partial`。

---

## 3. 重试、限流、租约恢复与 `unknown` 保护

1. **退避策略（复用 NexSub `reminders.ts`）**：
   - 默认阶梯退避：`[60, 180, 600, 1800, 3600]` 秒，最大重试 `5` 次。
   - 若 Telegram 返回 `429 Too Many Requests` 且含 `parameters.retry_after`，实际等待时间取 `max(阶梯退避, ceil(retry_after))`。
2. **分布式租约与崩溃恢复（NB-D19）**：
   - 全局调度器使用 `job_leases`（`outbox_dispatch`，TTL 120s）；单任务领取时设置 `lease_until = now + 90s`。
   - `waitUntil` 仅用于降低正常路径延迟，**绝不假定其必然完成**。每轮 Cron 先回收 `status = 'leased' AND lease_until <= now` 的过期任务：
     - 创建型任务（`send` / 首次 `upsert` / `contact_relay` / `multi_target` 创建阶段）→ 恢复为 **`unknown`**（防止崩溃前已送达 Telegram 造成重复发送）。
     - 幂等操作（纯 `edit` / `pin`）→ 恢复为 **`retry`**。
3. **`unknown` 人工处理闭环**：
   - 在管理后台「任务记录」高亮展示 `unknown` 任务及最后错误/目标详情。
   - 管理员核对 Telegram 后，可执行三选一操作：**标记已送达（`resolve -> sent`）**、**确认未送达并重试（`retry`）** 或 **取消（`cancelled`）**，所有操作写入 `audit_events`。
