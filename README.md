# Codex Plus

Codex Plus 是 Smart Shadow 受管 Codex 的页面增强源码与可安装 Skill。

当前入口：

- Skill 源码：`skill/`
- 安装：`./scripts/install-skill`
- 测试：`./scripts/test`
- 安装位置：`~/.agents/skills/codex-plus`

Smart Shadow App 只负责唯一受管 Codex 宿主、CDP 注入和标题栏“重载 Codex Plus”。日期时间、`Command+T` 分屏、设置面板、项目新任务自动分屏、贪吃蛇等页面功能在本仓迭代，更新 Skill 后不需要重装 App。

[Skill 源码回归迁移](docs/skill-migration-20261201.md)

[公开源码身份与显式兼容输入](docs/compatibility-input.md)

旧独立 App、iOS 客户端和历史迁移记录保留在源码与 `docs/` 中，不再作为当前运行入口。
