/**
 * The web_fetch tool: fetch a URL and return the page's readable text, not raw HTML.
 *
 * HTML goes through the lightweight extractor, text-like content passes through, binaries are
 * rejected. Download, timeout, and output length are all capped, and truncation is stated in the
 * result text so the model knows it saw a partial page.
 */

import { Type } from "typebox";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { deepseekFetch } from "./search.ts";
import { recordSearch } from "./search-history.ts";
import { isSearchEnabled } from "./search-toggle.ts";
import { htmlToText } from "./html-text.ts";
import { requestText, WebRequestError, type TextResponse } from "./request-text.ts";

const FETCH_TIMEOUT_MS = 15_000;
const MAX_FETCH_BYTES = 3_000_000;
const DEFAULT_MAX_CHARS = 20_000;
const MAX_CHARS_CAP = 50_000;

const WebFetchParams = Type.Object({
	url: Type.String({ description: "要抓取的绝对 http(s) URL" }),
	maxChars: Type.Optional(
		Type.Integer({
			description: `返回正文的最大字符数（默认 ${DEFAULT_MAX_CHARS}，上限 ${MAX_CHARS_CAP}）`,
			minimum: 1,
			maximum: MAX_CHARS_CAP,
		}),
	),
	provider: Type.Optional(
		Type.Union([Type.Literal("direct"), Type.Literal("deepseek")], {
			description:
				'抓取方式：direct（默认，本地提取正文，免费）；deepseek（官方抓取 API，返回 Markdown，对 JS 渲染页/中文页更好，按成功请求计费，需用户在 /websearch 启用）',
		}),
	),
});

/** Machine-readable result for the declared outputSchema; error results leave it unset. */
const WebFetchOutput = Type.Object({
	url: Type.String(),
	finalUrl: Type.String(),
	title: Type.String(),
	contentType: Type.String(),
	status: Type.Integer(),
	truncated: Type.Boolean(),
	length: Type.Integer(),
});

export interface WebFetchDetails {
	url: string;
	finalUrl?: string;
	title?: string;
	contentType?: string;
	status?: number;
	truncated: boolean;
	length: number;
	errorKind?: string;
}

function isHtmlContentType(contentType: string): boolean {
	return /text\/html|application\/xhtml/i.test(contentType);
}

function isTextContentType(contentType: string): boolean {
	return /^text\//i.test(contentType) || /json|xml|javascript|markdown/i.test(contentType);
}

function truncationNotice(limit: number, originalLength: number): string {
	return `[已截断] 正文超过 ${limit} 字符上限，仅保留前 ${limit} 字符（原始共 ${originalLength} 字符）。可通过 maxChars 参数提高上限（最大 ${MAX_CHARS_CAP}）。`;
}

function successResult(params: {
	url: string;
	response: TextResponse;
	title: string;
	text: string;
	truncated: boolean;
	originalLength: number;
	limit: number;
}): AgentToolResult<WebFetchDetails> {
	const length = params.text.length;
	const header = [
		params.title === "" ? undefined : `标题: ${params.title}`,
		`URL: ${params.response.finalUrl} (HTTP ${params.response.status}, ${params.response.contentType || "未知类型"})`,
		`正文 (${length} 字符):`,
	].filter((line) => line !== undefined);
	return {
		content: [
			{
				type: "text",
				text: [...header, params.text, ...(params.truncated ? ["", truncationNotice(params.limit, params.originalLength)] : [])].join("\n"),
			},
		],
		details: {
			url: params.url,
			finalUrl: params.response.finalUrl,
			title: params.title,
			contentType: params.response.contentType,
			status: params.response.status,
			truncated: params.truncated,
			length,
		},
		structuredContent: {
			url: params.url,
			finalUrl: params.response.finalUrl,
			title: params.title,
			contentType: params.response.contentType,
			status: params.response.status,
			truncated: params.truncated,
			length,
		},
	};
}

function errorResult(url: string, error: unknown): AgentToolResult<WebFetchDetails> {
	const kind = error instanceof WebRequestError ? error.kind : "error";
	const message = error instanceof Error ? error.message : String(error);
	return {
		content: [
			{
				type: "text",
				text: `[web_fetch error] ${kind}: ${message}\n该页面无法读取。请向用户说明原因，或改试 web_search 返回的其他来源。`,
			},
		],
		details: { url, truncated: false, length: 0, errorKind: kind },
		isError: true,
	};
}

