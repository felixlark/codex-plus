---
name: codex-plus
description: "Codex Plus 是 Smart Shadow 受管 Codex 的页面增强源码与可安装 Skill。完整窗口设置、消息时间、Command+T 分屏、项目新任务自动分屏和贪吃蛇都在这里维护。"
---

# Codex Plus

Codex Plus 现在是 Smart Shadow 受管 Codex 页面增强的唯一源码入口，不是独立 App。

Smart Shadow App 只负责启动唯一受管 Codex、提供通用 Skill 加载器和标题栏“重载 Codex Plus”。页面内的窗口设置、时间格式、`Command+T`、分屏和 Codex Plus 入口都在本仓维护。

## 安装

```text
./scripts/install-skill
```

安装目标是：

```text
~/.agents/skills/codex-plus
```

安装脚本会先运行 `./scripts/build-skill`，把基础窗口运行时和 Codex Plus 功能运行时合成清单指向的 bundle。

## 结构

- `runtime/managed-codex-window.js`：Smart Shadow 设置、消息日期时间、`Command+T` 分屏和主管/专员排序。
- `runtime/codex-plus.js`：设置入口复用、项目新任务自动分屏和贪吃蛇。
- `runtime/codex-plus.bundle.js`：由脚本生成，是 Smart Shadow 实际读取的 runtime。

## 更新流程

1. 在本仓修改源码或清单。
2. 运行 `./scripts/test`。
3. 运行 `./scripts/install-skill`。
4. 在 Smart Shadow 主窗口标题栏点击“重载 Codex Plus”。

不需要重新构建或安装 Smart Shadow。受管 Codex 重新接入时，Smart Shadow 会自动读取已安装的 Skill。

如果 Skill 目录不存在、清单无法读取或运行时健康检查失败，App 会显示具体错误；如果上一版仍在内存中，会恢复上一版。

## 当前功能

- 复用受管 Codex 左下角已有的 `Smart Shadow 设置` 按钮，不再额外显示第二个增强按钮。
- 在现有设置面板中提供消息时间常显、日期、24 小时制和 `Command+T` 分屏，以及主管优先排序。
- 在 Projects 下方显示“贪吃蛇”入口。
- 点击项目行里的“新建任务 / 新聊天”后，等 Codex 真正建立任务，再自动触发 `Command+T` 分屏。

Codex 的空白新任务落地页本身不接受 `Command+T`；因此自动分屏会等首条任务建立后再执行，不会在空白页硬发无效按键。

后续页面增强在本仓迭代，并保持 `globalThis.__codexPlusSkill.status()` 可读回 `installed` 和 `version`。
