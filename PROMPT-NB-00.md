# Antigravity 首轮执行提示词

现在开始 NexBot 项目 NB-00：NexSub + NexBridge 双基线专项梳理。

请先阅读当前工作目录下 AGENTS.md、docs/NexBot-DESIGN-DECISIONS.md、docs/NexBridge-REFERENCE.md、docs/NB-00-REVIEW-SPEC.md。以已确认的决策为约束。

NexBot 是个人自用的 Telegram 统一通信网关，不是独立账单系统，也不是通用 n8n 平台。设计基线是实际 NexSub 和 NexBridge，不是从零实现。NexSub 的完整项目应由用户提供路径；NexBridge 参考附件是打包 Worker JS，并非完整工程。若完整 NexBridge 工程可访问，请核实与附件的一致性。没有对应的实际路径时只询问所缺路径，不自动扫描工作区、磁盘或其他项目。

本轮严格只读定向审阅两个迁移基线，允许在 NexBot 新工作区编写专项报告。禁止修改原项目、实现 NexBot 功能、初始化云资源、构建部署、推送、使用生产密钥或注册 Webhook。不得把未验证的事实写成已实现。

重点：
- 两项目现有 Telegram 消息收发、图片组、媒体、交互、权限、回调、同步任务、异常恢复及测试。
- NexSub 的全局 UI 组件和规范复用；不重新设计 UI 框架。
- 明确公共通信能力与原业务责任、数据及授权边界。
- 确认私聊话题、备用机器人手动切换、私人联络的新增需求。
- 形成后续标准接入接口和迁移设计所需的事实、缺口、风险、待决策项。
- 后续构建只通过 Cloudflare Worker Git 集成进行，实际 Worker 构建与运行验证作为验收门禁；本轮不构建。

按 docs/NB-00-REVIEW-SPEC.md 输出 docs/NB-00-REVIEW.md，提交结论及 evidence，明确 READY / READY_WITH_LIMITATIONS / BLOCKED。完成后停止并等待用户批准，不直接进入 NB-01。
