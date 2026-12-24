# NexBot 系统架构设计（ARCHITECTURE）

- 版本：v1.0（NB-01 详细设计）
- 日期：2026-12-24
- 权威基线：`docs/NexBot-DESIGN-DECISIONS.md`（v0.4，NB-D01～NB-D20）、`docs/NB-00-REVIEW.md`

---

## 1. 系统定位与总体原则

NexBot 是面向个人自用的 **统一 Telegram 消息网关与任务分发中心**（NB-D01、NB-D12）：

- **单 Worker 内部模块化**：采用单个 Cloudflare Worker 承载 HTTP 管理后台 API、Static Assets 前端 SPA、Telegram Webhook 入口、Cron 调度引擎、通信网关核心与内置 NexBridge 内容同步模块，不引入微服务集群、Redis 或常驻 VPS。
- **通信与业务解耦**：NexBot 集中管理多机器人凭据、Webhook 校验、消息标准化、私聊话题/群组/频道映射、媒体处理、不透明回调路由、私人联络与可靠任务派发；外部业务系统（NexSub、NexPOS、NexVia 等）继续独立部署、独立存储业务数据并独立执行业务授权与幂等校验（NB-D02、NB-D04）。
- **NexBridge 内置独立模块**：NexBridge 迁入 NexBot 作为内部独立业务模块，通过内部适配层调用网关通用能力，不向网关核心泄露标签、公开/私有规则或 Memos 专用逻辑；Memos 服务本体持续独立运行（NB-D15）。
- **优先复用成熟基线**：直接演进复用 NexSub 已验证的 `TelegramApiClient`（四态与 `unknown` 语义）、AES-GCM 凭据加密、D1 Outbox + 租约恢复、Hono HTTP 安全骨架与 Vue 3 原生 CSS UI（NB-D03、NB-D11、NB-D19）。

---

## 2. 技术选型

| 层次 | 选型 | 理由与约束 |
| --- | --- | --- |
| 运行时 | Cloudflare Workers（Single Worker + Static Assets） | 沿用 NexSub 成熟形态，GitHub 集成自动构建部署（NB-D09） |
| 语言与类型 | TypeScript 5.9 + `grammy/types`（仅类型） | 零重型 Bot 框架运行时开销，原生 `fetch` 可控超时与错误分类 |
| Web 框架 | Hono 5 | 复用 NexSub 中间件、错误处理、请求 ID 与路由结构 |
| 主存储 | Cloudflare D1（`nexbot-db`） | 单库事务与 `db.batch()`，承载配置、路由、会话映射、Outbox 与内置 NexBridge 状态 |
| 临时媒体存储（按需） | Cloudflare R2（`nexbot-media`） | 仅用于跨 Bot 源媒体暂存或大附件中转，配合生命周期自动清理，不长期存储聊天记录（NB-D17） |
| 异步可靠派发 | D1 Outbox + `waitUntil` 即时触发 + Cron 兜底恢复 | 第一版复用 NexSub 成熟方案（NB-D19）；Queues 作为后续按需扩展 |
| 管理后台前端 | Vue 3.5 + Vite 8 + 原生 CSS Design Tokens | 复用 NexSub 零外部 UI 库架构，体积小，适配电光蓝青品牌色（NB-D11） |
| 自动化测试 | Vitest 5 + `@cloudflare/vitest-plugin` | 与 NexSub 一致，支持 D1 迁移与模拟 `TelegramTransport` 集成测试 |

---

## 3. 系统总体架构图

