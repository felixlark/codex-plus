# 专项步骤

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
