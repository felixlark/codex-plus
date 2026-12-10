# 主管 CDP 投递入口

状态：Codex Plus 1.6.0 实现合同。对应 [Issue #95](https://github.com/felixlark/codex-plus/issues/95) 与 [Issue #98](https://github.com/felixlark/codex-plus/issues/98)。

## 结果

调用方只把目标主管线程和事项参数交给受管页面，页面在原 Codex 窗口内完成导航、注入、发送和读回。投递失败不直接影响已经创建的 GitHub Issue；主管下一次心跳仍可按 Issue 接手。

入口：

```js
globalThis.__codexPlusSupervisorRelay.deliver({
  targetThreadID,
  expectedCWD,
  expectedRepository,
  idempotencyKey,
  title,
  message,
  issueURL
})
```

## 唯一传输

页面只使用 Smart Shadow 已注入的现有受管 Codex 页面、DOM 和 `electronBridge`。不启动 F Server、helper daemon、代理、监督进程、第二 app-server 或第二 CDP owner。

正式投递不调用 `thread/queue/add`、`thread/resume` 或 `turn/start`。`project/list` 只用于读取项目组登记；`project/update` 不参与投递、Pin、Unpin 或 heartbeat 执行。

## 身份与登记

调用前必须同时满足：

1. `targetThreadID` 是规范 UUID。
2. `thread/read` 返回同一 thread ID、精确 cwd、与 `expectedRepository` 一致的 Git 远端，且 `canAcceptDirectInput=true`。
3. `project/list` 中恰好一个项目的 `codex_plus_supervisor_thread_id` 等于目标 ID。
4. 该项目根包含 `expectedCWD`，其 `codex_plus_repository` 等于 `expectedRepository`，并存在登记来源。
5. `issueURL` 指向 `expectedRepository` 下的 Issue。

标题只用于任务正文，不参与目标识别。任何身份、登记或 URL 不一致都返回 `blocked`，不写投递 ledger，不导航。

批次调用额外带 `targetProjectGroupID` 和 `batchID`。此时 `project/list` 按精确 project ID 定位项目组；项目 metadata 若声明 `codex_plus_supervisor_thread_id`，必须与目标一致；精确 cwd 对应多个项目根时，只有 metadata 或“唯一同名官方项目”能指向该目标才放行，否则 `target_project_group_ambiguous`。批次允许 `issueURL` 指向批次原案所在仓库，但仍要求目标 thread ID、cwd、repository、`canAcceptDirectInput` 和项目组归属全部一致。普通 Pin/Unpin 不带 `targetProjectGroupID`，继续走原登记路径。

## 页面动作

1. 记录当前 composer 线程、所有侧栏 section 的展开状态、sidebar 内外层 scroll，以及原 composer root 内附件节点的稳定身份（不是只看 textbox 内部）。真实受管 DOM 的附件在 composer root 的 `data-composer-attachments` 区域，以 `data-composer-attachment-pill` 呈现；快照包含该 pill 的稳定属性和可见标签文本。
2. 身份、composer 和 marker 读回只接受唯一、可见且包含 composer 的 `[data-app-shell-focus-area="main"]`；没有可信主区或主区不唯一时失败关闭，右栏会话、composer 和 bubble 不参与判断。
3. 若目标行在折叠 section 中，使用原生 section toggle 展开；记录变化以便恢复。
4. 只按精确 thread ID 点击原生侧栏行按钮。
5. 只接受真实尺寸大于零的 `data-codex-composer-root`，忽略切换动画中残留的 0×0 旧 composer；等待该 thread 的唯一可见 `data-above-composer-conversation-id` 和 `[data-codex-composer]` 就绪。
6. 先做主区内唯一 marker 的只读恢复检查。已有恰好一处匹配时直接返回 `delivered(recoveredFromMessage=true)` 并补 ledger；不写 composer、不发送。多于一处仍失败关闭。
7. 没有 marker 时，用 composer root 内的可编辑文本、非空段落和附件节点判断真实草稿。附件在 textbox 之外、但仍位于 composer root 时同样算草稿。只要存在草稿就失败关闭，不覆盖。
8. 通过同一 composer 的现有编辑器控制器写入稳定 marker；没有控制器时只用当前空 composer 的原生插入回退。等待文本在浏览器换行归一化后与注入内容一致。
9. 发送前重新取得目标 composer，核对 editor/root 仍连接、仍属于本轮注入，且文本未变化。React 重挂载或旧 editor 失联时返回 `target_composer_replaced`，不对旧 fiber 调 `onSubmit`；切换动画中旧 composer 短暂可见不影响已确认的目标 composer。
10. 优先在同一 composer root 内寻找唯一、可见、可用的原生 `Send` 或 `发送` 按钮并点击一次。宿主没有可见发送按钮、但同一 composer 暴露原生 `onSubmit` 且 `submitReady` 不为 false 时，调用该 `onSubmit`；不点击 0×0 隐藏按钮。
11. 在主区内统计普通 `[data-user-message-bubble]` 和运行中排队消息的原生 `[role="group"][aria-label^="Preview queued message"]` 对本次 marker 的精确包含次数。只有恰好一处匹配才返回 `delivered`；0 处是 `unknown(message_readback_unconfirmed)`，多于一处是 `unknown(marker_duplicate)`。
12. 切回原线程，核对原草稿文本和 composer root 内附件身份仍在；恢复原 section 状态和 sidebar 内外层 scroll。任一恢复失败都返回 `unknown`，不能只因文本一致就算恢复成功。

marker：

```text
[[codex-plus-supervisor-relay/v1:<sha256>]]
```

摘要来自 schema、目标 thread ID、repository 和 `idempotencyKey`。

## 幂等与失败

ledger key 为 `codex-plus.supervisor-relay.v1.ledger.<digest>`。在注入前写入 `sending`；没有 ledger 写权限就不注入。

- 相同 key、相同 payload：返回已存结果，不重复导航或注入。
- 相同 key、不同 payload：`blocked(idempotency_conflict)`。
- 上一页留下 `sending`：下次读取返回 `unknown(interrupted_delivery)`，不重发。
- 主区内已读到唯一正文 marker：`delivered` 并补写 ledger；同一 marker 出现多处时不补 ledger，返回 `blocked(marker_duplicate)`。
- 已有唯一 marker、但目标 composer 同时有真实草稿：仍按已有消息恢复为 `delivered`，不写 composer、不发送，并保留该草稿。
- 主管线程正在运行、任务显示为 queued/Steer 预览时，按同一原生预览节点读回唯一 marker。
- 点击原生发送后没有 marker：`unknown(message_readback_unconfirmed)`，同 key 不再重发。
- 点击原生发送后 marker 出现多处：`unknown(marker_duplicate)`，同 key 不再重发。
- 发送或 marker 成功但原现场恢复失败：`unknown`，receipt 保留 `messageReadback=true`。
- composer 有草稿、身份不符、DOM 不唯一、bridge 不可用或 section 恢复失败：失败关闭。

页面级 Web Lock 串行化投递。页面重载或 CDP 断线不会清除 ledger，也不会自动循环重发。
同一 key 的 `sending` 判定和状态迁移只在 Web Lock 内进行；锁外的并发调用不能把仍在投递的记录误报为 `interrupted_delivery`，也不能覆盖已写入的 `delivered`。

## Pin / Unpin

`pin-project-board.js` 继续负责 Pinned 多窗口并集、事实版本、`manual_hold`、Unpin 只暂停 heartbeat 和 Project 零写边界。它不再自己维护 Queue/turn 发送分支，只把结构化 Pin/Unpin 任务交给本入口。

同一项目组、同一 idempotencyKey 的旧 `queue`／`turn` dispatch receipt 视为旧传输已收到过任务：新 Pin runtime 返回 `unknown(legacy_delivery_unverified)`，保留原 receipt、ID 和 ledger，不写新 transport，也不在 `RETRY_MS` 后自动改走 CDP relay。只有人工对账并明确清理旧记录后才继续。

生命周期状态保存在 `codex-plus.pin-board.v2.state.<projectGroupID>`，当前转移记录 `generation`、`transitionID`、`factRevision`、`key`、完整 `message`／`task` 和最近 20 条 `history`。key 为 `cp-pin-v2:<sha256(projectGroupID, supervisorThreadID, action, generation, factRevision)>`。同一 action 与同一 factRevision 在刷新、重载、重复观察和失败重试时复用原记录、原 key 和原正文，不重新生成 `observedAt`，因此 relay payloadHash 不变；action 或事实版本变化才递增 generation 并生成新 key。`pin → unpin → pin → unpin` 得到四个互不冲突的 key。

旧 `codex-plus.pin-board.v1.dispatch.<projectGroupID>` 只读保留。已送达、factRevision 匹配的 v1 记录采纳为 generation 1，沿用原 key／正文／receipt，不重发。`queue`／`turn` 或未知旧回执继续返回 `unknown(legacy_delivery_unverified)`，不转成 delivered，也不自动改走 CDP relay。v1 `idempotency_conflict` 原样保留，作为 generation 1 的失败历史；新任务从 generation 2 起用 v2 key。v1 记录和 relay ledger 都不覆盖、不删除、不改写成成功。

`relay.deliver` 返回 unknown 或抛异常后，重试仍使用同一正文。

没有 `codex_plus_project_issue` 时，`codex_plus_registry_source` 必须是同一 repository 下的 GitHub Issue URL；否则在项目登记阶段 fail closed，不进入 relay。已有合法 project Issue 时，registry source 只作来源记录。

页面不写 automation。目标主管收到任务后，使用自己的正式 automation 入口处理 heartbeat。`project/update` 最多保存项目组 metadata，不执行投递或 heartbeat。

## 验收

`Tests/supervisor-relay.test.mjs` 覆盖：

- 正常投递、唯一 marker 读回和原任务／草稿／附件／侧栏／scroll 恢复；
- 精确 cwd、repository、registry 和线程准入；
- 目标 composer 草稿保护，包含 textbox 外但 composer root 内的附件；
- 主区与右栏隔离，缺失或歧义主区失败关闭；
- composer 重挂载竞态不会向旧 editor 提交；
- 已有 marker 的恢复、重复 marker 拒绝，以及发送后重复 marker 保持 `unknown`；
- 同 key 去重与 payload 冲突；
- 同 key 并发只发送一次，后到调用等待锁内结果而不是 `interrupted_delivery`；
- 旧 `queue`／`turn` receipt 保持 `unknown(legacy_delivery_unverified)`，不再调用 CDP relay；
- Pin 在 ledger 写失败、relay unknown 或 relay 抛异常后，同 key 重试复用原任务正文；
- 无 project Issue 时 registry source 必须是同仓 Issue URL，非法或跨仓在登记阶段失败关闭；
- 页面重载后的 delivered replay 和 interrupted `unknown`；
- bridge 不可用、发送后读回失败、原现场恢复失败；
- 源码不含新进程、worker 或三类退役传输调用。

真实受管页面仍需单独验证安装版本、目标主管、正文与 Issue URL、marker 读回和原现场恢复；自动 fixture 不能替代安装版验收。
