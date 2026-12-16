---
name: codex-plus
description: "Codex Use 提供受管页面限定操作。Codex Plus 是 Smart Shadow 受管 Codex 的页面增强源码与可安装 Skill。完整窗口设置、消息时间、Command+T 分屏、项目新任务自动分屏和窗口角色标识都在这里维护。"
---

# Codex Plus

Codex Plus 现在是 Smart Shadow 受管 Codex 页面增强的唯一源码入口，不是独立 App。

Smart Shadow App 只负责启动唯一受管 Codex、提供通用 Skill 加载器，以及「操作 → 重载 Codex Plus」菜单项和设置页同名手动入口。页面内的窗口设置、时间格式、`Command+T`、分屏和 Codex Plus 入口都在本仓维护。

## 单专员页加载与只读诊断

Smart Shadow 负责一个受管宿主、一个专员主页面和一个原生窗口。秘书使用独立应用。插件不创建、选择、关闭或重排页面。保留的 `supervisor-specialist` 仅是专员页协议标记。缺少身份时不按标题或顺序补配。

本候选的宿主对接约定待联合核实。App 在注入前核实进程、浏览器会话、唯一主目标、原生窗口和当前文档，并对即将加载的插件包原始字节计算 SHA-256。宿主记录 `managedPage` 与注入的 `__smartShadowCodexWindowRole` 同时提供字符串 `targetId`、`windowId`、`documentEpoch`、`bundleSHA256`。现有角色对象的版本、角色和窗口绑定保留。角色与会话参数必须唯一且和宿主一致。每次换页、重连或重新附着都要撤销旧代次。App 必须在身份冲突时拒绝注入，页面本身不能证明其他窗口不存在。

在源码目录执行 `python3 scripts/codex-plus-reload-status.py --diagnose`。该命令不启动或重载应用，不发送消息。主页面数量不为一或宿主证明缺失时，先拒绝，再由宿主恢复。身份核验后分别核对安装清单、包摘要、页面实际版本、运行状态、消息桥、侧栏初始化方法、基线和持久化状态。成功诊断不替代正式重载回执。版本检查和诊断均在返回前复核会话、目标、文档和制品。

侧栏数据只接受同文档宿主读取器 `await globalThis.__smartShadowManagedSidebar.read()` 返回的已验证 `documentEpoch` 和 `globalStateEntries` 数组。由宿主解码、释放原始资源并核实文档代次，插件不得自行补签。数组中 `local-projects` 是按编号索引的对象，`thread-project-assignments` 是对象，`projectless-thread-ids` 是数组，三个键必须各出现一次。受管页不回退到旧的原生桥方法。读取中途更换文档、读取器或方法时拒绝结果。刷新后须由宿主重新签发。缺失不可视为空，冲突不可按先后顺序选取。通过 `__codexPlusSkill.status().projectPersistence` 查看基线验证和映射状态。重新注入时旧快照失效，迟到的读取结果不覆盖新实例。

远程关联和已找不到本地项目的历史关联单独保留，不归入无项目集合，不根据侧栏位置回填，不授予消息权限。有效本地项目可独立映射。无项目集合与已有归属冲突时拒绝整份基线。受管消息目标必须同时满足本地项目唯一映射和宿主现行授权，侧栏归属本身不能授予权限。

受管页面采用 `local-read-only` 模式。等待同文档读取完成后，按线程归属和本地项目字典核对页面上的项目行。读取中为 `initializing`，读取失败为 `blocked`，可见归属冲突时为 `partial`。就绪只证明本地基线通过。服务端映射仍为 `serverMappingVerified=false`，本地编号不能代替服务端编号。此模式不轮询项目、不写回归属、不启动依赖旧接口的 Pin 轮询或 App Server 适配器。消息接口保持关闭。重新签发后由宿主重新注入。

## Codex Use 页面接口

模块名为 `codex-use`。旧 Skill 名、清单格式、安装目录、重载路径和 `__codexPlusSkill` 继续供原宿主使用。两组接口随同一 bundle 装载和卸载。

