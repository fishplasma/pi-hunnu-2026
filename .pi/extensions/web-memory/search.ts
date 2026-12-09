/**
 * Web search for web_search, via DeepSeek's official Search API.
 *
 * The API is billed per successful request (about $0.75 per 1000), so the tool is gated behind the
 * /websearch toggle (search-toggle.ts) and stays disabled until the user opts in. The key is the
 * same DeepSeek platform key used for chat: first the `deepseek` entry of the AI Provider settings
 * (~/.pi/agent/auth.json), then the DEEPSEEK_API_KEY environment variable.
 */

import { readStoredCredential } from "@earendil-works/pi-coding-agent";
import { requestText, WebRequestError } from "./request-text.ts";

export interface SearchResult {
	title: string;
	url: string;
	snippet: string;
}

export interface SearchOutcome {
	/** Which source answered: "deepseek". Reported to the model. */
	source: string;
	results: SearchResult[];
}

export const SEARCH_TIMEOUT_MS = 15_000;
export const MAX_SEARCH_BYTES = 1_000_000;
const DEEPSEEK_ENDPOINT = "https://api.deepseek.com/v1/tools/search";
const DEEPSEEK_FETCH_ENDPOINT = "https://api.deepseek.com/v1/tools/fetch";
const FETCH_TIMEOUT_MS = 30_000;
/** API contract: the query is limited to 128 Unicode characters. */
export const MAX_QUERY_CHARS = 128;

/** The DeepSeek platform key: AI Provider settings first (auth.json), then the environment. */
export function resolveDeepSeekApiKey(): string | undefined {
	const credential = readStoredCredential("deepseek");
	if (credential?.type === "api_key" && typeof credential.key === "string" && credential.key.trim() !== "") {
		return credential.key.trim();
	}
	return process.env.DEEPSEEK_API_KEY?.trim() || undefined;
}

/** Search the web; count is the result cap and is already within 1..10. */
export async function searchWeb(query: string, count: number, signal?: AbortSignal): Promise<SearchOutcome> {
	const apiKey = resolveDeepSeekApiKey();
	if (!apiKey) {
		throw new WebRequestError(
			"invalid_input",
			"未找到 DeepSeek 密钥：请在 AI Provider 设置中添加 deepseek（/login），或设置 DEEPSEEK_API_KEY 环境变量",
		);
	}
	const response = await requestText(DEEPSEEK_ENDPOINT, {
		method: "POST",
		body: JSON.stringify({ query, count }),
		headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
		timeoutMs: SEARCH_TIMEOUT_MS,
		maxBytes: MAX_SEARCH_BYTES,
		signal,
	});
	let payload: unknown;
	try {
		// Trust boundary: the payload comes from DeepSeek's API over TLS.
		payload = JSON.parse(response.body);
	} catch {
		throw new WebRequestError("parse", "DeepSeek 搜索返回了无法解析的 JSON");
	}
	const results = parseDeepSeekResults(payload, count);
	if (results.length === 0) throw new WebRequestError("parse", "DeepSeek 搜索未返回可解析的结果");
	return { source: "deepseek", results };
}

export interface DeepSeekFetchOutcome {
	title: string;
	/** 页面正文，DeepSeek 已转换为 Markdown。 */
	content: string;
}

/** Fetch one page through DeepSeek's Fetch API; billed like search, so it sits behind the same toggle. */
export async function deepseekFetch(url: string, signal?: AbortSignal): Promise<DeepSeekFetchOutcome> {
	const apiKey = resolveDeepSeekApiKey();
	if (!apiKey) {
		throw new WebRequestError(
			"invalid_input",
			"未找到 DeepSeek 密钥：请在 AI Provider 设置中添加 deepseek（/login），或设置 DEEPSEEK_API_KEY 环境变量",
		);
	}
	const response = await requestText(DEEPSEEK_FETCH_ENDPOINT, {
		method: "POST",
		body: JSON.stringify({ url }),
		headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
		timeoutMs: FETCH_TIMEOUT_MS,
		maxBytes: MAX_SEARCH_BYTES,
		signal,
	});
	let payload: unknown;
	try {
		// Trust boundary: the payload comes from DeepSeek's API over TLS.
		payload = JSON.parse(response.body);
	} catch {
		throw new WebRequestError("parse", "DeepSeek 抓取返回了无法解析的 JSON");
	}
	if (typeof payload !== "object" || payload === null) {
		throw new WebRequestError("parse", "DeepSeek 抓取返回了意外的响应结构");
	}
	const record = payload as Record<string, unknown>;
	const title = typeof record.title === "string" ? record.title.trim() : "";
	const content = typeof record.content === "string" ? record.content.trim() : "";
	if (content === "") throw new WebRequestError("parse", `DeepSeek 抓取未返回正文：${url}`);
	return { title, content };
}

/** `summary` is documented as 600-800 characters and written for models; keep it whole at most. */
const MAX_SNIPPET_CHARS = 800;

/**
 * Map the API's `results` array to search results. The model-oriented `summary` (600-800 chars)
 * is preferred over the UI-oriented `snippet`; entries without a string title and url are dropped.
 * URLs must parse as absolute http(s) and are deduplicated; empty titles fall back to a label.
 */
export function parseDeepSeekResults(payload: unknown, count: number): SearchResult[] {
	if (typeof payload !== "object" || payload === null) return [];
	const raw = (payload as { results?: unknown }).results;
	if (!Array.isArray(raw)) return [];
	const results: SearchResult[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		if (typeof entry !== "object" || entry === null) continue;
		const record = entry as Record<string, unknown>;
		if (typeof record.title !== "string" || typeof record.url !== "string") continue;
		let url: URL;
		try {
			url = new URL(record.url);
		} catch {
			continue;
		}
		if (url.protocol !== "http:" && url.protocol !== "https:") continue;
		if (seen.has(url.href)) continue;
		seen.add(url.href);
		const title = record.title.trim() || `来源 ${results.length + 1}`;
		const summary = typeof record.summary === "string" ? record.summary : "";
		const snippet = typeof record.snippet === "string" ? record.snippet : "";
		results.push({ title, url: url.href, snippet: (summary || snippet).slice(0, MAX_SNIPPET_CHARS) });
		if (results.length >= count) break;
	}
	return results;
}
