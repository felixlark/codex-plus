# 主管与专员 Issue 自动导航

## 用户结果

进入受管 Codex 的主管或专员任务时，右侧栏默认展开并显示与该任务对应的 GitHub Issue。用户从任务 A 快速切到任务 B 时，B 的目标最终可见，A 尚未完成的导航不能抢回焦点。

## 目标来源

- 部门主管：`主管｜<部门>` 复用十部门的规范仓库映射，打开仓库 Issue 列表。
- 项目主管：读取当前任务的行级线程 ID 和项目组元数据；优先用线程目录中的 `cwd` 匹配项目 `gitRepos.root`，没有唯一路径匹配时才接受项目只有唯一仓库的情况。不能从标题猜测仓库。
- 专员：必须取得当前线程的已注册标题绑定。页面只接受同时满足以下条件的目标：
  - 绑定标题与当前线程标题完全一致；
  - 绑定 Issue 是规范 GitHub Issue URL；
  - Issue 编号与专员标题中的编号一致。
- 普通任务、线程身份不唯一、项目仓库不唯一、绑定缺失或宿主桥不可用时都不自动打开。

## 宿主依赖

页面沙箱不能读取 `~/Library/Application Support/codex-turn-close-hook/title-bindings`，也没有 page 到 native 的命令通道。Smart Shadow 需要注入：

```js
globalThis.__smartShadowHostBridge.issueBindingForThread(threadId)
```

返回 `Promise<{issue: string, title: string} | null>`。数据来自现有标题绑定文件和线程身份，不新增另一份绑定台账。该接口与 #66 的 `hookStatus()`、`setHookEnabled()` 共用同一个宿主桥合同。

## 标签复用与切换

- 目标身份使用规范化后的完整 GitHub URL，Issue 列表与 Issue 详情不互相复用。
- 已有目标 Tab 时只激活，不重复创建；只有列表允许在 webview URL 尚不可读时按精确标签 `Issues · owner/repo` 回退识别。
- 每次任务标题变化都会立即作废上一任务对象。等待 tabs、等待绑定或等待新 Tab 的旧流程在恢复后必须确认自己仍是当前任务，否则退出。
- 需要显示右侧栏时点击现有 `Show tabs` 控件；不新建另一套浏览器面板。

## 验证

- `Tests/codex-plus-skill.test.mjs` 覆盖部门主管、项目主管、专员详情、同号跨仓、标签复用、普通任务、无绑定和快速切换。
- 正式交付还必须在安装并重载后的受管页面验证部门主管、项目主管、专员以及无可靠绑定四类真实任务。专员真实任务在宿主桥未交付前记为未验，不以单元测试代替。
