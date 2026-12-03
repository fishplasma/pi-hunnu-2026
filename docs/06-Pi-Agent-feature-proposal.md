# 实践 06｜分析 Pi Agent 的已有功能，提出小组需求

组织：fishplasma

仓库：https://github.com/fishplasma/pi-hunnu-2026

基线提交号：`c3cc91632d0a1950fb122605b190233f2aa0006e`

Pi 版本：1.5.2

## 任务一：运行原版，记录现状

基于我们对 Pi Agent 的分析，并核对 `packages/coding-agent/docs/` 里的相关文档，结果如下：

- 内置工具共 8 个：`read`、`bash`、`powershell`、`edit`、`write`、`grep`、`find`、`ls`（`src/core/tools/index.ts`）。
- **没有任何联网工具**（无 web search / web fetch）。
- **没有记忆机制**：AGENTS.md/CLAUDE.md 是用户手写的静态上下文文件。没有"agent 自主沉淀、跨会话复用"的项目记忆。
- **没有跨会话的正文全文搜索**。会话按 JSONL 树存储，**已内置** message tree、`/tree`、`/fork`、`/clone`、分支摘要（sessions.md:38-50）——这些方向不能再选。`/resume` 选择器能按会话名搜索。
- **没有按天跨会话的聚合视图**：用量统计只覆盖"当前会话"，底栏显示本次的上下文占用、累计 token 与费用，`/session` 显示当前会话统计。
- `git worktree` **只有兼容没有功能**：会话按工作目录分组存储（sessions.md:66），所以手动 `git worktree add + cd + pi` 天然可用，缺的是便利层。
- **没有 plan 模式**（README 明说 Pi 刻意不做，留给扩展生态）。无法向用户通过询问问题的方式细化边界。
- **没有 goal 自动续跑**：只有手动机制。

| 用户想完成什么 | 原版如何操作，实际结果是什么 | 哪些需求还无法完成，遇到了什么问题 |
|---|---|---|
| 开发中让 Pi 查官方文档、搜报错（联网） | 手动复制网页内容粘贴；或 `!curl <url>` 抓原始 HTML（噪声大、超长截断）；或按 docs/mcp.md 配第三方 MCP 服务 | 没有开箱即用的联网工具，模型无法自主"搜索→打开→提炼"，每步都要用户搬运 |
| 让 Pi 记住项目约定，下次别再交代 | 每次新会话人工重复交代，或手动维护 AGENTS.md | 无记忆机制，约定无法由 agent 自主沉淀与复用 |
| 找回"上周讨论过 X"的会话 | `/resume` 只按会话名搜；`/tree` 只在会话内导航 | 无跨会话正文搜索，只能人肉翻或写脚本 grep JSONL |
| 收工时汇总今天做了什么、token 花了多少 | `/session` 只看当前会话；`/export` 只导出单会话；git 提交要自己 `!git log` | 无按天跨会话聚合（会话列表 + git 提交 + token/费用），汇报全靠手工拼 |
| 多个 agent 并行开发互不干扰 | 手动 `git worktree add` + `cd` + `pi`（能用但零支持） | 无一条命令的 worktree 创建/列表/删除，无跨 worktree 会话可见性 |
| 长任务让 Pi 自己跑完，先看计划再动手 | 模型做一步就停，用户盯着敲"继续"（`Alt+Enter` 手动排队）；没有内置 plan 模式；无法向用户询问问题细化方案 | 无 goal 自动续跑循环；plan 只有官方示例，缺计划落盘与执行前审批；无法询问问题 |

## 任务二：撰写小组需求分析

我们是三人小队，可以直接划分为这三大块功能。

| 模块 | 成员 | 子功能 | 主题 |
|---|---|---|---|
| A：模型的信息入口 | jinsilong | A1 web_search/web_fetch、A2 memory（workspace/global） | 给模型喂外部知识（互联网 / 历史沉淀） |
| B：会话与 Git 数据消费 | wangyuanqin | B1 /history、B2 /daily（含 token 用量）、B3 git worktree | 只读消费会话 JSONL 与 git 数据 |
| C：自主执行闭环 | zouyanyi | C1 plan、C2 goal、C3 /status（summary） | 计划→自动执行→状态展示的闭环 |

### 场景、结果、触发方式、可以看到什么、交付范围、实现思路、验收条件

#### 模块 A：模型的信息入口（成员 A）

##### A1. `web_search` / `web_fetch` 联网工具