export function createWebFetchTool(): ToolDefinition<typeof WebFetchParams, WebFetchDetails> {
	return {
		name: "web_fetch",
		label: "网页抓取",
		description:
			"抓取一个 URL 并返回页面的可读正文（标题 + 提取后的文本），而不是 HTML 源码。" +
			"HTML 会被提取为纯文本；纯文本/JSON/XML 直接返回；PDF 等二进制内容被拒绝。" +
			"下载上限 3MB，请求超时 15 秒，返回正文默认最多 20000 字符（maxChars 最多 50000），超长会截断并明示“已截断”。" +
			"优先抓取 web_search 返回的 URL。" +
			'provider 默认 direct（免费本地提取）；direct 提取失败（如 JS 渲染页）时，若用户已启用 web_search，可用 provider:"deepseek" 重试（DeepSeek 官方抓取，返回 Markdown，按成功请求计费）。',
		promptSnippet: "web_fetch: 抓取 URL 并返回提取后的页面正文（direct 免费默认；deepseek 路由计费，需用户启用）",
		parameters: WebFetchParams,
		outputSchema: WebFetchOutput,
		annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
		execute: async (toolCallId, params, signal, _onUpdate, ctx) => {
			const limit = Math.min(params.maxChars ?? DEFAULT_MAX_CHARS, MAX_CHARS_CAP);
			let url: URL;
			try {
				url = new URL(params.url.trim());
			} catch {
				return errorResult(params.url, new WebRequestError("invalid_input", `不是合法的绝对 URL：${params.url}`));
			}
			if (url.protocol !== "http:" && url.protocol !== "https:") {
				return errorResult(params.url, new WebRequestError("invalid_input", `仅支持 http/https，收到 ${url.protocol}`));
			}
			if (params.provider === "deepseek") {
				// 计费守卫：deepseek 路由按成功请求计费，与 web_search 共用 /websearch 的 opt-in。
				if (!isSearchEnabled()) {
					return errorResult(
						params.url,
						new WebRequestError(
							"disabled",
							"provider:\"deepseek\" 未启用（DeepSeek 抓取按成功请求计费）。请告知用户运行 /websearch 启用后再试，或改用默认的 direct 方式，不要自行重试。",
						),
					);
				}
				return fetchViaDeepSeek(toolCallId, params.url, url.href, limit, signal, ctx);
			}
			try {
				const response = await requestText(url.href, {
					timeoutMs: FETCH_TIMEOUT_MS,
					maxBytes: MAX_FETCH_BYTES,
					signal,
				});
				if (isHtmlContentType(response.contentType) || (response.contentType === "" && /^\s*</.test(response.body))) {
					return fetchHtml(params.url, response, limit);
				}
				if (isTextContentType(response.contentType) || response.contentType === "") {
					return fetchText(params.url, response, limit);
				}
				return errorResult(
					params.url,
					new WebRequestError("parse", `${url.href} 返回了暂不支持的内容类型 ${response.contentType}（仅支持 HTML 与文本类内容）`),
				);
			} catch (error) {
				return errorResult(params.url, error);
			}
		},
	};
}

/** DeepSeek 抓取路由：返回 Markdown 正文，成功后计入搜索历史（与搜索同价）。 */
async function fetchViaDeepSeek(
	toolCallId: string,
	rawUrl: string,
	url: string,
	limit: number,
	signal: AbortSignal | undefined,
	ctx: { cwd: string; sessionManager: { getSessionId(): string } },
): Promise<AgentToolResult<WebFetchDetails>> {
	try {
		const started = Date.now();
		const outcome = await deepseekFetch(url, signal);
		// 计入历史供 /websearch 展示花费；写失败不影响已成功的抓取。
		await recordSearch(ctx.cwd, {
			id: toolCallId,
			session: ctx.sessionManager.getSessionId(),
			ts: started,
			query: url,
			elapsedMs: Date.now() - started,
			kind: "fetch",
			results: [{ title: outcome.title || url, url, snippet: outcome.content }],
		}).catch(() => {});
		const truncated = outcome.content.length > limit;
		const text = truncated ? outcome.content.slice(0, limit) : outcome.content;
		return {
			content: [
				{
					type: "text",
					text: [
						`标题: ${outcome.title || url}`,
						`URL: ${url} (HTTP 200, DeepSeek 抓取, Markdown)`,
						`正文 (${text.length} 字符):`,
						text,
						...(truncated ? ["", truncationNotice(limit, outcome.content.length)] : []),
					].join("\n"),
				},
			],
			details: {
				url: rawUrl,
				finalUrl: url,
				title: outcome.title,
				contentType: "text/markdown",
				status: 200,
				truncated,
				length: text.length,
			},
		};
	} catch (error) {
		return errorResult(rawUrl, error);
	}
}

function fetchHtml(url: string, response: TextResponse, limit: number) {
	const page = htmlToText(response.body);
	if (page.text.length < 40) {
		return errorResult(
			url,
			new WebRequestError(
				"parse",
				`从 ${response.finalUrl} 仅提取到 ${page.text.length} 字符正文；页面可能由 JavaScript 渲染或有反爬措施。` +
					'若用户已启用 web_search，可用 provider:"deepseek" 重试本 URL。',
			),
		);
	}
	const truncated = page.text.length > limit;
	return successResult({
		url,
		response,
		title: page.title,
		text: truncated ? page.text.slice(0, limit) : page.text,
		truncated,
		originalLength: page.text.length,
		limit,
	});
}

function fetchText(url: string, response: TextResponse, limit: number) {
	const body = response.body.trim();
	const truncated = body.length > limit;
	return successResult({
		url,
		response,
		title: "",
		text: truncated ? body.slice(0, limit) : body,
		truncated,
		originalLength: body.length,
		limit,
	});
}
