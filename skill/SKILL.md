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
- `runtime/pin-project-board.js`：观察项目组主管进入或离开 Pinned 区，按项目组 metadata 的精确主管 thread ID 生成结构化任务，并调用上述统一投递入口；不持有 GitHub token，不直接改 automation 文件。
- `runtime/supervisor-bootstrap.js`：观察 `project/list` 的新项目，读取 Cabinet `origin/main:TEAM.md` 的机读合同，按合同创建唯一主管任务、绑定 heartbeat，并写回项目 metadata；源码不保存第二份模板、频率或职责。
- `runtime/codex-plus.bundle.js`：由脚本生成，是 Smart Shadow 实际读取的 runtime。

## 更新流程

1. 在本仓修改源码或清单。
2. 运行 `./scripts/test`。
3. 运行 `./scripts/install-skill`；脚本会安装 Skill、自动调用「操作 → 重载 Codex Plus」，并等待 `Codex Plus <版本> 已重载`。

不需要重新构建或安装 Smart Shadow。受管 Codex 重新接入时，Smart Shadow 会自动读取已安装的 Skill。

如果 Smart Shadow 未运行、受管 Codex 页面未就绪、菜单项不可用，或 App 返回清单读取、运行时健康检查错误，发布停在未生效状态并显示实际错误。恢复条件后重跑安装脚本，不把手工点击当作发布完成证据。

## 当前功能

- 复用受管 Codex 左下角已有的 `Smart Shadow 设置` 按钮，不再额外显示第二个增强按钮。
- 在现有设置面板中提供收尾检查、统一的时间显示选择器、`Command+T` 分屏和主管优先排序。时间显示支持跟随悬停、仅时间或日期+时间，以及 24/12 小时制五种组合。消息时间优先读取官方逐条起止时间；没有逐条数据时，用当前可见回合的真实宿主时间作标记，不补造消息时间。
- 项目新任务或移动到项目后，页面用官方 `thread/metadata/update` 把项目 ID 写回线程库。启动时已有的项目成员作为基线，不自动批量补历史欠账；无法唯一映射的项目保留 `unknown`。
- 项目首次出现在 Codex `project/list` 后，页面读取 Cabinet 当前 `main` 的 `TEAM.md` 机读合同，按合同创建唯一 `主管｜<项目>` 顶层任务和 heartbeat，并写回主管线程、repository、automation、策略 commit/blob/hash 和 bootstrap 状态。首次采用只把已有项目记为基线；项目级 Web Lock、metadata、线程标题/cwd 和 automation target 共同保证重载、多窗口和部分失败不重复创建。
- 任务标题、heartbeat 名称/频率、模型/档位和任务提示全部来自 Cabinet 的机读合同。合同缺失、不唯一、JSON/schema 无效、占位符未知、线程或 automation 身份冲突时失败关闭；线程、heartbeat、metadata 和首轮提示分别读回，不把“已创建”写成主管已消费或业务已验收。
- 打开 GitHub Issue 前按标签 ID、webview URL 和已核目标记录查重；唯一目标复用并置前，多个同目标只记录、不自动删除。
- Projects 区默认项目组优先显示待决或未读项目；同等情况按最近更新时间排序，并保留 Pinned、Departments 和自定义分区。点击或键盘打开项目后先延后重排，待收起项目、按 Escape、Tab 移出项目或点击项目外部时再使用最新状态排序；同一次导航把焦点程序化移到正文不会提前释放。重排后会清空原生 `Next/Previous Sidebar Item` 的旧行缓存，菜单和快捷键继续按当前可见顺序导航。
- 打开部门主管任务时，右侧自动展开该部门 GitHub Issue 列表；打开项目主管任务时，按当前任务工作区对应的项目仓库打开 Issue 列表。新标签以创建增量和主 frame 导航事件确认归属，不依赖尚不可读的 webview URL；已有同一目标 Tab 时直接切回，不重复新建。
- 打开专员任务时，优先按当前线程的已登记标题绑定打开唯一主 Issue 详情。绑定明确缺失时，十部门项目按已核实的项目名到规范仓映射选仓库，并核对规范仓确实挂在该项目；Cabinet 这类 ChatGPT-backed 项目还要核对本地项目、provider 项目和线程顺序三项绑定。普通项目只有在原生项目组真实包含当前线程且仓库解析唯一时才打开。没有可信项目组、仓库有歧义或绑定冲突时保持失败关闭。右侧已有会话时只采用主区线程身份，不替换右栏标签或内容。
- 在 Projects 下方显示“贪吃蛇”入口。
- 点击项目行里的“新建任务 / 新聊天”后，等 Codex 真正建立任务，再自动触发 `Command+T` 分屏。
- 项目组主管进入 Pinned 区后，按项目组登记 metadata 的 `codex_plus_supervisor_thread_id` 找到唯一主管任务，生成 `codex-plus.project-pin-board/v1` 结构化任务并通过统一 CDP/UI 入口投递；支持 Pin / Unpin、多窗口并集、重复 Pin/重载幂等，以及从真实 Pinned 区读取分母的一次性批次 `startBatch({batchID, issueURL})`。页面只记录注入与 marker 读回 receipt，不把投递写成 Project、Issue、heartbeat 或列已创建。

