/**
 * /history — full-text search across every stored session.
 *
 * Reads all session JSONL files through the incremental index (mtime + size cache under
 * the agent dir), so only changed files are re-parsed. Session files themselves are
 * opened read-only and never rewritten.
 */

import { samePath } from "./git.ts";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { formatDateTime, loadSessionIndex, sessionLabel, type SessionRecord } from "./sessions.ts";

interface HistoryHit {
	record: SessionRecord;
	matches: number;
	snippet: string;
	firstMatchAt: number;
}

const DEFAULT_LIMIT = 10;
const MAX_SNIPPET = 120;

const HISTORY_COMPLETIONS = [
	{ value: "--limit", label: "--limit", description: "最多显示 N 条（默认 10，上限 50）" },
];

/** Complete `/history` flags. Keywords are free-form, so they get no candidates. */
export function historyCompletions(prefix: string): { value: string; label: string; description?: string }[] | null {
	const lastToken = prefix.trimStart().split(/\s+/).pop() ?? "";
	if (!lastToken.startsWith("-")) return null;
	const matches = HISTORY_COMPLETIONS.filter((item) => item.value.startsWith(lastToken));
	return matches.length > 0 ? matches : null;
}

function emit(ctx: ExtensionCommandContext, text: string, type: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI) ctx.ui.notify(text, type);
	else console.log(`[history] ${text}`);
}

function collapseWhitespace(value: string): string {
	return value.replace(/\s+/g, " ").trim();
}

function buildSnippet(text: string, index: number, keywordLength: number): string {
	const padding = 40;
	const start = Math.max(0, index - padding);
	const end = Math.min(text.length, index + keywordLength + padding);
	const prefix = start > 0 ? "…" : "";
	const suffix = end < text.length ? "…" : "";
	const snippet = `${prefix}${collapseWhitespace(text.slice(start, end))}${suffix}`;
	return snippet.length > MAX_SNIPPET ? `${snippet.slice(0, MAX_SNIPPET - 1)}…` : snippet;
}

function findHits(records: SessionRecord[], keyword: string): HistoryHit[] {
	const needle = keyword.toLowerCase();
	const hits: HistoryHit[] = [];
	for (const record of records) {
		let matches = 0;
		let snippet = "";
		let firstMatchAt = 0;
		for (const message of record.messages) {
			const haystack = message.text.toLowerCase();
			let from = 0;
			let index = haystack.indexOf(needle, from);
			while (index !== -1) {
				matches += 1;
				if (!snippet) {
					snippet = buildSnippet(message.text, index, needle.length);
					firstMatchAt = message.timestamp;
				}
				from = index + needle.length;
				index = haystack.indexOf(needle, from);
			}
		}
		if (matches > 0) hits.push({ record, matches, snippet, firstMatchAt });
	}
	hits.sort((a, b) => (b.record.endedAt || 0) - (a.record.endedAt || 0));
	return hits;
}

function formatHit(index: number, hit: HistoryHit, cwd: string): string {
	const parts = [
		`${index + 1}. ${sessionLabel(hit.record)}`,
		formatDateTime(hit.firstMatchAt || hit.record.endedAt),
		`${hit.record.messageCount} 条`,
		`${hit.matches} 处`,
	];
	if (hit.record.cwd && !samePath(hit.record.cwd, cwd)) parts.push(`目录: ${hit.record.cwd}`);
	// Single line: the select list renders one line per option.
	return `${parts.join(" · ")} — ${hit.snippet}`;
}

export async function historyCommand(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	args: string,
): Promise<void> {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	let limit = DEFAULT_LIMIT;
	const keywords: string[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token === "--limit" || token === "-n") {
			const value = Number(tokens[i + 1]);
			if (Number.isFinite(value) && value > 0) limit = Math.min(Math.floor(value), 50);
			i += 1;
			continue;
		}
		keywords.push(token);
	}
	const keyword = keywords.join(" ").trim();
	if (!keyword) {
		emit(ctx, "用法: /history <关键词> [--limit N]", "error");
		return;
	}

	let sessionFile: string | undefined;
	try {
		sessionFile = ctx.sessionManager.getSessionFile();
	} catch {
		sessionFile = undefined;
	}

	const index = loadSessionIndex(sessionFile);
	const hits = findHits(index.records, keyword);
	if (hits.length === 0) {
		emit(ctx, `没有找到包含 "${keyword}" 的会话（已扫描 ${index.records.length} 个会话）。`, "info");
		return;
	}

	const shown = hits.slice(0, limit);
	const title = `"${keyword}" 命中 ${hits.length} 个会话（扫描 ${index.records.length} 个，索引复用 ${index.cachedFiles} 个）`;
	if (!ctx.hasUI) {
		const lines = [title];
		for (let i = 0; i < shown.length; i++) lines.push(formatHit(i, shown[i], ctx.cwd));
		emit(ctx, lines.join("\n"));
		return;
	}

	const options = shown.map((hit, i) => formatHit(i, hit, ctx.cwd));
	const choice = await ctx.ui.select(title, options);
	if (!choice) return;
	const selectedIndex = options.indexOf(choice);
	const hit = selectedIndex >= 0 ? shown[selectedIndex] : undefined;
	if (!hit) return;
	try {
		await ctx.switchSession(hit.record.path);
	} catch (error) {
		emit(ctx, `切换会话失败: ${error instanceof Error ? error.message : String(error)}`, "error");
	}
}
