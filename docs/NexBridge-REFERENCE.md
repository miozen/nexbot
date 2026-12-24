# NexBridge 参考附件说明

## 来源及范围

用户提供的 “粘贴的文本 (1)(4).txt”，原样保存在 references/nexbridge-worker.bundle.js。
SHA-256: 7008caf1145c1d6584e39bb6fc3b511008005229370211f48c71c133b43ab627。

757 行、32 KiB 左右，含 bundler 辅助函数、原模块路径注释和 sourceMappingURL；它是打包后 Worker JavaScript，未见独立 src 文件、source map、Git 提交号、wrangler 配置、SQL migration 或测试。不能证明其对应当前生产版本。本次仅定向阅读附件，未执行代码或访问线上系统。附件作私有参考；不能等同完整开发仓库。常见明文 token 模式简查未命中，不代表全面秘密审计。

## 实际代码能力定位

| 文件标记 / 参考行 | 已观察能力 | 迁移建议 |
| --- | --- | --- |
| src/lib/errors.js，4–26 | API 错误与可重试状态分类 | 评估提取通用错误模型 |
| src/lib/tags.js，27–109 | 12 个内置标签、多选、标签内容组合 | 属于 NexBridge 笔记发布语义，不硬编码至通用网关 |
| src/adapters/telegram.js，110–268 | 调用 Bot API、回调确认、消息编辑、文件获取、长文本拆分、图片/相册及频道发布 | 抽取/复用通信能力；控制键盘内容保持业务可配置 |
| src/lib/logger.js，269–281 | 结构化日志和错误处理 | 评估脱敏、日志保留 |
| src/repositories/store.js，282–398 | D1 会话、媒体、有序读取、按钮回调去重、同步任务和分目标状态 | 依据真实 schema 设计新网关通信状态；不能盲目复制表 |
| src/handlers/webhook.js，399–568 | 用户白名单、文字/图片/相册暂存、标签交互、公开/私有任务生成、队列入列 | 通用入站标准化、话题路由、回调归属；领域规则归属在 NB-00 确认 |
| src/adapters/memos.js，569–633 | Telegram 图片下载、Memos 附件与笔记创建、visibility | 保留 Memos 业务适配并确定接口所有者，不复制 Memos 数据 |
| src/handlers/queue.js，634–704 | 队列消费、两目标独立状态、有限重试、结果消息 | 评估复用任务机制，完善重复发送及结果不明确处理 |
| src/index.js，705–757 | fetch/queue 入口、Webhook 校验、健康端点 | 设计独立机器人身份与安全入口 |

## 当前可识别配置（仅变量名，无密钥）

TELEGRAM_TOKEN、TELEGRAM_WEBHOOK_SECRET、SECRET_PATH、ADMIN_HEALTH_SECRET、ALLOWED_USER_IDS、MEMOS_TOKEN、MEMOS_BASE_URL、CHANNEL_ID_PUBLIC、CHANNEL_ID_PRIVATE、MEDIA_GROUP_SETTLE_MS、DEPLOY_VERSION、DB、SYNC_QUEUE。实际部署变量、数据表约束与环境尚待核实。

## 待验证风险（不替代完整源码审查）

- ALLOWED_USER_IDS 未配置时 allowed() 返回 true；新网关私人操作必须默认拒绝，不能原样继承此行为。
- Webhook header 校验仅在 secret 存在时执行；确认新网关的安全配置缺失时行为。
- sessionId 由 media_group_id 或 single_ + message_id 构成；在多机器人、多 chat 和 topic 场景应检查唯一性、所有者、回调归属及过期。
- sessionID/按钮回调与用户/会话绑定检查、并发标签修改、过期检查需要基于真实表结构验证。
- D1 创建 job 后再发送队列，失败时可能有孤立任务；评估可靠投递、恢复和去重。
- Queue 重试达到上限后任务状态收敛、并发消费、已发送媒体或长文本中途失败、外部发送成功但本地记录失败的处理需要验证。
- 当前 Webhook 先返回 OK 并 waitUntil 执行，需验证重要入站事件落盘、重复事件和异常恢复。
- 当前媒体仅明确覆盖 photo；不是视频/语音/文件全类型支持的证据。跨 bot file_id 不可直接继承，按实际媒体处理路径解决。
- Memos API 及 Cloudflare Queue 的当前能力与限制需要在正式技术方案中用官方文档核实。

以上为基于附件的候选风险和测试要求，不是对线上服务存在故障的断言；NB-00 不应擅自整改或发布。