Codex 的空白新任务落地页本身不接受 `Command+T`；因此自动分屏会等首条任务建立后再执行，不会在空白页硬发无效按键。
等待期间，Codex 在切换新任务时产生的内部导航点击不会取消分屏；只有用户在新任务落地前明确切到其它任务才会取消。

后续页面增强在本仓迭代，并保持 `globalThis.__codexPlusSkill.status()` 可读回 `installed` 和 `version`。

## Pinned 项目组登记

项目组登记复用 Codex `project/list` / `project/read` 的 project metadata，不新增第二份项目登记表。启用 Pin 自动任务前，项目 metadata 必须有：

- `codex_plus_supervisor_thread_id`
- `codex_plus_repository`
- `codex_plus_github_project`（空字符串表示确认尚无 Project；已有引用格式 `owner#number`）
- `codex_plus_github_project_owner`（`codex_plus_github_project` 为空时必填）
- `codex_plus_registry_source`
- `codex_plus_heartbeat_automation_id`，或在尚无 automation 时提供 `codex_plus_heartbeat_rrule`（`FREQ=` 开头）
- `codex_plus_manual_hold`（`true` / `false` / `unknown`；缺失按 `unknown`）
- 当 `manual_hold=true` 时，还必须有 `codex_plus_manual_hold_reason`、`codex_plus_manual_hold_at`、`codex_plus_manual_hold_actor`
- `codex_plus_project_issue` 可选；提供时必须是 `codex_plus_repository` 下的 Issue URL

页面按精确 thread ID、项目根和 Git 远端核对线程，并要求 `projectGroupID`、主管 thread ID、repository、heartbeat automation ID 和 Project 引用分别唯一。缺字段、重复身份、project/issue 引用非法、线程身份不符、API 失败或 Pinned 观察不完整时保持 `waiting-for-registry` / `registry-incomplete` / `identity-mismatch` / `observation-unknown`，不注入、不猜、不恢复 heartbeat。`canAcceptDirectInput` 不是 `true` 时拒绝，不能通过服务端加载绕过页面准入。

多窗口记录按 `codex-plus.pin-board.v1.window.<projectGroupID>:<windowId>` 分键写入，避免整对象读改写互相覆盖。每个运行本 runtime 的受管页面每 5 秒写一次观察，15 秒未更新即过期；离窗、重载、`thread/read` 失败或身份不符写 `pinned=null` 和对应证据，不伪造 Unpin。正常离场记录在 15 秒内仍阻断暂停，过期后可判定为已离场；崩溃留下的非离场过期记录继续使 coverage 保持 partial。决定暂停前，页面通过 `BroadcastChannel` 向所有已知 runtime 窗口发出带 `requestId` 的新鲜观察请求；任一有项目记录的窗口不回复、身份不符或返回 unknown，就不暂停。仅当所有已登记且存活的 runtime 窗口明确 Unpin 才允许暂停。没有官方窗口枚举入口时，coverage 的 `scope=registered-runtime-windows` 只代表已加载本 runtime 的窗口，不能外推为操作系统全部窗口；注入任务同时带 `coverageScope`。项目级 Web Lock 串行化同一 action 的 ledger 读写和投递，锁不可用时 fail closed。

`manual_hold` 只从上述项目 metadata 读取，页面不写这个字段。`manual_hold` 不再作为投递前置门禁：`true` 和 `unknown` 都会投递单轮任务，但都不恢复或创建 heartbeat；`true` 可以核回 PAUSED，`unknown` 保持原状并在任务里报告。Unpin 可以请求 PAUSED，但不得写、清或覆盖 `manual_hold`。缺字段、身份重复或 Project 归属不唯一仍按身份错误 fail closed。

`heartbeat.createAllowed` 仅在 Pin、`manual_hold=false` 且没有既有 automation ID 时为 `true`。其他情况，包括 Unpin，任务都不得创建 heartbeat。Pin 的 `requestedDesiredState` 只表示 heartbeat 期望状态，`boardDesiredState` 只表示 Project 处理方式。

Unpin 是 heartbeat-only 任务：只允许把已登记的唯一 heartbeat 从 ACTIVE 改为 PAUSED；已 PAUSED 时幂等 no-op。Unpin 任务不携带 `githubProject`、`projectIssue`、`registryWriteback`、`execution` 或 `boardDesiredState`，并明确 `preserve.projectWrites=NONE`。不得创建、删除、归档、修改、移动或重建 Project，也不得改五列、fields、views、workflow、automation、Items/cards、原 Issue 或评论。保留 heartbeat ID、target、rrule、prompt 和历史，且不写、不清、不覆盖 `manual_hold`。

