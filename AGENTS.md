# Codex Plus 迁移记录

**交付与验收**　验安装版目标窗口、角色和动作，重载后复核绑定，拒绝过期上下文。

主管说明目标、交付物、验收场景、授权边界和原承办人，复用仍有效的证据。专员自主选择方法，遇到失败先查因、修正并复验，回报实测结果和未验项。主管对照原需求验收，只退回有具体影响的问题。保留原写入权和暂停状态。 涉及历史办公室岗位的条款按现行团队规则办理，不再向已撤销岗位派工。

## 团队项目职位与协作入口

- 本仓负责 Codex Plus 页面增强源码、Skill 清单、安装脚本和质量验证。项目**主管**统筹原 Issue、方案与结果交付；项目**专员**负责获准的具体工作、质量验证和真实交付证据。
- 用户战略议事与团队通则经 **ChatGPT 办公室**主管（Bot）／专员办理；跨组织公文由 GitHub Issue／PR 传递，项目组内部在实际授权范围使用 A2A。
- 团队正本：[Cabinet/TEAM.md](https://github.com/smart-shadow/Cabinet/blob/main/TEAM.md)；跨端版本：[同步规范](https://github.com/smart-shadow/Cabinet/blob/main/organization/source-sync.md)。
- 本项目为活动项目。项目生命周期与真实绑定依据原 Issue、当前 writer 及官方运行配置确认。

## 当前边界

- `skill/` 是受管 Codex 页面增强的唯一源码入口，安装到 `~/.agents/skills/codex-plus`。
- Smart Shadow App 只保留唯一宿主、窗口启动、CDP 注入和通用 Skill 加载器。
- 页面设置、消息时间、`Command+T`、项目新任务自动分屏和入口调整在本仓修改、测试、安装并重载。
- 只有宿主启动、窗口所有权、CDP 接口或 App 内展示变化才修改 Smart Shadow App。
- 不创建第二个受管 Codex 宿主、窗口或个人专用安装副本。

## iOS 真机测试入口

- 真实 iPhone／iPad 的调试和验收只使用 Ghosthand Skill／CLI 的截图、设备端 OCR、点击、滑动、输入和日志能力。
- 禁止 XCUITest、XCUIAutomation、Appium／WDA 或其他 UI Automation 操作真机。Simulator 的 Swift Testing、单元／集成测试和必要语义 UI 测试可以运行，但不能替代真机证据。
- Ghosthand 不可用、设备未连接或签名／配对失败时，按工具故障记录并停止受影响旅程，禁止回退到 UI Automation。
- 真机证据至少记录 Ghosthand 版本、实际设备与 OS、构建号、目标旅程、关键截图／OCR、操作结果和未验项。
- 团队正本见 Cabinet `main@b7cae285900c6a9c07f1cf4f7843539d0b6ba06c` 的 [TEAM.md §7「iOS 真机测试入口」](https://github.com/smart-shadow/Cabinet/blob/b7cae285900c6a9c07f1cf4f7843539d0b6ba06c/TEAM.md#ios-真机测试入口)。

Skill 源码、安装目录和受管页面保持单一 writer。源码、测试、安装和真实页面分别留证，不互相冒充。

编辑前检查 Git 状态，保留无关改动及既有未跟踪文件，不新建工作树。公开文稿与提交元数据统一使用 felixlark，私人运行证据保留在受控记录中。

## 发布合约

- Skill 发布统一执行 `./scripts/test` 和 `./scripts/install-skill`。`install-skill` 安装完成后必须通过 Smart Shadow 保留的「操作 → 重载 Codex Plus」菜单项或后续稳定等效入口触发重载，不能依赖已移除的顶栏按钮，不能把“已安装”当作“已生效”。
- 只有入口返回 `Codex Plus <清单版本> 已重载`，本次发布才算进入运行态。Smart Shadow 未运行、受管 Codex 页面未就绪、菜单项不可用、找不到入口或等待超时时，发布保持未完成，并保留实际错误。
- 自动重载失败时，由当前结果负责人恢复 Smart Shadow 和受管 Codex 后重试，不要求用户代点。纯 Skill 发布不重建或重新安装 Smart Shadow App。

[Skill 源码回归迁移](docs/skill-migration-20261201.md)

[历史迁移与退役记录](docs/retirement.md)
