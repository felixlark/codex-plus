# Codex Plus Skill 源码回归

状态：2026-12-01 实施。

## 结论

Codex Plus 继续使用已有的本地项目 `~/Projects/codex-plus` 和 GitHub 仓库
[`felixlark/codex-plus`](https://github.com/felixlark/codex-plus)，不创建重复项目或新仓库。

页面增强的唯一源码位置改回本仓的 `skill/`。Smart Shadow App 只保留：

- 唯一受管 Codex 宿主和窗口启动；
- 从 `~/.agents/skills/codex-plus` 读取 Skill；
- CDP 注入、健康检查和标题栏“重载 Codex Plus”。

## 迁移内容

从 Development 的 Smart Shadow App 迁入：

- `managed-codex-window.js`：设置面板、消息日期时间、`Command+T` 分屏和主管优先排序；
- `codex-plus.js`：设置入口复用、项目新任务自动分屏和贪吃蛇；
- 对应 Node 测试；
- 安装到 `~/.agents/skills/codex-plus` 的清单和说明。

基础窗口运行时和 Codex Plus 功能运行时由 `scripts/build-skill` 合成为单个 bundle，保持当前 Smart Shadow 通用加载器不变。

## 迭代边界

以后新增或修改窗口增强，先改本仓 `skill/runtime/`，运行 `./scripts/test`，再运行
`./scripts/install-skill`，最后在 Smart Shadow 标题栏点击“重载 Codex Plus”。

只有宿主启动、窗口所有权、CDP 加载接口或 App 内展示需要变化时，才修改 Smart Shadow App。纯页面增强不再改 Development 源码，也不要求重装 Smart Shadow。

旧独立 App 的 ASAR 结构测试和窗口所有权测试保留为历史源码，不再进入当前 Skill 的测试门。当前测试只覆盖实际安装的 bundle、窗口设置运行时、Codex Plus 运行时和贪吃蛇。

## 回退

本仓保留迁移前的固定源码和历史。若新 Skill 加载失败，Smart Shadow 会保留或恢复上一有效运行时；需要人工回退时，从本仓上一提交重新运行安装和标题栏重载。

## 安装验收

2026-12-01 已把合并后的 Skill `1.1.0` 安装到 `~/.agents/skills/codex-plus`：

- bundle SHA-256：`fc6bd1deb97b04c14cf45013eee3bf3b51958759e58306700c2aa848d297c876`
- Smart Shadow 标题栏读回：`Codex Plus 1.1.0 已重载`
- 受管 Codex 页面读回：`installed=true`、`version=1.1.0`、`phase=ready`
- 页面只有 1 个设置入口和 1 个贪吃蛇入口
- 设置面板五项完整：常显时间、日期+时间、24 小时制、`Command+T` 分屏、主管优先排序
- 全程仍为 1 个受管 Codex 宿主和 1 个主窗口，没有新建 Side chat

本轮只更新 Skill 和受管页面，没有重新构建或安装 Smart Shadow App。验收时安装版仍为 `2.3.0 / 290`，PID `51433`。
