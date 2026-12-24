# NexBot 测试与验收计划（TEST-PLAN）

- 版本：v1.0（NB-01 详细设计）
- 日期：2026-12-24
- 核心原则：本地 Vitest + `@cloudflare/vitest-plugin`（D1 + mock `TelegramTransport`）保障逻辑回归；**真实 Cloudflare Worker 云端构建、部署与实机运行结果作为最终验收依据**（NB-D09），不以模拟结果冒充线上验收。

---

## 1. 测试分层与覆盖矩阵

| 测试类别 | 覆盖目标与关键验证点 | 执行时机 |
| --- | --- | --- |
| **1. 单元测试（Unit）** | `TelegramApiClient` 四态错误分类（`ok/retryable/permanent/unknown`）、429 `retry_after` 退避计算、Token/Bearer 日志脱敏、HTML 安全转义、长文本按行无截断拆分（>4096）、超长图文降级（>950/1024）、AES-GCM 加解密、NexBridge 12 标签多选与 `#标签` 去重拼装 | NB-02 起每阶段必跑 |
| **2. 接口契约测试（Contract）** | `/api/gw/v1/*` 鉴权（缺 Token 401、越权 `routeKey/action` 403）、`Idempotency-Key` 重放与冲突（409）、入站事件标准化与 HMAC 签名校验、3 秒同步回调超时降级应答、未知字段向后兼容 | NB-03、NB-06 |
| **3. D1 集成测试（Integration）** | 4 个迁移脚本按序执行、单活跃主 Bot 部分唯一索引、`(bot_id, update_id)` 去重、`(service_key, logical_message_key, bot_id)` 映射、`job_leases` 互斥抢占、维护模式与 `runtime_epoch` 门禁、短期数据自动清理 | NB-02～NB-07 |
| **4. 任务状态机测试** | 全部合法与非法状态转换（`pending/leased/sent/partial/retry/unknown/dead/cancelled`）、创建型超时/5xx 进入 `unknown` 且禁止自动重试、Cron 租约过期按任务类型分别恢复为 `unknown`（创建型）或 `retry`（幂等编辑）、`unknown` 人工核销（`sent/retry/cancelled`） | NB-02、NB-03 |
| **5. 重复事件与并发测试** | Telegram 同一 `update_id` 并发双投仅消费一次；同一 `callback_query` 并发双击仅触发一次；相册多图并发到达仅由最后 `settle_token` 触发一次；多 Cron/waitUntil 并发竞争 `outbox_dispatch` 租约无重复派发 | NB-03、NB-07 |
| **6. 权限与安全隔离测试** | Webhook 缺失/错误 Secret 返回 503/401（常数时间比对）；私人业务默认拒绝未授权用户；禁止仅凭话题名或用户输入 ID 越权；管理 API 缺失 Cookie 或 `X-CSRF-Token` 拒绝；Webhook 拒绝接受 Web Cookie；任意日志与错误返回不含明文 Token | NB-02、NB-03、NB-04 |
| **7. 图片、相册与长文本测试** | 单图 + 短说明、单图 + 超长说明（自动拆为文本分片 + 回复发图）、2–10 张多图相册防抖聚合、相册 + 超长说明（持久化 `media_message_id` 防重试重发相册）、`file_id` 失效自动回退源二进制重传并刷新缓存 | NB-02、NB-05 |
| **8. 多目标部分失败测试** | Memos 成功 + TG 频道 502（重试时跳过 Memos，绝不重复建笔记）；TG 频道成功 + Memos 401 永久失败（收敛为 `partial`）；重试耗尽强制收敛为 `partial/dead`，绝不卡死在 `retrying`；单目标超时进入 `unknown` 挂起 | NB-03、NB-05 |
| **9. 手动机器人切换与回滚测试** | 切换前 5 项预检阻断未就绪 Bot；切换后新任务走新 Bot、旧待发任务保留原归属；人工迁移旧任务前校验权限与源媒体；`unknown` 任务禁止自动迁移；旧 `standby` Bot 历史按钮有限兼容；一键切回原 Bot 回滚正常 | NB-04、NB-07 |
| **10. 私人联络防越权测试** | 默认开放访客私聊 → 自动建立管理员独立话题 → 文字/图片/文件/语音双向中继；访客尝试发送 `/bind` 或业务命令被严格拦截；全局关闭后拒收；拉黑后拒收/丢弃；超每分钟/每小时限流触发冷却；管理员账号信息零泄露；过期入站正文按周期清理 | NB-03、NB-07 |

---

## 2. 双基线专项验收测试

### 2.1 NexBridge 功能等价验收（NB-05）

在 NB-05 前冻结完整等价用例，覆盖：
1. 纯文本、单图、多图相册（3 张/10 张）、>4096 长文、>1024 长图文 5 类输入。
2. 12 个内置标签多选/取消、防重复 `#标签` 拼装、重复点击同一回调防抖。
3. 公开同步（`PUBLIC` → Memos PUBLIC + 公开频道）与私有存档（`PRIVATE` → Memos PRIVATE + 私有频道）。
4. Memos 与频道分别注入临时故障/永久故障，验证部分失败状态、重试不重复建笔记/不重发相册、结果消息准确回写。
5. 未授权用户发送消息或点击回调按钮被严格拒绝。

### 2.2 NexSub 完整业务回归验收（NB-06，防财务回归红线）

在 NexSub 接入 NexBot 后，必须全量通过以下业务回归（确保财务与账务零退化）：
1. 合租账单批次首次群发（含收款二维码与「我已付款」按钮）、成员付款后原地编辑更新状态、全部结清后自动移除按钮并取消置顶。
2. 成员点击本人按钮（信任模式自动结清 / 审核模式推送管理员私聊确认与驳回按钮）、点击他人按钮被拒、首次未绑定成员认领并由管理员一键绑定确认。
3. **重复回调与幂等验证**：模拟 NexBot 重复投递同一 `pay_bill` / `claim_accept` 回调事件，验证 NexSub `command_receipts` 与 `settlements` 绝不重复记账、余额绝不重复扣减。
4. 定时催款（引用原账单）、平台续费/低余额预警、每日摘要与加密 `.nxbk` 备份文件发送至管理员私聊。
5. `TELEGRAM_GATEWAY_MODE = "direct" <-> "nexbot"` 切换与回滚验证，无双发与漏发。

---

## 3. 实际 Cloudflare Worker 云端验收清单（NB-07 / NB-08）

每轮正式里程碑上线前在真实 Cloudflare 预发/生产环境核验：
- [ ] GitHub `dev` / `main` Commit SHA 与 Cloudflare Workers Builds 实际部署版本完全一致。
- [ ] 云端构建日志无报错，Static Assets 与 Worker 路由（`/api/*`, `/telegram/*`）正确分发。
- [ ] 真实测试 Bot 实机验证：私聊话题创建与收发（SUP-05）、群组/频道消息与置顶、A 方案圆形头像与 16px Favicon 视觉核对。
- [ ] 模拟断网/错误目标触发 `unknown` 与 `dead`，在管理后台完成人工核销与重试闭环。
- [ ] 核对 Cron 实际触发日志、`job_runs` 心跳与 10ms CPU / 50 子请求余量。