- **谁在什么场景需要什么**：开发者使用 Pi 写代码时，需要模型自己查第三方库文档、搜报错关键词，拿到带来源的结论。
- **触发方式**：对话中模型按需调用 `web_search`（关键词→结果列表）、`web_fetch`（URL→提炼正文）；用户直接说"搜一下……"即可。
- **用户看到什么**：转录区出现工具调用卡片（复用内置工具渲染器），随后模型给出带 URL 的总结。
- **交付范围**：一个扩展文件注册 2 个工具；搜索源优先无 Key 方案（DuckDuckGo HTML 端点），预留可选 API Key；HTML→正文轻量提取；结果条数与正文长度上限；超时与错误结构化返回；受 `--tools`/`--exclude-tools` 管控。不做：Key 管理界面、代理配置、缓存。
- **实现思路**：`pi.registerTool()`，不改源码。

**验收条件**
1. 正常：输入"搜索 Node.js 22 发布说明并总结"，模型自动调 `web_search` 返回 3–5 条带 URL 结果，并经 `web_fetch` 打开其中一条得到正文而非 HTML 源码。
2. 边界：断网或搜索源不可用时返回结构化错误文本，模型向用户解释，Pi 不挂起（有超时）；超长正文截断且明示"已截断"；`-xt web_search` 后工具不可用。
3. 回归：不加载扩展时 `./pi-test.sh --help` 与基线一致；`read`/`bash` 等内置工具行为不变；`-p` 非交互模式下工具同样可用。

##### A2. memory 项目记忆（workspace / global 双作用域）

- **谁在什么场景需要什么**：不想每次新会话都重复交代"本项目测试用 ./test.sh"之类约定的开发者。agent 把约定沉淀为记忆条目，后续会话自动带上。
- **触发方式**：对话中说"记住……"，模型调用 memory 写入工具；同时用户可以使用 `/memory` 命令浏览、检索、删除条目。
- **用户看到什么**：写入时工具卡片显示条目与作用域；新会话启动后模型直接"知道"约定；`/memory` 列表区分 workspace（`.pi/memory/`）与 global（`~/.pi/agent/memory/`）两栏。
- **交付范围**：写/查记忆的工具 + `before_agent_start` 注入（带 token 预算，超限按新旧截断并提示）+ `/memory` 浏览命令；workspace 与 global 冲突时 workspace 优先并在注入中标注来源。不做：记忆自动过期、跨项目同步、向量检索。
- **实现思路**：`pi.registerTool()` + `before_agent_start` 返回 `{ systemPrompt }` 追加记忆段（机制同官方 `claude-rules.ts`）+ `pi.registerCommand()`。

**验收条件**
1. 正常：说"记住：本项目测试用 ./test.sh"，模型写入 workspace 记忆；新开会话提问"怎么跑测试"，模型直接答 `./test.sh`；`/memory` 能看到该条目。
2. 边界：workspace 与 global 存在冲突条目时注入 workspace 版本且标注来源；记忆总量超 token 预算时按时间截断并提示"部分记忆未注入"；记忆文件含坏行时跳过不崩溃。
3. 回归：AGENTS.md/CLAUDE.md 的加载行为不变；不加载扩展时无注入、无 `/memory` 命令，其余命令不受影响。

#### 模块 B：会话与 git 数据消费（成员 B）

##### B1. `/history` 跨会话全文搜索（带增量索引）

- **谁在什么场景需要什么**：回头找"之前哪个会话讨论过 X / 改过 Y"的开发者。
- **触发方式**：`/history <关键词>`。
- **用户看到什么**：`ctx.ui.select` 列表：会话名、时间、消息数、命中片段预览；选中后 `ctx.switchSession()` 跳转。
- **交付范围**：一个扩展文件注册 1 个命令；首次全扫后落盘索引缓存，之后增量更新（几百个会话秒级出结果）；损坏行跳过。不做：正则/多关键词语法、索引持久化策略调优。
- **实现思路**：`pi.registerCommand()` + 会话目录 JSONL 只读解析 + `ctx.ui.select`。

**验收条件**
1. 正常：旧会话聊过"compaction"，新会话 `/history compaction` 列出该会话与命中片段，选中正确跳转。
2. 边界：无命中显示空态；数百会话目录数秒内出结果（增量索引生效）；JSONL 行损坏时跳过该行；索引缓存损坏时自动重建。
3. 回归：`/resume`、`/tree`、`/fork`、`/export` 行为不变；扫描纯只读，所有会话文件内容与 mtime 不变。

