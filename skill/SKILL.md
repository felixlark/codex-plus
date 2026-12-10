---
name: codex-plus
description: "Codex Plus 是 Smart Shadow 受管 Codex 的页面增强源码与可安装 Skill。完整窗口设置、消息时间、Command+T 分屏、项目新任务自动分屏和贪吃蛇都在这里维护。"
---

# Codex Plus

Codex Plus 现在是 Smart Shadow 受管 Codex 页面增强的唯一源码入口，不是独立 App。

Smart Shadow App 只负责启动唯一受管 Codex、提供通用 Skill 加载器，以及「操作 → 重载 Codex Plus」菜单项和设置页同名手动入口。页面内的窗口设置、时间格式、`Command+T`、分屏和 Codex Plus 入口都在本仓维护。

## 安装

```text
./scripts/install-skill
```

安装目标是：

```text
~/.agents/skills/codex-plus
```

安装脚本会先运行 `./scripts/build-skill`，把基础窗口运行时和 Codex Plus 功能运行时合成清单指向的 bundle。

安装完成后，脚本会自动调用 Smart Shadow 的「操作 → 重载 Codex Plus」菜单项，并等待当前版本返回 `已重载`。只有这一步成功，更新才算生效。

## 结构

- `runtime/managed-codex-window.js`：Smart Shadow 设置、收尾检查开关、消息日期时间、`Command+T` 分屏和主管/专员排序。
- `runtime/codex-plus.js`：设置入口复用、项目新任务自动分屏和贪吃蛇。
- `runtime/project-order.js`：Projects 区项目组按待决、进行中、仅有未读、其余排序，同级按最近更新时间；同时覆盖旧侧栏和新版 Projects 表格。
- `runtime/supervisor-relay.js`：提供 `globalThis.__codexPlusSupervisorRelay.deliver(payload)`，在现有受管页面内完成精确身份核对、原生侧栏导航、composer 注入、原生发送、marker 读回和现场恢复。
- `runtime/codex-plus.bundle.js`：由脚本生成，是 Smart Shadow 实际读取的 runtime。

## 更新流程

1. 在本仓修改源码或清单。
2. 运行 `./scripts/test`。
3. 运行 `./scripts/install-skill`；脚本会安装 Skill、自动调用「操作 → 重载 Codex Plus」，并等待 `Codex Plus <版本> 已重载`。

不需要重新构建或安装 Smart Shadow。受管 Codex 重新接入时，Smart Shadow 会自动读取已安装的 Skill。

如果 Smart Shadow 未运行、受管 Codex 页面未就绪、菜单项不可用，或 App 返回清单读取、运行时健康检查错误，发布停在未生效状态并显示实际错误。恢复条件后重跑安装脚本，不把手工点击当作发布完成证据。

## 当前功能

- 复用受管 Codex 左下角已有的 `Smart Shadow 设置` 按钮，不再额外显示第二个增强按钮。
- 在现有设置面板中提供收尾检查、消息时间常显、日期、24 小时制和 `Command+T` 分屏，以及主管优先排序。消息时间优先读取官方逐条起止时间；没有逐条数据时，用当前可见回合的真实宿主时间作标记，不补造消息时间。
- 项目新任务或移动到项目后，页面用官方 `thread/metadata/update` 把项目 ID 写回线程库。启动时已有的项目成员作为基线，不自动批量补历史欠账；无法唯一映射的项目保留 `unknown`。
- Pinned/Unpinned 只保留 Codex 原生侧栏分区的视觉行为；页面不投递项目组任务，不创建、修改或移动 Project，也不创建、恢复或暂停 heartbeat。
- 打开 GitHub Issue 前按标签 ID、webview URL 和已核目标记录查重；唯一目标复用并置前，多个同目标只记录、不自动删除。
- Projects 区默认项目组优先显示待决或未读项目；同等情况按最近更新时间排序，并保留 Pinned、Departments 和自定义分区。点击或键盘打开项目后先延后重排，待收起项目、按 Escape、Tab 移出项目或点击项目外部时再使用最新状态排序；同一次导航把焦点程序化移到正文不会提前释放。重排后会清空原生 `Next/Previous Sidebar Item` 的旧行缓存，菜单和快捷键继续按当前可见顺序导航。
- 打开部门主管任务时，右侧自动展开该部门 GitHub Issue 列表；打开项目主管任务时，按当前任务工作区对应的项目仓库打开 Issue 列表。新标签以创建增量和主 frame 导航事件确认归属，不依赖尚不可读的 webview URL；已有同一目标 Tab 时直接切回，不重复新建。
- 打开专员任务时，优先按当前线程的已登记标题绑定打开唯一主 Issue 详情。绑定明确缺失时，十部门项目按已核实的项目名到规范仓映射选仓库，并核对规范仓确实挂在该项目；Cabinet 这类 ChatGPT-backed 项目还要核对本地项目、provider 项目和线程顺序三项绑定。普通项目只有在原生项目组真实包含当前线程且仓库解析唯一时才打开。没有可信项目组、仓库有歧义或绑定冲突时保持失败关闭。右侧已有会话时只采用主区线程身份，不替换右栏标签或内容。
- 在 Projects 下方显示“贪吃蛇”入口。
- 点击项目行里的“新建任务 / 新聊天”后，等 Codex 真正建立任务，再自动触发 `Command+T` 分屏。

Codex 的空白新任务落地页本身不接受 `Command+T`；因此自动分屏会等首条任务建立后再执行，不会在空白页硬发无效按键。
等待期间，Codex 在切换新任务时产生的内部导航点击不会取消分屏；只有用户在新任务落地前明确切到其它任务才会取消。

后续页面增强在本仓迭代，并保持 `globalThis.__codexPlusSkill.status()` 可读回 `installed` 和 `version`。

## 主管 CDP 投递入口

`deliver(payload)` 的最小参数是：

- `targetThreadID`
- `expectedCWD`
- `expectedRepository`
- `idempotencyKey`
- `title`
- `message`
- `issueURL`

身份必须同时满足：目标 thread ID 精确一致；`thread/read` 的 cwd 与 Git 远端一致；`project/list` 中恰好一个项目登记该主管 ID，项目根和 repository 一致；线程允许直接输入。不按标题、显示名或相似度猜目标。

页面只使用现有受管页面的 DOM 与 app-server bridge。可见 composer 按 `data-codex-composer-root` 的真实尺寸判断，忽略切换时残留的 0×0 旧 composer；文本写入使用同一 composer 的现有控制器。投递顺序是：记录当前选中任务、侧栏展开状态和未发送输入；用原生侧栏进入目标主管；只在目标 composer 为空时注入稳定 marker；优先点击同一 composer 的可见原生 `Send` 按钮；该按钮不可见时调用同一 composer 暴露的原生 `onSubmit`，且要求 `submitReady` 不为 false；不点隐藏按钮；从目标 `data-user-message-bubble` 读回 marker；切回原任务并恢复侧栏与输入。目标 composer 有草稿、DOM 不唯一、发送或读回失败、恢复失败都失败关闭。

稳定 marker 为 `[[codex-plus-supervisor-relay/v1:<sha256>]]`。ledger 只表示页面注入和 marker 读回，不表示主管消费、开工、Project 创建或 heartbeat 已改变。`globalThis.__codexPlusSupervisorRelay.status()` 可读回 runtime 版本、协议和最近一次结果。