主管任务负责创建或复用唯一项目 Issue，并按项目规则直接执行或只创建一个专员。Project、项目 Issue 和新建 heartbeat 确认后，主管用官方项目组 metadata 入口写回 `codex_plus_github_project`、`codex_plus_project_issue` 和 `codex_plus_heartbeat_automation_id` 并读回；页面只读登记，不代替写回。

Pin/Unpin 幂等键按生命周期代次生成。当前转移保存在 `codex-plus.pin-board.v2.state.<projectGroupID>`，含 `generation`、`transitionID`、`factRevision`、`key`、完整 `message`/`task` 和最近 20 条 `history`；键为 `cp-pin-v2:<sha256(projectGroupID, supervisorThreadID, action, generation, factRevision)>`。同一 action 与同一 `factRevision` 在刷新、重载、重复观察和失败重试时复用同一记录、原 key 和原正文，不重新生成 `observedAt`；只有 action 或事实版本变化才递增 generation 并生成新 key。`pin → unpin → pin → unpin` 应得到四个互不冲突的 key。旧 `codex-plus.pin-board.v1.dispatch.<projectGroupID>` 只读保留：已送达且 factRevision 匹配的 v1 记录直接采纳为 generation 1 且不重发；`queue`／`turn` 或未知旧回执继续 `unknown(legacy_delivery_unverified)`；v1 `idempotency_conflict` 原样保留为 generation 1 的失败历史，新任务从 generation 2 起使用 v2 key。v1 记录和 relay ledger 都不覆盖、不删除、不改写成成功。

批次状态保存在 `codex-plus.pin-board.batch.v1.<batchID>`，包含批次分母快照、逐目标身份证据、目标 key、relay receipt、消费检查和最近状态。批次 key 由调用方显式传入并在重载后复用；目标 key 为 `cp-pin-batch-v1:<sha256(batchID, targetThreadID, projectGroupID, repository)>`。同一批次重复刷新、重载、断线恢复、延迟投递和重入都复用原目标 key，不重发；新批次必须显式使用新 `batchID`。分母从真实安装版 Pinned section 读取，逐目标用 `thread/read` 和 `project/list` 核 supervisor thread ID、projectGroupID、repository、cwd、主管标题、顶层来源和唯一 writer；标题不参与身份识别，重复 Project 根或重复主管 fail closed。投递后通过 `thread/turns/list` 回读 marker 所在 turn，区分 `started`、`completed`、`unknown`，不把 marker 读回写成主管已消费或业务已验收。

投递统一调用 `globalThis.__codexPlusSupervisorRelay.deliver(payload)`；Pin 和批次都不按 active/idle 分支，也不调用 `thread/queue/add`、`thread/resume` 或 `turn/start`。投递先用本地 ledger 记 `sending`，再从目标正文的 `data-user-message-bubble` 读回同一 marker。只有 marker 与恢复原现场都成功时返回 `delivered`；发送或读回不唯一、页面重载、CDP 桥不可用和恢复失败保留 `unknown`。同一 `idempotencyKey` 重放只返回已存结果，不重复注入。结果回写 ledger 失败时不把内存成功当持久回执。`globalThis.__codexPlusPinProjectBoard.status()` 可读回版本、协议、当前窗口、项目观察、coverage、peer channel、批次状态和投递 receipt；`startBatch()` 返回本次批次的分母、逐目标阶段和消费检查结果。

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

## 项目组主管自动建立

`globalThis.__codexPlusSupervisorBootstrap.status()` 可读回版本、基线、待办项目、最近策略版本、最近结果和逐项目阶段。`scan()` 可立即重扫，`retry(projectId)` 可把指定项目的失败重试提前到下一次扫描。

项目创建后使用官方 `thread/start`、`thread/name/set`、`thread/metadata/update`、`thread/settings/update`、`mcpServer/tool/call`（`automation_update`）和 `turn/start`。生成的 metadata 至少包括：

- `codex_plus_supervisor_thread_id`
- `codex_plus_repository`
- `codex_plus_heartbeat_automation_id`
- `codex_plus_heartbeat_rrule`
- `codex_plus_manual_hold`
- `codex_plus_registry_source`
- `codex_plus_policy_commit`
- `codex_plus_policy_blob`
- `codex_plus_policy_sha256`
- `codex_plus_policy_template_sha256`
- `codex_plus_bootstrap_schema`
- `codex_plus_bootstrap_result`

项目 metadata 是运行绑定正本；localStorage 只保存基线、逐项目重试阶段和恢复证据，不是第二份项目登记表。Pin 仍可作为后续人工启停控制，但不再是首次建立或启用 heartbeat 的前置。
