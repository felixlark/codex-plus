# 主管 CDP 投递入口

状态：Codex Plus 1.5.0 实现合同。对应 [Issue #95](https://github.com/felixlark/codex-plus/issues/95)。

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

## 页面动作

1. 记录当前 composer 线程、所有侧栏 section 的展开状态和 sidebar scroll。
2. 若目标行在折叠 section 中，使用原生 section toggle 展开；记录变化以便恢复。
3. 只按精确 thread ID 点击原生侧栏行按钮。
4. 只接受真实尺寸大于零的 `data-codex-composer-root`，忽略切换动画中残留的 0×0 旧 composer；等待该 thread 的唯一可见 `data-above-composer-conversation-id` 和 `[data-codex-composer]` 就绪。
5. 用 composer 的可编辑文本、非空段落和附件节点判断真实草稿。只要存在草稿就失败关闭，不覆盖。
6. 通过同一 composer 的现有编辑器控制器写入稳定 marker；没有控制器时只用当前空 composer 的原生插入回退。等待文本在浏览器换行归一化后与注入内容一致。
7. 优先在同一 composer root 内寻找唯一、可见、可用的原生 `Send` 或 `发送` 按钮并点击一次。宿主没有可见发送按钮、但同一 composer 暴露 `submitReady` 和 `enter` 提交行为时，调用该 composer 的原生 Enter `handleKeyDown`；不点击 0×0 隐藏按钮。
8. 在 `[data-user-message-bubble]` 读回同一 marker。
9. 切回原线程，核对原草稿仍在；恢复原 section 状态和 scroll。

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
- 已读到正文 marker：`delivered`。
- 点击原生发送后没有 marker：`unknown(message_readback_unconfirmed)`，同 key 不再重发。
- 发送或 marker 成功但原现场恢复失败：`unknown`，receipt 保留 `messageReadback=true`。
- composer 有草稿、身份不符、DOM 不唯一、bridge 不可用或 section 恢复失败：失败关闭。

页面级 Web Lock 串行化投递。页面重载或 CDP 断线不会清除 ledger，也不会自动循环重发。

## Pin / Unpin

`pin-project-board.js` 继续负责 Pinned 多窗口并集、事实版本、`manual_hold`、Unpin 只暂停 heartbeat 和 Project 零写边界。它不再自己维护 Queue/turn 发送分支，只把结构化 Pin/Unpin 任务交给本入口。

页面不写 automation。目标主管收到任务后，使用自己的正式 automation 入口处理 heartbeat。`project/update` 最多保存项目组 metadata，不执行投递或 heartbeat。

## 验收

`Tests/supervisor-relay.test.mjs` 覆盖：

- 正常投递、marker 读回和原任务／草稿／侧栏恢复；
- 精确 cwd、repository、registry 和线程准入；
- 目标 composer 草稿保护；
- 同 key 去重与 payload 冲突；
- 页面重载后的 delivered replay 和 interrupted `unknown`；
- bridge 不可用、发送后读回失败、原现场恢复失败；
- 源码不含新进程、worker 或三类退役传输调用。

真实受管页面仍需单独验证安装版本、目标主管、正文与 Issue URL、marker 读回和原现场恢复；自动 fixture 不能替代安装版验收。
