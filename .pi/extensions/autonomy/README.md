# autonomy 扩展（实践 07/08 · 模块 C：自主执行闭环）

为课程版 Pi（基线 `c3cc91632`，Pi 1.5.2）提供"计划 → 审批 → 自动执行 → 状态展示"闭环。纯扩展实现，不改 Pi 源码。任务 Issue：`fishplasma/pi-hunnu-2026#7`（plan）、`#8`（goal）、需求 Issue：`#1`。

## 功能

| 命令 / 工具 | 作用 |
|---|---|
| `/plan` | 切换 plan 模式：禁用 `edit`/`write`/`powershell`，bash 只放行只读白名单；模型用 `ask_question` 向用户提问细化边界，回复须以 `Plan:` 编号列表收尾 |
| 审批界面 | 模型产出计划后弹出选择：批准并执行 / 退回修改 / 暂不处理；批准后恢复完整工具，按步执行 |
| `[DONE:n]` | 执行中模型用 `[DONE:n]` 标记完成的步骤，widget 与计划文件同步进度；模型说 "all steps complete" 也算收尾 |
| `.pi/plans/YYYY-MM-DD-<主题>.md` | 每个计划落盘：状态（draft/executing/complete/abandoned）、步骤勾选、被拦截命令记录；`/status` 无活动计划时展示最近一份 |
| `/goal [--max-turns N] [--max-cost 美元] [--verify [--judge-model provider/model]] <目标>` | 设定目标后自动续跑：每轮结束若未完成则自动追加"[goal] 第 n/N 轮"消息；模型调用 `goal_complete` 显式报告完成；轮次或费用触顶自动停止并汇报最近进展 |
| `/goal off` | 立即停止续跑；Escape 中断同样停止（不会把续跑消息残留到队列） |
| `--verify` | 完成报告交给第二个模型判卷（PASS/FAIL）；冲突时询问用户是继续推进还是接受完成 |
| `ask_question`（工具） | 模型可随时向用户提问（选项 + 自由输入，最多 5 题）；`-p` 等无界面模式下提示模型自行假设并继续 |
| `goal_complete`（工具） | 模型显式报告目标完成；`-p` 模式下同样受轮次/费用上限保护 |
| `/status` [on\|off] | 一键查看当前计划与 goal；`off/on` 关闭或打开编辑器上方常驻 widget（两个功能共用一条，不叠放） |

## 启动

扩展位于 `.pi/extensions/autonomy/`，项目本地自动发现（本仓库已在信任列表）。从源码运行：

```powershell
.\pi-test.bat                      # 交互模式；/plan、/goal、/status 可直接使用
.\pi-test.bat -p "目标文本" --goal  # 非交互模式：--goal/--plan 要放在提示词后面
.\pi-test.bat -p "任务描述" --plan  # 非交互 plan：产出草稿到 .pi/plans/，无审批（无界面）
```

注意：CLI 对未知 `--` 旗标会吞掉其后第一个非旗标参数，所以 `pi -p --goal "文本"` 不生效，必须写 `pi -p "文本" --goal`（交互模式无此问题，直接 `/goal 文本`）。

## 文件结构

```
.pi/extensions/autonomy/
├── index.ts          # 入口：装配各模块，共享一个状态 widget
├── ask-question.ts   # ask_question 工具（选项 + 自由输入；无界面降级）
├── plan-mode.ts      # /plan 状态机：只读门禁、审批、执行进度
├── plan-utils.ts     # 官方示例的步骤解析与 bash 白名单（原样复制，未改动）
├── plan-file.ts      # .pi/plans/ 计划文件的读写与解析
├── goal.ts           # /goal 自动续跑、goal_complete、上限保护
├── goal-judge.ts     # --verify 的判卷模型调用
├── status-command.ts # /status 命令与 widget 开关
├── status-view.ts    # 单 widget 多分段视图
├── notice.ts         # 计划批准/完成、goal 收尾的通知卡片（只显示，不进模型上下文）
├── messages.ts       # 助理消息读取与花费统计
└── tsconfig.json     # 独立类型检查：npx tsc -p .pi/extensions/autonomy
```

状态说明：plan 状态随会话持久化（`appendEntry`），恢复会话时规划阶段自动恢复只读工具集、执行阶段自动恢复完整工具集；goal 是会话内状态，会话切换即结束（收尾卡片在旧会话里）。

## 测试

`packages/coding-agent/test/autonomy-extension.test.ts`（27 个用例，faux provider，不调真实 API）：

```bash
cd packages/coding-agent
node ../../node_modules/vitest/dist/cli.js --run test/autonomy-extension.test.ts
```

覆盖：ask_question 问答与无界面降级；plan 的只读拦截与记录、缺 Plan 段重试、退回修改、审批后执行与 `[DONE:n]` 进度、中断续跑、会话恢复；goal 的续跑/goal_complete/轮次上限/费用预算/中断与 /goal off/判卷三种分支/-p 保护；/status 与 widget 开关；计划文件与解析纯函数。

## 设计取舍

- 提示词注入走系统提示词 `sections`（`autonomy-plan` / `autonomy-goal`），退出后自动消失，不留残段；同一次 prompt 的续跑（followUp）不会触发 `before_agent_start`，所以批准计划的执行指令改从 `agent_settled` 发出，保证新段落在下一个请求生效。
- plan 白名单沿用官方示例（`examples/extensions/plan-mode/utils.ts`）逐字复制，便于对照评审；额外禁用 `powershell`（无只读白名单，Windows 上是缺口）。
- goal 续跑挂在 `agent_end`（此时仍在 streaming，`deliverAs: "followUp"` 入队）；真正的收尾（中断/出错）挂在 `agent_settled`，避免与 Pi 自身的重试机制抢跑。
- `hasUI` 决定交互路径：`-p`/json 模式下 ask_question 降级为"自行假设"，审批跳过（草稿保留），`/goal` 命令拒绝启动（改用 `--goal` 旗标），判卷冲突默认继续推进。