宿主通过已绑定的主管与专员页面调用 `__codexUse.discover(context)` 和 `await __codexUse.call(context, request)`。仅从本机已认证会话生成上下文。宿主负责核验设备、主体、项目、线程归属、暂停与授权，并在每次调用前重新核验。上下文包括不含凭据的 `subject`、`projectId`、`windowBindingId`、`generation`、`documentEpoch`、`threadIds`、`paused` 和 `grants`（如 `codex-use/thread.list`）。页面仅校验范围与现场一致性。远程调用方只能提交 `module`、`tool`、`arguments`、`requestId` 四个字段。通过固定函数传递结构化参数，禁止拼接远端脚本。

宿主在加载 bundle 前提供固定的 `__smartShadowCodexUseAuthority.current()`。该同步读取器须由本地宿主维护，返回当前会话的上述字段以及 `roleId`、`messagesEnabled` 和 `bindings`。只有宿主明确提供 `messagesEnabled: true` 并且对应操作已获授权时才可发现和调用消息接口。联调期间真实消息通路保持关闭，只有合成测试启用。宿主只提供当前主体、项目和窗口内的绑定。读取器缺失、更换、断线或无法证明授权新鲜度时须停用。宿主须保护读取器的安装与来源，页面全局变量本身不构成认证。调用参数不能提供读取器或回合映射。锁内、输入前、点击前和返回前均重新核验。

宿主按已验证的设备、会话、主体、项目、窗口、角色及目标页面签发不可复用的文档代次 `documentEpoch`。创建、导航、重载、重新附着或恢复时先撤销旧代次，再签发新代次。授权代次 `generation` 随授权变更或重连更新。两者及项目编号使用与请求号相同的字符串格式。窗口编号、地址和时间戳均不能代替代次。离开页面后原接口失效，恢复缓存页面须由宿主重新加载接口并签发新上下文。发现与调用均需现行授权，交付前再次核对。原请求号跨文档继续防重，旧代次回执只保留对账，不返回正文。

定向消息仅接受宿主核实的当前项目唯一主管。宿主须先核对原案、授权和现任归属，再在可信读取器中提供 `targetRole: "manager"` 与唯一 `managerThreadId`。宿主和调用上下文的 `threadIds` 均须只含该线程。没有唯一绑定时不提供消息工具，不因共享窗口角色或线程可读而允许消息操作。主管变更即撤销原授权并更换代次。远端不能指定绑定依据。此项不授予任何消息权限。

受管页面还要求上述可信读取器同步返回 `targetProof`。宿主须独立核实秘书来源和两组记录，禁止采用调用方提交的证明。字段如下。

- `subject`、`generation`、`windowBindingId`、`documentEpoch` 与当前授权逐一相符。`expiresAtMs` 是有效期截止的 Unix 毫秒数。撤权或失联立即撤销证明。
- `senderRole` 为 `secretary`，`senderThreadId` 为经过认证且与目标不同的线程 UUID。
- `registry` 是唯一主管登记数组，仅一条 `{managerThreadId, projectId}`。`server` 是独立服务端归属核验数组，仅一条 `{threadId, projectId, localProjectId}`。前两项与登记相符，最后一项必须与当前文档的本地项目及线程归属相符。不能从本地项目名或路径推算服务端编号。全局只读快照不据此升级为服务端写入权限。
- 仅使用目标已打开的主输入区内唯一明确入队按钮。出现 Steer、普通发送、控件不唯一或没有控件时不得降级直发。受管回合的 `bindings[].state` 由宿主独立核实，限 `consumed`、`executing`、`completed`、`failed`、`interrupted`。队列预览须与宿主独立队列记录一致才能证明 `queued`。宿主不能确认状态时返回未知，不以 DOM 猜测完成。

