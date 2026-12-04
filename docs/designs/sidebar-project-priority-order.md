# Projects 项目组优先排序

跟踪 Issue：[Codex Plus #64](https://github.com/felixlark/codex-plus/issues/64)。

## 2026-12-04 当前实现

Codex Plus Skill 1.3.6 在 `skill/runtime/project-order.js` 内直接处理 Projects 区项目组顺序，不再依赖已经退出的独立 Codex Plus 控制器。实现同时覆盖旧 Projects 侧栏与新版 `data-projects-rows`／`data-project-row-wrapper` 表格。

排序合同：

- 待决／需要处理、有进行中任务、仅有未读、其余，依次排列；同一级按最近更新时间倒序。项目内任务排序不变。
- 待决包含原生状态中的输入、批准、等待、错误或失败类状态；未知状态不冒充普通项目。
- 新版表格从原生 React 行数据读取 `projectId`、`threadKeys`、`modifiedAt`；旧侧栏从项目分组读取同一组线程身份。项目状态按 `threadKeys` 连接 app-server `thread/list` 的 `status` 和 `readStates`，并监听 `thread/status/changed`、`thread/readState/changed` 保持动态更新。当前宿主把未读挂在原生线程行 `isUnread`、而 `readStates.firstUnread` 可能为空，因此同组可见线程行的 `isUnread`／`hasUnreadTurn` 可补初始空快照；收到后来明确的 `thread/readState/changed` 后先以后端变更方向为准，后续 `thread/list` 的空快照也不能覆盖它，直到原生行重渲染追上该值。
- 更新时间优先取项目行 `modifiedAt`、原生启动目录的 `sourceUpdatedAt`／`sourceRecencyAt` 和线程状态中的有效时间；目录未覆盖的项目保留原生相对位置，并在运行时观察未读或状态变化，以本机观察时间参与后续排序。
- 只调整 Projects 默认区；Pinned、Departments、Recents 和自定义分区不改顺序。
- 当前实现移动已有项目行节点，使视觉、DOM 和 Tab 顺序一致；新版表格使用 `moveBefore` 保留节点状态，不支持时回退 `append`。不重建或改写 React 行内部，不写回原生项目或任务数据。重排保留滚动位置和当前焦点，清理时恢复进入前的 DOM 顺序。
- 初始状态采样和晚到的 `thread/list` 结果不得伪造活动时间或覆盖较新的状态通知；请求失败时保留可用状态，并在下一次外部变更重试。已读取的未读状态只取消未读优先级，不把读取动作制造为新的活动时间。
- 原生 `Next/Previous Sidebar Item` 会缓存上一次遍历的行顺序。Skill 在项目顺序变化和 `aria-current` 选中项变化后清空该缓存，使菜单和快捷键下一次都按当前可见的侧栏行重新取下一项。
- 状态变化会触发一次新的排序；打开项目读取未读消息只解除未读优先级，不会把“读消息”本身制造为新的更新时间。
- 用户点击或键盘 Enter／Space 打开 Projects 项目后进入延后阶段：后台未读、进行中、状态和时间仍继续观察，但可见行不移动。只有项目收起、点击项目外部、Escape 或 Tab 把焦点带出项目后才用最新状态重排；同一导航把焦点程序化移到正文、宿主重绘项目行和后台状态刷新都不会提前释放。
- 项目交互身份只在 Projects 分区查找；Pinned、Departments 和自定义分区中相同项目 ID 的行不能结束当前交互。延后期间只有实际发生排序移动时才清空原生导航缓存；`aria-current` 选中项变化仍按原合约独立清空该缓存。

## 验证

- `Tests/project-order.test.mjs` 覆盖待决／进行中／仅有未读／普通分组、更新时间、动态状态和未读、读后降级、原生线程行未读覆盖空 `readStates`、原生滞后时新的未读／已读通知均优先、打开项目延后、同一次导航程序化聚焦正文不释放、Tab 被宿主拦截后不遗留释放意图、点击外部／Escape／Tab 释放、连续项目切换、跨分区同 ID 隔离、清理恢复和原生侧栏导航缓存清理。
- 新版表格回归固定覆盖视觉顺序、DOM 顺序、真实 Tab 顺序和 Enter 原生操作一致；打开项目及操作子任务期间状态变化不移动行，收起后刷新。另覆盖新增行、React 式重渲染节点身份、dispose 恢复，以及“标题行没有 Working、三个展开子任务均为 Working 且对应线程 active”的真实 Codex Plus 形态。
- `./scripts/test` 通过 Python、全部 Node 页面与 Skill 回归及无 GUI Swift 测试。
- 历史（1.3.1）：发布候选为 `~/.agents/skills/codex-plus` 1.3.1，bundle SHA-256 `31d729d61145ee91bc0befe441eb7a0d1d340933cebfd94d6703a67486e692a0`，与源码一致；安装后读回 `Codex Plus 1.3.1 已重载` 和受管页面 `__codexPlusSkill.version=1.3.1`、`phase=ready`。
- 历史（1.3.1）：重载后的受管宿主进入新版 Projects 页面，DOM 只有 `data-project-row`／`data-projects-rows`，没有旧版 `data-app-action-sidebar-section-toggle` 和项目容器；页面读回 `projectOrder.phase=waiting-for-projects`、`reason=projects-section-not-found`。因此该轮真实位置变化未在旧侧栏结构上重新取得，由其后的双入口实现覆盖。
- 真实 macOS `View` 菜单连续 3 次 `Next Sidebar Item` 和 3 次 `Previous Sidebar Item` 是 1.2.3 的旧版证据，执行后原生导航缓存曾读回为 `null`；本轮 1.3.1 以回归测试覆盖缓存清理，未把该旧证据冒充当前安装版 GUI 验收。

## 边界

原生启动目录只覆盖一部分项目；目录未覆盖且尚未发生本地状态变化的项目保留原相对位置。项目 DOM 顺序已与可见顺序一致；macOS `View` 菜单路径已验收，实体键盘组合键没有单独另测。