```mermaid
flowchart LR
    TG["Telegram Bot API\n(主/备 Bot, 私聊话题/群组/频道)"]
    WebUI["NexBot 管理后台\n(Vue 3 SPA / Static Assets)"]

    subgraph Worker["NexBot Worker (单 Worker 模块化)"]
        direction TB
        Ingress["入站层\nWebhook 验签 / 标准化 / 入站持久化"]
        Router["路由与会话引擎\n话题映射 / 命令 / 回调 Token / 逻辑路由"]
        Contact["私人联络模块\n访客话题映射 / 双向中继 / 限流黑名单"]
        Outbox["通信任务引擎\nD1 Outbox / 多目标状态 / 租约 / 重试"]
        TGClient["统一 Telegram 客户端\n文本 / 相册 / 媒体代理 / 置顶编辑"]
        AdminAPI["管理后台 API\n单管理员认证 / CSRF / 9 菜单接口"]
        SvcAPI["服务接入协议层\nHTTP API & Service Bindings"]
        NexBridge["内置 NexBridge 模块\n相册聚合 / 12 标签 / 公开私有 / Memos 适配"]
    end

    D1[("Cloudflare D1\nnexbot-db")]
    R2[("Cloudflare R2 (按需)\nnexbot-media")]
    NexSub["NexSub Worker\n(独立业务与财务)"]
    Memos["Memos 服务本体\n(独立部署)"]
    Others["NexPOS / NexVia / 第三方"]

    TG <-->|"Webhook / Bot API"| Ingress
    TGClient -->|"Bot API"| TG
    WebUI <-->|"Cookie + CSRF"| AdminAPI
    Ingress --> Router
    Router --> Contact
    Router -->|"内部模块接口"| NexBridge
    Router -->|"Service Binding / HTTP"| SvcAPI
    SvcAPI <-->|"出站推送 / 入站回调"| NexSub
    SvcAPI <-->|"HTTP API"| Others
    NexBridge -->|"出站频道发布"| Outbox
    NexBridge -->|"HTTPS API"| Memos
    Contact --> Outbox
    SvcAPI --> Outbox
    Outbox --> TGClient
    Worker <--> D1
    TGClient -.->|"临时源媒体"| R2
```

---

## 4. 模块划分与内部依赖关系

### 4.1 网关核心层（`core`）

1. **`telegram/`（Bot API 与多机器人层）**：多机器人凭据加解密与身份解析、统一 `TelegramApiClient`（四态错误分类）、Webhook 验签与标准化、`media_group_id` 入站聚合、跨 Bot 媒体缓存与代理下载、全局手动切换预检。
2. **`routing/`（路由与会话映射层）**：逻辑路由键（`route_key`）、私聊话题/群组/频道目标管理、逻辑消息映射（`logical_message_key -> bot/chat/message_ids/pin`，落实 NB-D20）、不透明回调 Token 签发/归属校验与按服务分发。
3. **`outbox/`（任务与调度引擎层）**：D1 Outbox 持久化、`waitUntil` 即时触发、Cron 恢复与租约管理（`job_leases`）、多目标独立子状态机、指数退避与 `retry_after`、创建型 `unknown` 挂起与人工核销、短期日志与媒体清理。
4. **`contact/`（私人联络模块）**：默认开放但可全局关闭的访客入口、访客专属话题创建/映射、文字/图片/文件/语音双向中继、黑名单与基础限流，严格隔离于私人业务路由（NB-D17）。
5. **`services/`（服务接入协议层）**：服务注册与作用域校验、外部 HTTP API 与 Cloudflare Service Bindings 适配、出站推送/编辑/置顶/查询/回调转发协议实现。
6. **`admin/`（管理后台与认证层）**：复用 NexSub 单所有者密码初始化/登录/恢复、会话与 CSRF、9 个一级菜单的管理 API、系统诊断与只读维护模式门禁。

### 4.2 内置业务模块层（`modules/nexbridge`）

- 严格限制依赖方向：**仅允许 `modules/nexbridge` 调用网关核心提供的内部服务接口**（注册路由处理器、提交出站任务、请求临时媒体字节流），**禁止网关核心反向依赖或硬编码 NexBridge 的标签、公开/私有语义或 Memos 字段**。
- NexBridge 模块内部封装：12 个内置标签与多选状态、标签控制键盘构建、公开/私有频道路由映射、Memos 附件上传与笔记创建适配器、同步结果回写。

### 4.3 模块依赖约束（单向无环）

```text
http / cron 入口
  ├── admin ─────────▶ db / telegram / routing / outbox / contact / services
  ├── services ──────▶ db / routing / outbox / telegram
  ├── modules/nexbridge ──▶ (仅通过标准网关接口) routing / outbox / telegram(media) + 独立 memos adapter
  └── telegram(webhook) ──▶ db(inbound_events) ──▶ routing ──▶ { contact | modules/nexbridge | services }
```

---

## 5. 核心消息流向与任务处理流程