##### B2. `/daily` 工作日报（会话 + git 提交 + token 用量）

- **谁在什么场景需要什么**：要写日报/周报的学生与开发者。一条命令把今天所有会话（名称、消息数、时长、token/费用）和 git 提交汇成 Markdown。
- **触发方式**：`/daily [日期]`；生成前 `ctx.ui.confirm` 预览确认。
- **用户看到什么**：确认框列出聚合摘要；确认后生成 `docs/journal/YYYY-MM-DD.md` 并 `ctx.ui.notify` 提示路径。
- **交付范围**：token/费用从会话条目的 `usage` 字段（message-types.md）逐条累加；同日重复运行合并去重；升级支持日报/周报双粒度与自定义模板（`.pi/templates/`）。不做：定时自动生成、多仓库聚合。
- **实现思路**：会话目录只读聚合 + `pi.exec("git", ["log", ...])` + 文件写入，仅命令触发。

**验收条件**
1. 正常：一天两个会话且有过提交，`/daily` 确认后生成日报，含两个会话的名称/消息数/时长/token 与费用合计、提交列表。
2. 边界：当天无会话或无提交时对应区块显示"（无）"；非 git 目录降级为仅会话摘要；`usage` 缺失的条目计 0 不报错；同日二次运行合并且会话不重复。
3. 回归：`/export`、`/share`、`/session` 输出不受影响；会话 JSONL 只读；除 journal 文件外不改任何仓库文件。

##### B3. git worktree 支持

- **谁在什么场景需要什么**：想同时跑多个 agent 各占一个 worktree 互不干扰的开发者。基线手动两步可用但零支持。
- **触发方式**：`/worktree new <name>`、`/worktree list`、`/worktree remove <name>`。
- **用户看到什么**：`new` 创建 worktree + 分支后，提示 cd 路径并在新终端拉起 `pi`（或输出可复制命令）；`list` 显示各 worktree 的分支与最近会话。
- **交付范围**：创建/列表/删除 + 新终端拉起。
- **明确不做**："原地切换"，因为扩展改不了当前进程 cwd（会话 cwd 创建时定死）。合并辅助只做跨 worktree 分支 diff 预览的薄封装。
- **实现思路**：`pi.registerCommand()` + `pi.exec("git", ["worktree", ...])`（exec 机制同官方 `git-checkpoint.ts`）。已有未提交修改时创建前提示。

**验收条件**
1. 正常：`/worktree new feat-x` 成功创建 worktree 与分支，`/worktree list` 能看到它，按提示在新目录启动的 pi 拥有独立会话组。
2. 边界：同名 worktree/分支已存在时报错不覆盖；当前有未提交修改时先提示确认；非 git 仓库中命令给出不可用提示。
3. 回归：不加载扩展时无 `/worktree`；操作后当前工作区的 git 状态与文件不被改动；`/worktree remove` 拒绝删除当前所在 worktree 与主工作树。

#### 模块 C：自主执行闭环（成员 C）

##### C1. plan 模式

- **谁在什么场景需要什么**：想让 Pi 先只读探索、给出计划、人工确认后再动手的开发者。
- **触发方式**：`/plan` 切换（沿用官方示例：禁 edit/write、bash 只读白名单、`Plan:` 提取步骤、`[DONE:n]` 进度）。
- **用户看到什么**：计划产出后弹出审批界面（新增）：可查看、确认或退回修改；执行时 widget 显示步骤进度；计划与进度落盘 `.pi/plans/YYYY-MM-DD-<主题>.md`（新增）。
- **交付范围**：**消化官方 664 行示例**，只加两件事，计划落盘、执行前审批 UI；不重写 bash 白名单机器。
- **实现思路**：先制作 ask_question 询问问题的工具，禁用执行的工具，让Agent进入观察模式，再细化建模。

**验收条件**
1. 正常：`/plan` 后让模型分析并出计划 → 审批界面确认 → 恢复完整工具按步执行，widget 实时显示 `[DONE:n]` 进度，`.pi/plans/` 下有对应文件且进度同步更新。
2. 边界：模型未输出 `Plan:` 段时提示重试；执行中 Escape 中断后进度保留，可继续；白名单拦截 `rm`/`git push` 等并记录。
3. 回归：不进入 plan 模式时工具行为与基线一致；`/compact`、`/fork`、`/tree` 不受影响。

##### C2. `/goal` 自动续跑

