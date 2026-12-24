# NexBot 开发交接包 v0.3

更新时间：2026-12-24

## 使用方法

1. 在 WSL Linux 文件系统中自行选定 NexBot 工作目录；将本包解压至该目录。
2. 确保 Antigravity 可访问本机 NexSub 完整仓库及（若有）NexBridge 完整仓库；由用户提供准确路径，不自动扫描磁盘和其他项目。
3. 首次只执行 NB-00 定向专项梳理。将 `PROMPT-NB-00.md` 内容交给 Antigravity。
4. 提交 NB-00 报告给用户和设计方审核，等待明确批准进入 NB-01；不直接初始化生产项目或改动原项目。
5. 正式开发按已确认设计决策和后续评审通过的详细设计实施。

## 文件索引

- `AGENTS.md`：AI 开发执行约束（作为新仓库根目录的指导文件）。
- `docs/NexBot-DESIGN-DECISIONS.md`：当前总体设计与决策记录 v0.3。
- `docs/NexBridge-REFERENCE.md`：参考附件识别、功能与迁移风险。
- `docs/NB-00-REVIEW-SPEC.md`：双基线专项梳理的输出格式和验收门禁。
- `PROMPT-NB-00.md`：首次执行提示词。
- `references/nexbridge-worker.bundle.js`：用户提交的原始打包 JS，未修改。
- `assets/nexbot-logo.svg`：已确认 A 方案标识源文件。
- `assets/NexBot.png`：1024×1024 RGBA 标识。
- `assets/favicon-16.png`：16×16 缩略图。

本包不包含 NexSub 源码、NexBridge 完整工程、配置密钥或生产数据。参考 JS 不应直接作为新项目源文件或未经核实地发布；如需将参考文件提交公共仓库，须先确认权限、敏感信息及用途。当前未对任何业务仓库执行扫描、修改或构建。
