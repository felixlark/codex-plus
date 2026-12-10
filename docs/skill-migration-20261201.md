# Codex Plus Skill 源码回归

状态：2026-12-01 实施。

2026-12-02 更新：当前安装 Skill 为 `1.2.4`，bundle SHA-256 `e2b9d0f38321d614806539026e9617d6b1f6734b7363d52f1a8d64995585bc94`。打开十部门 `主管｜<部门>` 任务时，右侧自动打开该部门 GitHub Issue 列表，已有同一列表 Tab 时直接切回。此前 `1.2.3` 已加入 [Projects 项目组优先排序](designs/sidebar-project-priority-order.md)，修复项目重排后的 `Next/Previous Sidebar Item` 顺序，以及项目新任务自动分屏被 Codex 内部导航点击取消的问题。下文 `1.1.0` 安装段保留为当时的迁移记录。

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
`./scripts/install-skill`。安装脚本会自动调用 Smart Shadow 的「操作 → 重载 Codex Plus」，
并等待当前清单版本返回 `已重载`；自动重载失败时发布不算完成。

只有宿主启动、窗口所有权、CDP 加载接口或 App 内展示需要变化时，才修改 Smart Shadow App。纯页面增强不再改 Development 源码，也不要求重装 Smart Shadow。

旧独立 App 的 ASAR 结构测试和窗口所有权测试保留为历史源码，不再进入当前 Skill 的测试门。当前测试只覆盖实际安装的 bundle、窗口设置运行时、Codex Plus 运行时和贪吃蛇。

## 回退

本仓保留迁移前的固定源码和历史。若新 Skill 加载失败，Smart Shadow 会保留或恢复上一有效运行时；需要人工回退时，从本仓上一提交重新运行安装和自动重载。

## 安装验收

2026-12-01 已把合并后的 Skill `1.1.0` 安装到 `~/.agents/skills/codex-plus`：

- bundle SHA-256：`fc6bd1deb97b04c14cf45013eee3bf3b51958759e58306700c2aa848d297c876`
- Smart Shadow 标题栏读回：`Codex Plus 1.1.0 已重载`
- 受管 Codex 页面读回：`installed=true`、`version=1.1.0`、`phase=ready`
- 页面只有 1 个设置入口和 1 个贪吃蛇入口
- 设置面板四项完整：时间显示（跟随悬停及四种常显格式）、`Command+T` 分屏、主管优先排序、收尾检查
- 全程仍为 1 个受管 Codex 宿主和 1 个主窗口，没有新建 Side chat

本轮只更新 Skill 和受管页面，没有重新构建或安装 Smart Shadow App。验收时安装版仍为 `2.3.0 / 290`，PID `51433`。

## 自动分屏导航竞争修复（2026-12-02）

受管页面读回 `version=1.2.1`、`phase=ready`。项目新任务的自动分屏状态现在只在新任务落地前响应真实用户的明确导航；Codex 切换任务时产生的内部点击不会再把它记为 `navigation-changed` 并提前取消。

真实验收：

- 从 `codex-plus` 项目新建任务，空白页读回 `pending=true`、`attempts=0`。
- 发出首条仅要求回复 `OK` 的测试消息后，自动分屏只触发一次；页面出现并选中 `Side chat`，最终读回 `lastResult=opened`、`attempts=1`、`elapsedMs=21639`。
- 测试任务已归档，临时 Side chat 已关闭，原任务已恢复；最终 Side chat 数量为 `0`，`Command+T 分屏`等设置保持开启。
- `./scripts/test` 通过；安装 bundle SHA-256 为 `72b7a0a0792fe39f742752fd51dbc0ecb4282570b9aca4b698e86bb56a5788c3`，源码与安装副本一致。

相关原功能案回执：[Development #385](https://github.com/smart-shadow/Development/issues/385#issuecomment-7319558647)。

## 侧栏导航顺序修复（2026-12-02）

Projects 重排只修改页面 DOM 时，原生 `Next/Previous Sidebar Item` 仍会复用上一次遍历的行缓存。`1.2.3` 在项目顺序或 `aria-current` 选中项变化后清空该缓存，下一次导航按当前可见侧栏行重新取项。

- `Tests/project-order.test.mjs` 新增原生导航缓存清理回归；`./scripts/test` 通过 11 项 Python、全部 Node 测试和 88 项无 GUI Swift 测试。
- 安装后标题栏读回 `Codex Plus 1.2.3 已重载`；受管页面读回 `version=1.2.3`、`projectOrder.phase=active`。
- macOS `View` 菜单实际连续执行 3 次 Next 和 3 次 Previous，选中项逐次符合可见顺序并返回原任务；原生导航缓存读回为 `null`。
