/**
 * session-insights — worktree management, daily journal, and cross-session search.
 *
 * Commands:
 *   /worktree new <name> [--open] | list | remove <name> [--force]
 *   /daily [date] [--week] [--yes]
 *   /history <keyword> [--limit N]
 *
 * Everything is read-only against `~/.pi/agent/sessions/` and the repository; the only
 * writes are `docs/journal/*.md` (by /daily) and the index cache under
 * `~/.pi/agent/cache/session-insights/`.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { dailyCommand } from "./daily.ts";
import { historyCommand } from "./history.ts";
import { worktreeCommand } from "./worktree.ts";

export default function sessionInsights(pi: ExtensionAPI): void {
	pi.registerCommand("daily", {
		description: "生成工作日报/周报（会话 + git 提交 + token 用量）",
		handler: async (args, ctx) => dailyCommand(pi, ctx, args),
	});

	pi.registerCommand("history", {
		description: "跨会话全文搜索，选中后切换会话",
		handler: async (args, ctx) => historyCommand(pi, ctx, args),
	});

	pi.registerCommand("worktree", {
		description: "创建 / 列出 / 删除 git worktree",
		handler: async (args, ctx) => worktreeCommand(pi, ctx, args),
	});
}
