/**
 * The web_search tool: a keyword query returns a short numbered list of results
 * (title, URL, snippet). Failures come back as structured error text
 * (`[web_search error] <kind>: <message>`) so the model can explain them to the user
 * instead of the session hanging or surfacing a raw exception.
 */

import { Type } from "typebox";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type SearchOutcome, searchWeb, MAX_QUERY_CHARS } from "./search.ts";
import { recordSearch } from "./search-history.ts";
import { isSearchEnabled } from "./search-toggle.ts";
import { WebRequestError } from "./request-text.ts";

const DEFAULT_RESULT_COUNT = 5;
const MAX_RESULT_COUNT = 10;

const WebSearchParams = Type.Object({
	query: Type.String({ description: "搜索关键词，例如：Node.js 22 发布说明" }),
	count: Type.Optional(
		Type.Integer({
			description: `返回的结果条数，1-${MAX_RESULT_COUNT}（默认 ${DEFAULT_RESULT_COUNT}）`,
			minimum: 1,
			maximum: MAX_RESULT_COUNT,
		}),
	),
});

/** Machine-readable result for the declared outputSchema; error results leave it unset. */
const WebSearchOutput = Type.Object({
	query: Type.String(),
	source: Type.String(),
	results: Type.Array(Type.Object({ title: Type.String(), url: Type.String(), snippet: Type.String() })),
});

export interface WebSearchDetails {
	query: string;
	source?: string;
	resultCount: number;
	errorKind?: string;
}

function formatResults(outcome: SearchOutcome): string {
	if (outcome.results.length === 0) {
		return `web_search（来源: ${outcome.source}）没有找到匹配的结果。请尝试更换或简化关键词。`;
	}
	const lines = outcome.results.map((result, index) => `${index + 1}. ${result.title}\n   URL: ${result.url}\n   摘要: ${result.snippet || "（无）"}`);
	return [
		`web_search（来源: ${outcome.source}）共 ${outcome.results.length} 条结果：`,
		"",
		...lines,
		"",
		"提示: 用 web_fetch 打开其中一条 URL 可获取页面正文。",
	].join("\n");
}

function errorResult(query: string, error: unknown): AgentToolResult<WebSearchDetails> {
	const kind = error instanceof WebRequestError ? error.kind : "error";
	const message = error instanceof Error ? error.message : String(error);
	return {
		content: [
			{
				type: "text",
				text: `[web_search error] ${kind}: ${message}\n搜索暂时不可用。请向用户说明原因；除非用户要求，否则不要盲目重试。`,
			},
		],
		details: { query, resultCount: 0, errorKind: kind },
		isError: true,
	};
}

export function createWebSearchTool(): ToolDefinition<typeof WebSearchParams, WebSearchDetails> {
	return {
		name: "web_search",
		label: "Web 搜索",
		description:
			"在互联网上搜索（DeepSeek 搜索 API）。返回带标题、URL 和摘要的结果列表（默认 5 条，最多 10 条）。" +
			"需要查找资料时先用它找到来源，再用 web_fetch 打开具体页面阅读。" +
			"该工具按成功请求计费，默认禁用：仅在用户于 /websearch 面板启用后可用，未启用时返回 [web_search error] disabled。",
		promptSnippet: "web_search: 按关键词搜索网页，返回带 URL 的结果列表（需用户先在 /websearch 启用）",
		promptGuidelines: ["需要联网查找当前信息时，先用 web_search 搜索，再用 web_fetch 打开返回的 URL 阅读正文并注明来源。web_search 未启用时不要重试，直接向用户说明。"],
		parameters: WebSearchParams,
		outputSchema: WebSearchOutput,
		annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
		execute: async (toolCallId, params, signal, _onUpdate, ctx) => {
			const query = params.query.trim();
			if (query === "") {
				return errorResult(query, new WebRequestError("invalid_input", "query 不能为空"));
			}
			// The API counts the query in Unicode code points (an emoji is one character).
			if ([...query].length > MAX_QUERY_CHARS) {
				return errorResult(query, new WebRequestError("invalid_input", `query 超过 ${MAX_QUERY_CHARS} 字符上限，请缩短后重试`));
			}
			// 计费守卫：每次调用都检查开关（可能在会话中被 /websearch 切换）。
			if (!isSearchEnabled()) {
				return errorResult(
					query,
					new WebRequestError("disabled", "web_search 未启用（DeepSeek 搜索按成功请求计费）。请告知用户运行 /websearch 启用后再试，不要自行重试。"),
				);
			}
			try {
				const started = Date.now();
				const outcome = await searchWeb(query, Math.min(params.count ?? DEFAULT_RESULT_COUNT, MAX_RESULT_COUNT), signal);
				// 记录供 /websearch 面板展示；历史写失败不影响已成功的搜索结果。
				await recordSearch(ctx.cwd, {
					id: toolCallId,
					session: ctx.sessionManager.getSessionId(),
					ts: started,
					query,
					elapsedMs: Date.now() - started,
					kind: "search",
					results: outcome.results.map((result) => ({ ...result })),
				}).catch(() => {});
				return {
					content: [{ type: "text", text: formatResults(outcome) }],
					details: { query, source: outcome.source, resultCount: outcome.results.length },
					structuredContent: { query, source: outcome.source, results: outcome.results.map((result) => ({ ...result })) },
				};
			} catch (error) {
				return errorResult(query, error);
			}
		},
	};
}
