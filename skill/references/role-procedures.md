# 专项步骤

## Pinned 项目组登记

置顶和取消置顶由 Codex 原生侧栏处理。受管只读页面不启动观察器。其他启用观察的页面核对项目登记、线程 ID、工作目录和仓库，按窗口汇总 Pinned 区状态。窗口失联、分区折叠或身份无法核实时保留未知状态。通过 `globalThis.__codexPlusPinProjectBoard.status()` 查看观察结果和覆盖范围。置顶变化不触发投递或心跳操作。

## 显式消息投递

当目标主管行在侧栏不可见时，relay 回退到 Codex 原生 UI Search：只接受唯一按线程 ID 匹配的结果，打开后必须用 composer 的 `data-above-composer-conversation-id` 再次核验准确主管；无结果、多结果或身份不符失败关闭。恢复原任务、标签、草稿、附件、侧栏展开和滚动后，才完成投递回执。