- **谁在什么场景需要什么**：长任务不想盯着敲"继续"的用户。设定目标后 Pi 自动循环推进，直到模型报告完成或触发保护上限。
- **触发方式**：`/goal <目标文本>` 启动、`/goal off` 停止；模型侧注册 `goal_complete` 工具显式报告完成。
- **用户看到什么**：编辑器上方 widget 常驻显示：目标、第 N 轮/上限 M、累计花费；完成或触顶时停止并总结。
- **交付范围**：`agent_end` 钩子 + `pi.sendUserMessage(text, { deliverAs: "followUp" })` 续跑；迭代上限 + 费用预算双保险；可选小模型判卷（`ctx.modelRegistry.complete()`）核对"模型自报完成"，结论冲突时停下问人；`-p` 非交互模式同样受上限保护。
- **实现思路**：`pi.registerTool()` + `pi.on("agent_end")` + `pi.sendUserMessage()`（机制见官方 `send-user-message.ts`）。

**验收条件**
1. 正常：`/goal 修复所有 lint 错误` 后模型连续多轮自动推进，widget 轮次递增；模型调 `goal_complete` 后停止并输出总结。
2. 边界：达到迭代上限或费用预算时自动停并汇报当前进度；随时 Escape 或 `/goal off` 立即停止不再续跑；判卷与模型自报冲突时暂停询问用户。
3. 回归：goal 未激活时 `agent_end` 后不自动发任何消息（普通会话行为不变）；用户手动输入/`Alt+Enter` 排队消息优先于自动续跑；不加载扩展无 `/goal`。

##### C3. `/status` 一键查看当前 plan 与 goals（summary）

- **谁在什么场景需要什么**：想随时看清"当前计划到哪步、goal 跑到第几轮"的用户，不必翻记录。
- **触发方式**：`/status` 命令 + 编辑器上方常驻 widget。
- **用户看到什么**：当前计划步骤完成度（来自 `.pi/plans/` 状态）+ goal 状态（目标/轮次/花费）；两者都未激活时显示"无活动计划/目标"。
- **交付范围**：一条命令 + 一个 widget，只读 C1/C2 自产状态。不做：读会话历史（B 的地盘）、历史统计图。
- **实现思路**：`pi.registerCommand()` + `ctx.ui.setWidget()`，数据源为模块内共享状态。

**验收条件**
1. 正常：plan 执行中 + goal 运行时，`/status` 与 widget 均正确显示步骤完成度与 goal 轮次/花费。
2. 边界：两者都未激活显示空态；状态文件损坏时显示空态不崩溃。
3. 回归：只读不写（`.pi/plans/` 与 goal 状态无改动）；widget 关闭/开启不影响 plan 与 goal 运行；不加载扩展无 `/status`。

## 3. 正交性与并行演进（实践07 分工规则）

- **一人一模块一目录**：`.pi/extensions/web-memory/`（A）、`.pi/extensions/session-insights/`（B）、`.pi/extensions/autonomy/`（C）。目录内按子功能分文件；公共工具函数先目录内复用，跨目录需求先复制，确有必要再由组长统一抽取，避免三人同改一文件。
- **跨组边界约定**（组长定一次，全组遵守）：输出目录互不重叠——A 写 `.pi/memory/`，B 写 `docs/journal/`、history 索引缓存，C 写 `.pi/plans/` 与 goal 状态；B 对会话 JSONL 只读；C 的 status 不读 B 的索引；settings 配置键各用模块名前缀。
- **独立可验证**：每个模块都能单独 `pi -e <路径>` 加载演示，不依赖其他人进度；各子功能的三条验收条件即"完成定义"。
- **集成演示**（证明同装互不干扰）：A 查资料写代码 → C `/plan` 出计划审批后 `/goal` 自动跑 → B `/worktree` 开并行分支、`/history` 找回早上讨论 → C `/status` 看进度 → 收工 B `/daily` 出日报（含 token 花费）。
- **实现路线一致**：全部走扩展接口，不改 `packages/coding-agent` 源码。理由：扩展 API 已覆盖全部所需（工具注册、命令注册、系统提示注入、exec、生命周期事件、UI）；不改源码则上游升级、评审、三人合并最省事；课程考察点也是扩展能力。已识别并规避的"想改源码"冲动：B 想加核心搜索命令、C 想挂 shutdown 自动写报告、worktree 想原地切换 cwd——分别用扩展命令、命令触发、新终端拉起替代。
- **C 模块内部顺序**：先 goal（风险最高：完成判定、上限、可停性），plan 蹭官方示例起步，status 最后收尾。