1. **入站流（Telegram → NexBot → 业务/模块）**：
   - Telegram 推送至 `POST /telegram/webhook/:botKey` → 校验 `X-Telegram-Bot-Api-Secret-Token`（常数时间比对）→ 验证 `botKey` 有效且存在 → 解析 Update。
   - **重要入站先落盘**：对于命令、按钮回调、待同步内容与私人联络消息，先以 `(bot_id, update_id)` 唯一键写入 `inbound_events` 实现去重与可靠持久化，再返回 HTTP 200 并通过 `ctx.waitUntil` 触发即时路由处理；若 `waitUntil` 中断，Cron 扫描未消费 `inbound_events` 进行兜底恢复（NB-D19）。
   - 相册（`media_group_id`）按防抖窗口聚合后触发单一会话事件；回调查询验证不透明 Token 的归属、过期与防重放后路由至对应业务服务或内置模块。
2. **出站流（业务服务/内置模块 → NexBot → Telegram）**：
   - 业务服务通过 Service Binding 或 HTTP API 提交逻辑路由键（`route_key`）与逻辑消息键（`logical_message_key`）+ 幂等键（`idempotency_key`）。
   - NexBot 校验服务凭据与调用范围 → 解析当前主用机器人与实际 `(chat_id, topic_id)` → 写入 `delivery_jobs` + `delivery_targets`（D1 事务）→ 响应调用方任务 ID → `waitUntil` 即时触发 Outbox 派发（Cron 兜底重试与租约恢复）。
   - 若为原地编辑（已存在同 Bot 的 `logical_message_key` 映射），直接调用编辑并更新分片/置顶状态；若目标为首次发送且遇超时/5xx，标为 `unknown` 等待人工核实，严禁自动重复创建发送。

---

## 6. 建议的源码目录结构

```text
nexbot/
├── wrangler.jsonc
├── package.json
├── vite.config.ts
├── vitest.config.ts
├── migrations/
│   ├── 0001_core_installation_auth.sql
│   ├── 0002_bots_chats_routes.sql
│   ├── 0003_outbox_inbound_media_contact.sql
│   └── 0004_module_nexbridge.sql
├── src/
│   ├── shared/                 # 前后端共享类型与错误码
│   ├── domain/                 # 纯函数领域逻辑（密码、模板转义、长文本拆分、退避算法）
│   ├── worker/
│   │   ├── index.ts            # Worker fetch / scheduled 入口
│   │   ├── env.ts              # WorkerBindings 定义与运行时配置
│   │   ├── db/                 # D1 数据访问层（按领域分文件）
│   │   ├── telegram/           # Bot API 客户端、Webhook 验签、媒体代理、切换预检
│   │   ├── routing/            # 路由引擎、会话话题、逻辑消息映射、回调 Token
│   │   ├── outbox/             # Outbox 引擎、租约、Cron 恢复、多目标状态机
│   │   ├── contact/            # 私人联络双向中继、黑名单与限流
│   │   ├── services/           # 外部服务协议（HTTP / Service Binding）
│   │   ├── admin/              # 后台认证、9 菜单管理 API、诊断
│   │   └── modules/
│   │       └── nexbridge/      # 内置独立 NexBridge 模块（tags, memos, handler, store）
│   └── web/                    # Vue 3 管理后台（复用 NexSub UI 基线）
│       ├── main.ts
│       ├── App.vue
│       ├── style.css
│       ├── api/
│       ├── components/
│       └── views/              # 9 个菜单对应视图 + AuthGateView
└── tests/
    ├── unit/
    └── integration/
```

---

## 7. 异常隔离与安全边界

- **单点故障隔离**：任一外部业务服务（如 NexSub、Memos）超时或 5xx 仅影响其自身任务/回调目标状态，不阻塞 Webhook 响应，不影响其他业务路由或私人联络。
- **最小信任与默认拒绝**：
  - 所有管理 API 需单管理员 Cookie 会话 + `X-CSRF-Token`；Webhook 严禁接受 Web Cookie。
  - 所有私人业务路由默认拒绝未授权用户（仅允许已绑定管理员或路由显式授权的群组/白名单）；访客通过私人联络进入时仅能命中联络中继，绝不可路由至业务话题或管理命令（NB-D17）。
  - 禁止仅凭话题名称、用户自报 ID 或命令菜单可见性判定权限。
- **凭据隔离**：Bot Token 与 Webhook Secret 经独立 Secret `NEXBOT_CREDENTIALS_KEY`（AES-GCM）加密存库，绝不通过 API 下发给外部业务服务，绝不写入日志或前端响应；业务服务接入密钥仅存 SHA-256 哈希。
- **业务副作用防护**：NexBot 绝不执行付款确认、余额扣减或业务数据修改；外部业务服务必须保留自身业务幂等键（如 NexSub `command_receipts`）。
