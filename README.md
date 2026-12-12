# Codex Plus

Codex Plus 是 Smart Shadow 受管 Codex 的页面增强源码与可安装 Skill。

当前入口：

- Skill 源码：`skill/`
- 安装并自动重载：`./scripts/install-skill`
- 测试：`./scripts/test`
- 安装位置：`~/.agents/skills/codex-plus`

Smart Shadow App 只负责唯一受管 Codex 宿主、CDP 注入，以及「操作 → 重载 Codex Plus」菜单项和设置页同名手动入口。日期时间、`Command+T` 分屏、设置面板、主管/专员 GitHub Issue 导航、Projects 区待决/未读优先排序、通用主管 CDP 投递、项目新任务自动分屏和窗口角色标识等页面功能在本仓迭代，更新 Skill 后不需要重装 App。

1.7.1 已移除两套自动 heartbeat 生命周期：Pinned/Unpinned 只保留 Codex 原生侧栏的视觉分区，不再投递项目组任务；新项目也不会被自动建立主管任务或 heartbeat。既有 Project、线程、heartbeat、Issue、评论和浏览器内历史数据都不删除；通用投递入口继续只服务显式的手动 A2A 调用。

通用投递入口是 `globalThis.__codexPlusSupervisorRelay.deliver(payload)`：它在现有受管页面内核对精确主管身份，保存并恢复当前任务／侧栏／未发送输入，只在目标 composer 为空时注入带 marker 的任务，经原生发送按钮提交并从正文读回同一 marker。该路径不启动 F Server、helper daemon、代理或第二 app-server，也不调用 `thread/queue/add`、`thread/resume` 或 `turn/start`。

消息时间优先使用 Codex 官方逐条起止时间；长回合没有可见原生时间时，显示真实回合时间的可见标记，不生成假时间。项目新任务或移动到项目后，页面用官方 `thread/metadata/update` 把项目 ID 写回线程库；启动时已有的项目成员作为基线，不自动批量补历史欠账，无法唯一映射的项目保留 `unknown`。GitHub Issue 导航先按稳定标签身份和 webview URL 查找唯一目标，已有标签直接复用，多个同目标只记录、不自动清理。专员缺少标题绑定时，只有十部门规范和当前线程的项目归属都核实一致，或普通项目组能确认唯一仓库，才按仓库和标题编号打开详情。

`install-skill` 安装后会自动调用「操作 → 重载 Codex Plus」菜单项，并等到 Smart Shadow 返回 `Codex Plus <版本> 已重载`。Smart Shadow 未运行、受管 Codex 页面未就绪、菜单项不可用或重载失败时，命令会报错，不能把仅安装成功当作已经生效。

[Skill 源码回归迁移](docs/skill-migration-20261201.md)

[公开源码身份与显式兼容输入](docs/compatibility-input.md)

旧独立 App、iOS 客户端和历史迁移记录保留在源码与 `docs/` 中，不再作为当前运行入口。