受管入队还要求同一宿主对象提供固定的 `claimEnqueue(entry)`。这是宿主防重登记，不发送消息。宿主须在现行授权下按主体和 enqueueId 跨页面、跨进程原子占用一次，拒绝已占用、失联和不确定请求，不允许超时后自动释放重发。entry 含 subject、senderThreadId、threadId、projectId、generation、documentEpoch、windowBindingId、enqueueId、markerId、digest 和 scopeDigest，不含消息正文。首次成功返回 `{state:"claimed",enqueueId,markerId,digest}`，重复或未知不签发。占用不计作入队，不写入已投递的 bindings。实际入队后才由宿主在 bindings 提供唯一的 `{state:"queued",queueId,enqueueId,threadId,markerId,digest}`。缺少独立证据只可查账，不可重放。

每条可信回合绑定包含 `enqueueId`、`threadId`、`markerId`、`digest`、`turnId`，返回完成内容还需 `responseId`。宿主须从独立的队列和回合记录建立唯一对应，不得从页面标记猜测。摘要为 UTF-8 编码的 `JSON.stringify([threadId, message])` 的 SHA-256 小写十六进制值，保留全部空白。预览须逐字匹配标记、换行和原文。首次确认后固定回合。绑定缺失、冲突或正文变化时仅返回未知，未关联的旧回执不重发。

- `thread.list` 返回授权范围内侧栏可见且唯一的本地线程 ID。
- `thread.read` 按 `threadId` 读取当前主编辑区的线程 ID 和已挂载回合数。其他线程须由宿主先定位到唯一正确的页面。
- `message.enqueue` 只接受 `threadId` 和 `message`，要求已核目标有唯一可编辑的空输入框。受管页运行中仅有 Stop 时，可在授权和防重登记后暂填消息，等待原生 Queue 出现。只点击唯一可用的 Queue。无控件、普通发送或引导均不能代替入队。撤权、超时或歧义时仅清理原编辑器内仍完全匹配的暂填内容，保留用户编辑与附件，不自动补发。
- `message.result` 以 `threadId` 和原请求号 `enqueueId` 核对同一主体的回执。队列预览、用户气泡进入回合、出现回复和明确完成依次对应 `queued`、`consumed`、`executing` 和 `completed`。仅在同一回合有明确完成状态和助手标记时返回有长度上限的结果。业务是否成功由调用方核实。

