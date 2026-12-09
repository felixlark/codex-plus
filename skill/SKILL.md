---
name: codex-plus
description: "Codex Plus 是 Smart Shadow 受管 Codex 的页面增强源码与可安装 Skill。完整窗口设置、消息时间、Command+T 分屏、项目新任务自动分屏和贪吃蛇都在这里维护。"
---

# Codex Plus

Codex Plus 现在是 Smart Shadow 受管 Codex 页面增强的唯一源码入口，不是独立 App。

Smart Shadow App 只负责启动唯一受管 Codex、提供通用 Skill 加载器和标题栏“重载 Codex Plus”。页面内的窗口设置、时间格式、`Command+T`、分屏和 Codex Plus 入口都在本仓维护。

## 安装

```text
./scripts/install-skill
```

安装目标是：

```text
~/.agents/skills/codex-plus
```

安装脚本会先运行 `./scripts/build-skill`，把基础窗口运行时和 Codex Plus 功能运行时合成清单指向的 bundle。

安装完成后，脚本会自动点击 Smart Shadow 主窗口的“重载 Codex Plus”，并等待当前版本返回 `已重载`。只有这一步成功，更新才算生效。

## 结构

- `runtime/managed-codex-window.js`：Smart Shadow 设置、收尾检查开关、消息日期时间、`Command+T` 分屏和主管/专员排序。
- `runtime/codex-plus.js`：设置入口复用、项目新任务自动分屏和贪吃蛇。
- `runtime/project-order.js`：Projects 区项目组按待决、进行中、仅有未读、其余排序，同级按最近更新时间；同时覆盖旧侧栏和新版 Projects 表格。
- `runtime/pin-project-board.js`：观察项目组主管进入或离开 Pinned 区，按项目组 metadata 的精确主管 thread ID 生成结构化任务，并通过受管页面 app-server 投递；不持有 GitHub token，不直接改 automation 文件。
- `runtime/codex-plus.bundle.js`：由脚本生成，是 Smart Shadow 实际读取的 runtime。

## 更新流程

1. 在本仓修改源码或清单。
2. 运行 `./scripts/test`。
3. 运行 `./scripts/install-skill`；脚本会安装 Skill、自动点击“重载 Codex Plus”，并等待 `Codex Plus <版本> 已重载`。

不需要重新构建或安装 Smart Shadow。受管 Codex 重新接入时，Smart Shadow 会自动读取已安装的 Skill。

如果 Smart Shadow 未运行、受管 Codex 页面未就绪，或 App 返回清单读取、运行时健康检查错误，发布停在未生效状态并显示实际错误。恢复条件后重跑安装脚本，不把手工点击当作发布完成证据。

## 当前功能

- 复用受管 Codex 左下角已有的 `Smart Shadow 设置` 按钮，不再额外显示第二个增强按钮。
- 在现有设置面板中提供收尾检查、消息时间常显、日期、24 小时制和 `Command+T` 分屏，以及主管优先排序。消息时间优先读取官方逐条起止时间；没有逐条数据时，用当前可见回合的真实宿主时间作标记，不补造消息时间。
- 打开 GitHub Issue 前按标签 ID、webview URL 和已核目标记录查重；唯一目标复用并置前，多个同目标只记录、不自动删除。
- Projects 区默认项目组优先显示待决或未读项目；同等情况按最近更新时间排序，并保留 Pinned、Departments 和自定义分区。点击或键盘打开项目后先延后重排，待收起项目、按 Escape、Tab 移出项目或点击项目外部时再使用最新状态排序；同一次导航把焦点程序化移到正文不会提前释放。重排后会清空原生 `Next/Previous Sidebar Item` 的旧行缓存，菜单和快捷键继续按当前可见顺序导航。
- 打开部门主管任务时，右侧自动展开该部门 GitHub Issue 列表；打开项目主管任务时，按当前任务工作区对应的项目仓库打开 Issue 列表。新标签以创建增量和主 frame 导航事件确认归属，不依赖尚不可读的 webview URL；已有同一目标 Tab 时直接切回，不重复新建。
- 打开已登记标题绑定的专员任务时，按当前线程读取本机绑定并打开唯一主 Issue 详情；右侧已有会话时只采用主区线程身份，不替换右栏标签或内容。标题中的编号、未注册绑定、绑定标题不一致或同号跨仓都不会被猜成目标。读取复用 Codex 页面现有 app-server 文件接口；不可用时保持原行为。
- 在 Projects 下方显示“贪吃蛇”入口。
- 点击项目行里的“新建任务 / 新聊天”后，等 Codex 真正建立任务，再自动触发 `Command+T` 分屏。
- 项目组主管进入 Pinned 区后，按项目组登记 metadata 的 `codex_plus_supervisor_thread_id` 找到唯一主管任务，生成 `codex-plus.project-pin-board/v1` 结构化任务并投递；支持 Pin / Unpin、多窗口并集、重复 Pin/重载幂等和 `manual_hold` fail closed。页面只记录投递 receipt，不把投递写成 Project、Issue、heartbeat 或列已创建。

Codex 的空白新任务落地页本身不接受 `Command+T`；因此自动分屏会等首条任务建立后再执行，不会在空白页硬发无效按键。
等待期间，Codex 在切换新任务时产生的内部导航点击不会取消分屏；只有用户在新任务落地前明确切到其它任务才会取消。

后续页面增强在本仓迭代，并保持 `globalThis.__codexPlusSkill.status()` 可读回 `installed` 和 `version`。

## Pinned 项目组登记

项目组登记复用 Codex `project/list` / `project/read` 的 project metadata，不新增第二份项目登记表。启用 Pin 自动任务前，项目 metadata 必须有：

- `codex_plus_supervisor_thread_id`
- `codex_plus_repository`
- `codex_plus_github_project`（空字符串表示确认尚无 Project）
- `codex_plus_heartbeat_automation_id`
- `codex_plus_manual_hold`（`true` / `false` / `unknown`；缺失按 `unknown`）
- 当 `manual_hold=true` 时，还必须有 `codex_plus_manual_hold_reason`、`codex_plus_manual_hold_at`、`codex_plus_manual_hold_actor`

页面按精确 thread ID、项目根、Git 远端和唯一登记匹配；缺字段、重复主管、project 引用非法、线程身份不符或 Pinned 观察不完整时保持 `waiting-for-registry` / `registry-incomplete` / `observation-unknown`，不注入、不猜、不恢复 heartbeat。

`globalThis.__codexPlusPinProjectBoard.status()` 可读回版本、协议、当前窗口、项目观察和投递 receipt；`refresh({force:true})` 只用于显式重试，仍沿用同一事实版本和幂等键。
