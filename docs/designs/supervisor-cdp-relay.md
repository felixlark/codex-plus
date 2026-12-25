# 主管 CDP 投递入口

当次投递合同见 [Issue #655](https://github.com/felixlark/smart-shadow/issues/655)。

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

标题只用于任务正文，不参与目标识别。任何身份、登记或 URL 不一致都返回 `blocked`，不导航。

## 页面动作

1. 记录当前 composer 线程、所有侧栏 section 的展开状态、sidebar 内外层 scroll，以及原 composer root 内附件节点的稳定身份（不是只看 textbox 内部）。真实受管 DOM 的附件在 composer root 的 `data-composer-attachments` 区域，以 `data-composer-attachment-pill` 呈现；快照包含该 pill 的稳定属性和可见标签文本。
2. 身份、composer 和 marker 读回只接受唯一、可见且包含 composer 的 `[data-app-shell-focus-area="main"]`；没有可信主区或主区不唯一时失败关闭，右栏会话、composer 和 bubble 不参与判断。
3. 若目标行在折叠 section 中，使用原生 section toggle 展开；记录变化以便恢复。
4. 只按精确 thread ID 点击原生侧栏行按钮。
5. 只接受真实尺寸大于零的 `data-codex-composer-root`，忽略切换动画中残留的 0×0 旧 composer；等待该 thread 的唯一可见 `data-above-composer-conversation-id` 和 `[data-codex-composer]` 就绪。
6. 每次调用独立生成 32 字节随机标记。
7. 用 composer root 内的可编辑文本、非空段落和附件节点判断真实草稿。附件在 textbox 之外、但仍位于 composer root 时同样算草稿。只要存在草稿就失败关闭，不覆盖。
8. 通过同一 composer 的现有编辑器控制器写入本次随机 marker；没有控制器时只用当前空 composer 的原生插入回退。等待文本在浏览器换行归一化后与注入内容一致。
9. 发送前重新取得目标 composer，核对 editor/root 仍连接、仍属于本轮注入，且文本未变化。React 重挂载或旧 editor 失联时返回 `target_composer_replaced`，不对旧 fiber 调 `onSubmit`；切换动画中旧 composer 短暂可见不影响已确认的目标 composer。
10. 优先在同一 composer root 内寻找唯一、可见、可用的原生 `Send` 或 `发送` 按钮并点击一次。宿主没有可见发送按钮、但同一 composer 暴露原生 `onSubmit` 且 `submitReady` 不为 false 时，调用该 `onSubmit`；不点击 0×0 隐藏按钮。
11. 在主区内统计普通 `[data-user-message-bubble]` 和运行中排队消息的原生 `[role="group"][aria-label^="Preview queued message"]` 对本次 marker 的精确包含次数。只有恰好一处匹配才返回 `delivered`；0 处是 `unknown(message_readback_unconfirmed)`，多于一处是 `unknown(marker_duplicate)`。
12. 切回原线程，核对原草稿文本和 composer root 内附件身份仍在；恢复原 section 状态和 sidebar 内外层 scroll。任一恢复失败都返回 `unknown`，不能只因文本一致就算恢复成功。

marker：

```text
[[codex-plus-supervisor-relay/v1:<64位十六进制随机串>]]
```

## 当次确认与失败

页面级 Web Lock 串行化调用。每次调用使用新的 64 位十六进制随机串。请求号仅用于关联参数。中继只在提交后核对本次标记，不保存结果，不从已有聊天恢复投递。再次显式调用会发起独立投递。

提交后无法确认、标记重复或现场恢复失败均返回 `unknown`，中继不会自动重试。目标身份、草稿和授权检查仍在提交前执行。

## Pin / Unpin

`pin-project-board.js` 继续负责 Pinned 多窗口并集、事实版本、`manual_hold`、Unpin 只暂停 heartbeat 和 Project 零写边界。它不再自己维护 Queue/turn 发送分支，只把结构化 Pin/Unpin 任务交给本入口。

当目标主管行已不在侧栏可见（真实 Unpin 会移出 Pinned 并从当前侧栏列表消失）时，本入口才回退到 Codex 原生 UI Search：点击可见的 `Search` 按钮，读取唯一 `[role="dialog"].unified-search-dialog` 与 `input[aria-label="Search"]`，按目标 thread ID 匹配唯一的 `[data-search-result-key]`；无结果、多结果或打开后 `data-above-composer-conversation-id` 不是目标 thread ID 都失败关闭。只在侧栏行缺失时进入该回退，不改变正常行导航；注入、marker 和原现场恢复仍走同一路径。

Pin 仅按既有置顶业务状态判断同一代操作是否需要执行，不复制中继回执。已投递的 `sent` 保持已投。发送中、结果未知、旧失败和旧传输未确认的状态即使强制刷新也不会再次投递。仅明确未提交的草稿、阻塞与忙碌等待状态可以继续。置顶动作或事实版本变化时进入新一代。

没有 `codex_plus_project_issue` 时，`codex_plus_registry_source` 必须是同一 repository 下的 GitHub Issue URL；否则在项目登记阶段 fail closed，不进入 relay。已有合法 project Issue 时，registry source 只作来源记录。

页面不写 automation。目标主管收到任务后，使用自己的正式 automation 入口处理 heartbeat。`project/update` 最多保存项目组 metadata，不执行投递或 heartbeat。

## 验收

`Tests/supervisor-relay.test.mjs` 覆盖：

- 正常投递、唯一 marker 读回和原任务／草稿／附件／侧栏／scroll 恢复；
- 精确 cwd、repository、registry 和线程准入；
- 目标 composer 草稿保护，包含 textbox 外但 composer root 内的附件；
- 主区与右栏隔离，缺失或歧义主区失败关闭；
- composer 重挂载竞态不会向旧 editor 提交；
- 相同请求号使用独立标记，发送后重复标记保持 `unknown`；
- Pin 无回执迁移、异常、写入失败和强制刷新均不重发不确定任务；
- bridge 不可用、发送后读回失败、原现场恢复失败；
- 源码不含新进程、worker 或三类退役传输调用。

真实受管页面仍需单独验证安装版本、目标主管、正文与 Issue URL、marker 读回和原现场恢复；自动 fixture 不能替代安装版验收。
