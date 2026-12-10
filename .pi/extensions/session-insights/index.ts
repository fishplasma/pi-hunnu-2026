/**
 * session-insights — worktree management, daily journal, and cross-session search.
 *
 * Commands:
 *   /worktree new <name> [--reuse] [--shared-sessions] [--open] | list | remove <name> [--force] [--delete-branch]
 *   /daily [date] [--week] [--yes]
 *   /history <keyword> [--limit N]
 *
 * Everything is read-only against `~/.pi/agent/sessions/` and the repository; the only
 * writes are `docs/journal/*.md` (by /daily) and the index cache under
 * `~/.pi/agent/cache/session-insights/`.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { dailyCommand, dailyCompletions } from "./daily.ts";
import { historyCommand, historyCompletions } from "./history.ts";
import { worktreeCommand, worktreeCompletions } from "./worktree.ts";

export default function sessionInsights(pi: ExtensionAPI): void {
	pi.registerCommand("worktree", {
		description: "worktree：new <name> / list / remove <name>（git 工作目录管理）",
		getArgumentCompletions: (prefix) => worktreeCompletions(prefix),
		handler: async (args, ctx) => worktreeCommand(pi, ctx, args),
	});

	pi.registerCommand("daily", {
		description: "daily [日期] [--week]：生成工作日报/周报（会话 + git 提交 + token）",
		getArgumentCompletions: (prefix) => dailyCompletions(prefix),
		handler: async (args, ctx) => dailyCommand(pi, ctx, args),
	});

	pi.registerCommand("history", {
		description: "history <关键词>：跨会话全文搜索，选中后切换",
		getArgumentCompletions: (prefix) => historyCompletions(prefix),
		handler: async (args, ctx) => historyCommand(pi, ctx, args),
	});
}
