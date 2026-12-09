/**
 * web_search 搜索记录：按 workspace 存 JSONL（<cwd>/.pi/web-search-history.jsonl），
 * 每行一次成功搜索（query、会话 id、时间、结果、耗时）。/websearch 面板据此展示
 * 当前会话与当前 workspace 的消耗与结果，供用户浏览。DeepSeek 只对 HTTP 200 且
 * 结果非空的请求计费，因此每条记录对应一次确定的扣费。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { CONFIG_DIR_NAME, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import type { SearchResult } from "./search.ts";

/** DeepSeek 计费单价：$0.75 每 1000 次成功请求。 */
export const SEARCH_COST_USD = 0.00075;

export type HistoryKind = "search" | "fetch";

export interface SearchHistoryEntry {
	id: string;
	/** 记录发生时的 pi 会话 id */
	session: string;
	/** 完成时间（epoch ms） */
	ts: number;
	/** search 存关键词，fetch 存 URL */
	query: string;
	elapsedMs: number;
	/** 计费来源：search 或 fetch（DeepSeek 两者同价） */
	kind: HistoryKind;
	results: SearchResult[];
}

function historyFile(cwd: string): string {
	return path.join(cwd, CONFIG_DIR_NAME, "web-search-history.jsonl");
}

/** 追加一条搜索记录。单行 append；坏行在读取时跳过。 */
export async function recordSearch(cwd: string, entry: SearchHistoryEntry): Promise<void> {
	const file = historyFile(cwd);
	await fs.promises.mkdir(path.dirname(file), { recursive: true });
	await withFileMutationQueue(file, async () => {
		await fs.promises.appendFile(file, JSON.stringify(entry) + "\n", "utf8");
	});
}

/** 读取全部记录，旧到新。文件可手工编辑，属信任边界：字段逐个校验，坏行跳过。 */
export function loadHistory(cwd: string): SearchHistoryEntry[] {
	let content: string;
	try {
		content = fs.readFileSync(historyFile(cwd), "utf8");
	} catch {
		return [];
	}
	const entries: SearchHistoryEntry[] = [];
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const raw: unknown = JSON.parse(trimmed);
			if (typeof raw !== "object" || raw === null) continue;
			const record = raw as Record<string, unknown>;
			if (
				typeof record.id !== "string" ||
				typeof record.session !== "string" ||
				typeof record.ts !== "number" ||
				typeof record.query !== "string" ||
				typeof record.elapsedMs !== "number" ||
				!Array.isArray(record.results)
			) {
				continue;
			}
			const results: SearchResult[] = [];
			for (const item of record.results) {
				if (typeof item !== "object" || item === null) continue;
				const result = item as Record<string, unknown>;
				if (typeof result.title !== "string" || typeof result.url !== "string" || typeof result.snippet !== "string") continue;
				results.push({ title: result.title, url: result.url, snippet: result.snippet });
			}
			// kind 是后加的字段：旧记录没有，默认按 search 计。
			const kind = record.kind === "fetch" ? "fetch" : "search";
			entries.push({
				id: record.id,
				session: record.session,
				ts: record.ts,
				query: record.query,
				elapsedMs: record.elapsedMs,
				kind,
				results,
			});
		} catch {
			// 坏行：跳过，不崩溃
		}
	}
	return entries;
}

/** 按次数计的花费，格式化到 0.0001 美元。 */
export function formatCost(count: number): string {
	return `$${(count * SEARCH_COST_USD).toFixed(4)}`;
}

function pad(value: number): string {
	return value.toString().padStart(2, "0");
}

/** 本地时间的 MM-DD HH:mm，用于记录列表标签。 */
export function formatTime(ts: number): string {
	const date = new Date(ts);
	return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function truncate(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** 记录列表里的一行标签。fetch 记录的 query 是 URL，所以放宽截断并标注类型。 */
export function entryLabel(entry: SearchHistoryEntry): string {
	const kindMark = entry.kind === "fetch" ? "抓取" : "搜索";
	return `[${formatTime(entry.ts)}] ${kindMark} ${truncate(entry.query, entry.kind === "fetch" ? 48 : 32)}（${entry.results.length} 条，${formatCost(1)}）`;
}

/** 一条记录的详情：query、会话、耗时、花费与全部结果。 */
export function entryDetail(entry: SearchHistoryEntry): string {
	return [
		`时间：${formatTime(entry.ts)}（${entry.kind === "fetch" ? "DeepSeek 抓取" : "web_search"}）`,
		`query：${entry.query}`,
		`会话：${entry.session}`,
		`耗时：${(entry.elapsedMs / 1000).toFixed(1)}s；结果 ${entry.results.length} 条（${formatCost(1)}）`,
		"",
		...entry.results.map((result, index) => `${index + 1}. ${result.title}\n   URL: ${result.url}\n   摘要: ${truncate(result.snippet, 120) || "（无）"}`),
	].join("\n");
}