本地网关须在写入前持久登记主体和请求号，窗口间共享同一份登记。页面以同源锁和存储再防重，仅保存线程标识、摘要和随机关联标记。冲突拒绝，结果未知或页面数据丢失时只查证原请求，禁止换号重发。撤回时由宿主停用该模块的授权和路由，保留未决回执，旧页面入口可继续使用。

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
- `runtime/codex-plus.js`：设置入口复用、项目新任务自动分屏和窗口角色标识。
- `runtime/project-order.js`：Projects 区项目组按待决、进行中、仅有未读、其余排序，同级按最近更新时间；同时覆盖旧侧栏和新版 Projects 表格。
- `runtime/app-server-adapter.js`：对当前受管页面真实的 `script[type=module][src]` 做受控 `await import()`，只接受模块导出的函数型 `__webpack_require__`，再以 `GaA7.appServices.appServerManagers` 和 `ready` 事件里的真实 generation、`manager.sendRequest` 供 `project/list`、`thread/read` 与 relay 身份核验共享；不依赖 DOM 自定义属性或预置全局，不执行脚本文本，不启动第二 app-server，`mcp-request` 不再承担正式 Pin/Unpin 路径。
- `runtime/supervisor-relay.js`：提供 `globalThis.__codexPlusSupervisorRelay.deliver(payload)`，在现有受管页面内完成精确身份核对、原生侧栏导航、composer 注入、原生发送、marker 读回和现场恢复。
- `runtime/pin-project-board.js`：观察项目组主管进入或离开 Pinned 区，按项目组 metadata 的精确主管 thread ID 生成结构化任务，并调用上述统一投递入口；不持有 GitHub token，不直接改 automation 文件。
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
- 项目组主管进入 Pinned 区后，按项目组登记 metadata 的 `codex_plus_supervisor_thread_id` 找到唯一主管任务，生成 `codex-plus.project-pin-board/v1` 结构化任务并通过统一 CDP/UI 入口投递；支持 Pin / Unpin、多窗口并集、重复 Pin/重载幂等和 `manual_hold` fail closed。页面只记录注入与 marker 读回 receipt，不把投递写成 Project、Issue、heartbeat 或列已创建。
- 打开 GitHub Issue 前按标签 ID、webview URL 和已核目标记录查重；唯一目标复用并置前，多个同目标只记录、不自动删除。
- Projects 区默认项目组优先显示待决或未读项目；同等情况按最近更新时间排序，并保留 Pinned、Departments 和自定义分区。点击或键盘打开项目后先延后重排，待收起项目、按 Escape、Tab 移出项目或点击项目外部时再使用最新状态排序；同一次导航把焦点程序化移到正文不会提前释放。重排后会清空原生 `Next/Previous Sidebar Item` 的旧行缓存，菜单和快捷键继续按当前可见顺序导航。
- 打开部门主管任务时，右侧自动展开该部门 GitHub Issue 列表；打开项目主管任务时，按当前任务工作区对应的项目仓库打开 Issue 列表。新标签以创建增量和主 frame 导航事件确认归属，不依赖尚不可读的 webview URL；已有同一目标 Tab 时直接切回，不重复新建。
- 打开专员任务时，优先按当前线程的已登记标题绑定打开唯一主 Issue 详情。绑定明确缺失时，十部门项目按已核实的项目名到规范仓映射选仓库，并核对规范仓确实挂在该项目；Cabinet 这类 ChatGPT-backed 项目还要核对本地项目、provider 项目和线程顺序三项绑定。普通项目只有在原生项目组真实包含当前线程且仓库解析唯一时才打开。没有可信项目组、仓库有歧义或绑定冲突时保持失败关闭。右侧已有会话时只采用主区线程身份，不替换右栏标签或内容。
- 受管专员页保留原有角色标识，仅用于辨识，不触发设置或导航。
- 点击项目行里的“新建任务 / 新聊天”后，等 Codex 真正建立任务，再自动触发 `Command+T` 分屏。

Codex 的空白新任务落地页本身不接受 `Command+T`；因此自动分屏会等首条任务建立后再执行，不会在空白页硬发无效按键。
等待期间，Codex 在切换新任务时产生的内部导航点击不会取消分屏；只有用户在新任务落地前明确切到其它任务才会取消。

后续页面增强在本仓迭代，并保持 `globalThis.__codexPlusSkill.status()` 可读回 `installed` 和 `version`。

## Pinned 项目组登记

项目组登记复用 Codex `project/list` / `project/read` 的 project metadata，不新增第二份登记表。启用 Pin 自动任务前，项目 metadata 必须有：`codex_plus_supervisor_thread_id`、`codex_plus_repository`、`codex_plus_github_project`（空字符串表示确认尚无 Project，已有引用格式 `owner#number`）、`codex_plus_github_project_owner`（Project 为空时必填）、`codex_plus_registry_source`、`codex_plus_heartbeat_automation_id` 或 `codex_plus_heartbeat_rrule`、`codex_plus_manual_hold`（`true` / `false` / `unknown`，缺失按 `unknown`）。`manual_hold=true` 时还必须有原因、时间和操作者字段。`codex_plus_project_issue` 可选；提供时必须是同仓 Issue URL。

页面按精确 thread ID、项目根和 Git 远端核对线程，并要求 projectGroupID、主管 thread ID、repository、heartbeat automation ID 和 Project 引用分别唯一。缺字段、重复身份、非法引用、线程身份不符、API 失败或 Pinned 观察不完整时 fail closed，不注入、不猜、不恢复 heartbeat。`canAcceptDirectInput` 不是 `true` 时拒绝。

