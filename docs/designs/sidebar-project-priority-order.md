# Projects 项目组优先排序

跟踪 Issue：[Codex Plus #64](https://github.com/felixlark/codex-plus/issues/64)。

## 2026-12-02 当前实现

Codex Plus Skill 1.2.3 在 `skill/runtime/project-order.js` 内直接处理 Projects 区项目组顺序，不再依赖已经退出的独立 Codex Plus 控制器。

排序合同：

- 待决／需要处理、未读、进行中、其余，依次排列；同一级按最近更新时间倒序。
- 待决包含原生状态中的输入、批准、等待、错误或失败类状态；未知状态不冒充普通项目。
- 更新时间优先取原生侧栏启动目录中的线程 `sourceUpdatedAt`／`sourceRecencyAt`；目录未覆盖的项目保留原生相对位置，并在运行时观察未读或状态变化，以本机观察时间参与后续排序。
- 只调整 Projects 默认区；Pinned、Departments、Recents 和自定义分区不改顺序。
- 当前实现直接重排 Projects 列表项 DOM，使可见顺序与原生 DOM／键盘遍历顺序一致；仅在列表含非项目子项时使用 CSS order 兜底。重排保留侧栏滚动位置和当前焦点，不写回原生项目顺序或任务数据。页面重载后由 Skill 重新计算，清理时恢复进入前的 DOM 顺序。
- 原生 `Next/Previous Sidebar Item` 会缓存上一次遍历的行顺序。Skill 在项目顺序变化和 `aria-current` 选中项变化后清空该缓存，使菜单和快捷键下一次都按当前可见的侧栏行重新取下一项。
- 状态变化会触发一次新的排序；打开项目读取未读消息只解除未读优先级，不会把“读消息”本身制造为新的更新时间。

## 验证

- `Tests/project-order.test.mjs` 覆盖待决／未读／进行中／普通分组、更新时间、动态未读、读后降级、分区隔离、清理恢复和原生侧栏导航缓存清理。
- `./scripts/test` 通过 11 项 Python、全部 Node 页面与 Skill 回归、88 项无 GUI Swift 测试。
- 安装版为 `~/.agents/skills/codex-plus` 1.2.3，bundle SHA-256 `78dd4a782db191f49b4032ab94cbf2b2265f662f7bb6f4560fdcaf3e1bf6a352`，与源码 bundle 一致；标题栏读回 `Codex Plus 1.2.3 已重载`，受管页面读回 `__codexPlusSkill.version=1.2.3`、`phase=ready`、`projectOrder.phase=active`。
- 通过真实 macOS `View` 菜单连续执行 3 次 `Next Sidebar Item` 和 3 次 `Previous Sidebar Item`，每一次的实际选中项都与触发前的可见侧栏顺序一致，并返回原任务；执行后原生导航缓存读回为 `null`。

## 边界

原生启动目录只覆盖一部分项目；目录未覆盖且尚未发生本地状态变化的项目保留原相对位置。项目 DOM 顺序已与可见顺序一致；macOS `View` 菜单路径已验收，实体键盘组合键没有单独另测。
