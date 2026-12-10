# session-insights

三个只读消费类命令，放在项目本地扩展目录，`/reload` 后可用（项目需已 trust）：

| 命令 | 作用 |
|---|---|
| `/worktree new <name> [--reuse] [--shared-sessions] [--open]` | 创建 worktree + 同名分支；分支已存在时询问（或 `--reuse`）是否复用它；打印的启动命令跟随当前构建 |
| `/worktree list` | 列出 worktree、分支、最近会话（会话名 / 时间 / 消息数） |
| `/worktree remove <name> [--force] [--delete-branch]` | 删除 worktree；默认保留分支，`--delete-branch` 一并删除；拒绝主工作树与当前工作树 |
| `/daily [date] [--week] [--yes]` | 聚合指定日/周的会话与 git 提交，写入 `docs/journal/` |
| `/history <keyword> [--limit N]` | 全量会话正文搜索，`ctx.ui.select` 选中后 `ctx.switchSession()` |

首次使用直接输入 `/worktree`（不带参数）会打印完整用法；输入 `/worktree ` 后空一格会弹出子命令补全，`new --` / `remove --` 会补出对应选项。

## 数据来源

- 会话：`~/.pi/agent/sessions/<encoded-cwd>/<timestamp>_<id>.jsonl`，只读解析；损坏行跳过。
  - 目录可用 `PI_CODING_AGENT_SESSION_DIR` 覆盖。
  - 每条 assistant 消息的 `usage`（`input`/`output`/`cacheRead`/`cacheWrite`/`cost.total`）用于 token 与费用。
  - 会话名取最后一条 `session_info` 条目的 `name`。
- Git：`pi.exec("git", [...])`，与官方 `git-checkpoint.ts` 同一机制。
- 索引缓存：`~/.pi/agent/cache/session-insights/sessions-index.json`，按文件 `mtimeMs + size` 增量复用；缓存损坏自动重建。

## 行为约定

- **只读**：不写任何会话文件；扫描不改 mtime。`/daily` 只写 `docs/journal/<date>.md` 或 `<ISO 周>.md`。
- **同日合并**：journal 文件末尾带一行隐藏的 `<!-- session-insights:data {...} -->`，重复运行按会话文件 basename 与提交 hash 去重合并。
- **模板**：`.pi/templates/daily.md`、`.pi/templates/weekly.md`，占位符 `{{title}}`、`{{label}}`、`{{range}}`、`{{generated_at}}`、`{{totals}}`、`{{sessions}}`、`{{commits}}`、`{{git_note}}`。没有模板时用内置格式。
- **非交互模式**：`/daily` 需要 `--yes` 才写文件（没有 UI 无法确认）；`/history`、`/worktree list` 直接打印文本。
- **cwd 不变**：pi 的会话 cwd 在创建时固定，扩展改不了当前进程目录，因此 `/worktree` 只打印新目录的启动命令，不做“原地切换”。
- **重名保护**：分支或 worktree 已存在、目标目录已存在时不会静默覆盖。分支存在但没有 worktree 挂载时（典型来源是 `remove` 保留了分支）：交互模式会询问是否复用该分支；脚本模式用 `--reuse`。
- **启动命令跟随当前构建**：从源码启动（`pi-test.sh` / `pi-test.bat`，进程里是 `packages/coding-agent/src/cli.ts`）时，提示里给的是同一个 `pi-test` 启动器；安装版才给 `pi`。避免退出后再进 worktree 时误开另一个版本的 pi。
- **会话目录**：默认各 worktree 独立（pi 按 cwd 分组）。`--shared-sessions` 会在启动命令里追加 `--session-dir <主工作树的会话目录>`，让两个 worktree 读写同一批会话；代价是 `/resume` 的"当前项目"列表会混入另一个分支的会话，是否采用由小组决定。
- **分支生命周期**：`remove` 默认保留分支（`git worktree remove` 的原生语义）；要连分支一起删，用 `--delete-branch`（未合并的分支需要 `--force` 才会 `-D`）。
- **未提交修改**：创建前 `git status --porcelain` 检测，有修改时 `ctx.ui.confirm`；`remove` 时目标不干净默认拒绝，`--force` 可强制。

## 已知限制

- token/费用只累加 **assistant 消息** 的 `usage`；`toolResult` 自带的 `usage` 不计入（不属于主上下文记账）。
- `/history` 是大小写无关的子串匹配，不支持正则；命中会话属于其他目录时，列表会标注 `目录:`，切换后 pi 会按该会话的 cwd 打开。
- journal 的同日合并依赖文件里的 `<!-- session-insights:data ... -->` 注释；手工重建该文件会失去历史合并数据。
- `--open` 只是尽力而为：Windows 用 `cmd start`、macOS 用 `osascript`、Linux 用 `x-terminal-emulator`，失败时退回打印命令。

## 验证

```bash
# 在项目根目录
/worktree               # 首次使用：打印完整用法
/worktree new feat-x
/worktree list
/worktree remove feat-x

/daily
/daily 2026-12-06 --week
/history compaction
```