多窗口记录按 `codex-plus.pin-board.v1.window.<projectGroupID>:<windowId>` 分键写入。每个受管页面每 5 秒写一次观察，15 秒未更新即过期；离窗、重载、`thread/read` 失败或身份不符写 `pinned=null` 和对应证据，不伪造 Unpin。暂停前通过 `BroadcastChannel` 向已知 runtime 窗口请求新鲜观察；任一窗口不回复、身份不符或记录过期且非正常离场，都保持 unknown。没有官方窗口枚举入口时，coverage 只代表已加载本 runtime 的窗口，任务同时带 `coverageScope`。

`manual_hold` 只从项目 metadata 读取，页面不写。Pin 遇到 `true` 或 `unknown` 都不恢复 heartbeat；Unpin 可以请求 PAUSED，但不得写、清或覆盖 `manual_hold`。heartbeat 只在 Pin、`manual_hold=false` 且没有既有 automation ID 时允许创建。

Unpin 是 heartbeat-only 任务：只允许把已登记唯一 heartbeat 从 ACTIVE 改为 PAUSED；已 PAUSED 时幂等 no-op。Unpin 任务不携带 Project、Issue、看板、登记回写、执行或列更新字段，并明确 `preserve.projectWrites=NONE`，不改五列、fields、views、workflow、cards、原 Issue 或评论。

Pin/Unpin 幂等键按生命周期代次生成。当前转移保存在 `codex-plus.pin-board.v2.state.<projectGroupID>`，含 `generation`、`transitionID`、`factRevision`、`key`、完整 `message`/`task` 和最近 20 条 `history`；键为 `cp-pin-v2:<sha256(projectGroupID, supervisorThreadID, action, generation, factRevision)>`。同一状态和事实在刷新、重载、重复观察与失败重试时复用原 key、原正文和原 `observedAt`；action 或事实版本变化才递增 generation。`pin → unpin → pin → unpin` 得到四个互不冲突的 key。非空 v2 state 先按原 generation、phase、receipt、task、message 和 history 完整迁移到 v3，再继续当前 Pin/Unpin；旧 `codex-plus.pin-board.v1.dispatch.*` 只读保留，送达记录可安全采纳，`queue`／`turn` 和未知回执保持 unknown，不洗成成功。

投递统一调用 `globalThis.__codexPlusSupervisorRelay.deliver(payload)`；正式路径不调用 `thread/queue/add`、`thread/resume` 或 `turn/start`。Pin 传 `targetProjectGroupID`，让 relay 再核对准确项目组、主管、仓库和 cwd。只有 marker 与现场恢复都读回才写 `sent`；发送或读回不确定保留 `unknown`，重试复用同一正文。`globalThis.__codexPlusPinProjectBoard.status()` 可读回观察、coverage、generation 和 receipt。

Project Bootstrap v1 的项目绑定从宿主现有 app-server manager 或 `project/update` 暴露的元数据读取，接受显式 `managerBindingSource=explicit_request`，或同仓且唯一匹配主管 thread ID 的 `codex_plus_registry_source`；重复身份、标题和显示名推断都失败关闭。页面通过 relay 只投递结构化 Bootstrap 任务，由主管经官方 GitHub/automation 入口创建或复用唯一对象并分层读回；页面不持有 token，不直接写 Repo、Project、heartbeat 或 automation 文件。目标主管忙碌、无 composer 时保存 `busy-target` waiting 状态，在安全窗口按原幂等键续办，不清账、不重建、不换键重投。

当目标主管行因 Unpin 从侧栏消失时，relay 回退到 Codex 原生 UI Search：只接受唯一按线程 ID 匹配的结果，打开后必须用 composer 的 `data-above-composer-conversation-id` 再次核验准确主管；无结果、多结果或身份不符失败关闭。恢复原任务、标签、草稿、附件、侧栏展开和滚动后，才完成投递回执。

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
