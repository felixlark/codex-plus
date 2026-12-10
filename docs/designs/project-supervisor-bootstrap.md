# 项目组主管自动建立

## 目标

项目首次出现在 Codex `project/list` 后，Codex Plus 自动创建该项目唯一的 `主管｜<项目>` 顶层任务，并绑定该项目的主管 heartbeat。任务模板、heartbeat 名称/频率、模型/档位、主管职责和既有项目基线策略只从 Cabinet `main/TEAM.md` 的机读合同读取。

## 单一正本

`TEAM.md` 的 `codex-plus-project-supervisor/v1` JSON 块是唯一模板。Codex Plus 不保存任务提示、heartbeat 频率或职责副本。运行时从本机 Cabinet 仓库执行：

1. `git fetch origin main`
2. `git rev-parse origin/main`
3. `git rev-parse origin/main:TEAM.md`
4. `git show origin/main:TEAM.md`

只读 Git 对象，不读取 Cabinet dirty 工作树。读取后解析合同，并记录 commit、blob、内容 SHA-256 和合同 SHA-256。

## 触发与基线

首次采用时，当前项目 ID 记为基线，不批量补建。此后新出现的项目进入 pending。合同 `scope.existingProjects=backfill` 时才处理全部既有项目。

基线、项目阶段和重试时间保存在 `codex-plus.supervisor-bootstrap.v1.state`。它只用于恢复和幂等，不是第二份项目登记；运行绑定仍写回项目 metadata。

## 幂等顺序

1. 项目级 Web Lock 串行化同一项目。
2. 优先按 metadata 的主管 thread ID 和 heartbeat automation ID 复用。
3. metadata 缺失时，按 projectId、标题、cwd 和 automation target 反查。
4. 用官方 `thread/start`、`thread/name/set`、`thread/metadata/update`、`thread/settings/update` 建立或修复主管任务，并读回顶层身份、projectId、模型和档位。
5. 用官方 `mcpServer/tool/call` 调用 `automation_update` 创建 heartbeat，并从 automation registry 读回 ID、target、rrule 和 status。
6. 合并写回项目 metadata 并读回。
7. 用稳定 marker 检查首轮提示是否已发送；未发送时用 `turn/start` 建立首轮任务，再读回 marker。

部分成功保留已读回对象和待补步骤；身份冲突、多个候选、策略失败或读写未知时不删除、不重建、不猜第二个对象。

## 证据分层

以下层级分别记录，不能互相替代：

- 策略 commit/blob/hash 读回
- 线程创建或复用、标题、projectId、模型和档位读回
- heartbeat ID、target、rrule 和 status 读回
- 项目 metadata 写回读回
- 首轮 marker 或 heartbeat 自然回合
- 主管实际消费、项目业务和用户验收
