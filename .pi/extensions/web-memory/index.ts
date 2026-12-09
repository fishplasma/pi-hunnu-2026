/**
 * web-memory extension: web research tools plus cross-session project memory.
 *
 * - web_search: keyword query to DeepSeek's official Search API (title, URL, summary). The API is
 *   billed per successful request, so the tool is disabled by default; the /websearch panel opts
 *   in. The key is the same DeepSeek platform key as the AI Provider settings (auth.json
 *   `deepseek` entry), with the DEEPSEEK_API_KEY environment variable as a fallback.
 * - web_fetch: fetch a URL and return extracted readable text, never raw HTML, with a download
 *   cap, a timeout, an output cap, and an explicit truncation mark. The optional
 *   provider:"deepseek" route uses DeepSeek's Fetch API (Markdown output, billed, same gate).
 * - memory_write / memory_search: cross-session memory tools (workspace `<cwd>/.pi/memory/`,
 *   global `~/.pi/agent/memory/`). The model calls memory_write when the user says "remember ...";
 *   same key in one scope updates the entry.
 * - Injection: before every run, saved memories are appended to the system prompt (same mechanism
 *   as the official claude-rules.ts example) under a token budget. Over budget, the oldest entries
 *   are dropped first with a "part of the memories were not injected" notice. On key conflicts the
 *   workspace version wins and every entry is labeled with its source scope.
 * - /memory: browse, search, and delete memory entries in the fullscreen browser.
 *   /websearch: enable or disable the billed DeepSeek routes.
 *
 * All tools are ordinary registered tools, so --tools / --exclude-tools control them and they work
 * in every mode including -p. The extension registers no CLI flags, so --help stays at baseline
 * when it is not loaded.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerMemoryCommand } from "./memory-command.ts";
import { buildMemoryInjection, memoryBudgetTokens } from "./memory-inject.ts";
import { loadAllMemories } from "./memory-store.ts";
import { registerMemoryTools } from "./memory-tools.ts";
import { registerWebSearchCommand } from "./search-toggle.ts";
import { createWebFetchTool } from "./web-fetch-tool.ts";
import { createWebSearchTool } from "./web-search-tool.ts";

export default function (pi: ExtensionAPI): void {
	pi.registerTool(createWebSearchTool());
	pi.registerTool(createWebFetchTool());
	registerMemoryTools(pi);
	registerMemoryCommand(pi);
	registerWebSearchCommand(pi);

	// 每次运行前读取记忆文件（条目可能在本会话中被写入/删除），构建注入文本。
	pi.on("before_agent_start", async (event, ctx) => {
		const all = loadAllMemories(ctx.cwd);
		const injection = buildMemoryInjection(all, memoryBudgetTokens());
		if (!injection) return;
		return {
			systemPrompt: `${event.systemPrompt}\n\n${injection.prompt}`,
		};
	});

	pi.on("session_start", async (_event, ctx) => {
		const all = loadAllMemories(ctx.cwd);
		const total = all.workspace.length + all.global.length;
		if (total > 0) {
			ctx.ui.notify(`记忆：workspace ${all.workspace.length} 条 / global ${all.global.length} 条`, "info");
		}
	});
}
