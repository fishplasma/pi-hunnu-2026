import { Buffer } from "node:buffer";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decodeHtmlEntities, htmlFragmentToText, htmlToText } from "../../../.pi/extensions/web-memory/html-text.ts";
import { requestText, WebRequestError } from "../../../.pi/extensions/web-memory/request-text.ts";
import { parseDeepSeekResults, resolveDeepSeekApiKey } from "../../../.pi/extensions/web-memory/search.ts";
import type { SearchHistoryEntry } from "../../../.pi/extensions/web-memory/search-history.ts";
import { formatCost, loadHistory, recordSearch } from "../../../.pi/extensions/web-memory/search-history.ts";
import { isSearchEnabled, writeSearchEnabled } from "../../../.pi/extensions/web-memory/search-toggle.ts";
import { createWebFetchTool } from "../../../.pi/extensions/web-memory/web-fetch-tool.ts";
import { createWebSearchTool } from "../../../.pi/extensions/web-memory/web-search-tool.ts";

const toolContext = { mode: "print" } as never;

/** Text of a tool result's content; results may in principle carry images. */
function resultText(content: readonly (TextContent | ImageContent)[]): string {
	return content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

describe("web-memory html-text", () => {
	it("extracts title, drops scripts and comments, and decodes entities", () => {
		const page = htmlToText(
			`<html><head><title>Node.js &amp; Web</title><style>.a { color: red }</style></head>
			<body><!-- nav --><script>console.log("<p>not text</p>")</script>
			<h1>标题&#x4e00;</h1><p>第一段&lt;标签&gt;</p><ul><li>甲&nbsp;乙</li><li>丙</li></ul>
			<div>尾段<span>内联</span></div></body></html>`,
		);
		expect(page.title).toBe("Node.js & Web");
		expect(page.text).not.toContain("console.log");
		expect(page.text).not.toContain("color: red");
		expect(page.text).toContain("标题一");
		expect(page.text).toContain("第一段<标签>");
		expect(page.text).toContain("- 甲 乙");
		// Inline tags are stripped without adding spaces, which keeps CJK text intact.
		expect(page.text).toContain("尾段内联");
	});

	it("leaves unknown entities as written and handles decimal entities", () => {
		expect(decodeHtmlEntities("&nosuchentity; &#65; &#x42;")).toBe("&nosuchentity; A B");
	});

	it("collapses fragment whitespace", () => {
		expect(htmlFragmentToText("  a<b> b </b>\t c&nbsp;d ")).toBe("a b c d");
	});
});

describe("web-memory DeepSeek search", () => {
	let agentDir: string;
	let previousAgentDir: string | undefined;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "web-memory-search-"));
		previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		// Point auth.json at an empty temp dir so the test machine's own DeepSeek credential
		// cannot shadow the environment fallback under test.
		process.env.PI_CODING_AGENT_DIR = agentDir;
	});

	afterEach(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(agentDir, { recursive: true, force: true });
	});
	it("prefers the model-oriented summary, caps it, and falls back to the snippet", () => {
		const payload = {
			results: [
				{
					title: "第一条",
					url: "https://a.example/1",
					snippet: "短摘要",
					summary: "面向模型的长摘要",
					rerank_score: 2,
				},
				{ title: "第二条", url: "https://b.example/2", snippet: "只有短摘要" },
				{ title: "无摘要", url: "https://c.example/3" },
				{ title: "超长摘要", url: "https://d.example/4", summary: "x".repeat(900) },
			],
		};
		const results = parseDeepSeekResults(payload, 10);
		expect(results.slice(0, 3)).toEqual([
			{ title: "第一条", url: "https://a.example/1", snippet: "面向模型的长摘要" },
			{ title: "第二条", url: "https://b.example/2", snippet: "只有短摘要" },
			{ title: "无摘要", url: "https://c.example/3", snippet: "" },
		]);
		expect(results[3]!.snippet).toHaveLength(800);
	});

	it("drops malformed entries and honors the count cap", () => {
		const payload = {
			results: [
				{ url: "https://a.example/1", snippet: "缺标题" },
				"not an object",
				{ title: "正常", url: "https://b.example/2", summary: "摘要" },
				{ title: "超限", url: "https://c.example/3", summary: "摘要" },
			],
		};
		expect(parseDeepSeekResults(payload, 1)).toEqual([
			{ title: "正常", url: "https://b.example/2", snippet: "摘要" },
		]);
	});

	it("drops non-http(s) and unparseable URLs, deduplicates, and labels empty titles", () => {
		const payload = {
			results: [
				{ title: "javascript 链接", url: "javascript:alert(1)" },
				{ title: "坏 URL", url: "not a url" },
				{ title: "", url: "https://a.example/1", summary: "第一次出现" },
				{ title: "重复", url: "https://a.example:443/1", summary: "同一条目" },
				{ title: "   ", url: "https://b.example/2", summary: "空白标题" },
			],
		};
		expect(parseDeepSeekResults(payload, 10)).toEqual([
			{ title: "来源 1", url: "https://a.example/1", snippet: "第一次出现" },
			{ title: "来源 2", url: "https://b.example/2", snippet: "空白标题" },
		]);
	});

	it("returns nothing for shapes without a results array", () => {
		expect(parseDeepSeekResults({}, 5)).toEqual([]);
		expect(parseDeepSeekResults({ results: "nope" }, 5)).toEqual([]);
		expect(parseDeepSeekResults(null, 5)).toEqual([]);
	});

	it("resolves the key from the auth.json provider entry, then the environment", () => {
		const previous = process.env.DEEPSEEK_API_KEY;
		try {
			process.env.DEEPSEEK_API_KEY = " sk-env-key ";
			expect(resolveDeepSeekApiKey()).toBe("sk-env-key");
			delete process.env.DEEPSEEK_API_KEY;
			expect(resolveDeepSeekApiKey()).toBeUndefined();
		} finally {
			if (previous === undefined) delete process.env.DEEPSEEK_API_KEY;
			else process.env.DEEPSEEK_API_KEY = previous;
		}
	});
});

describe("web-memory search history", () => {
	let cwd: string;

	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "web-memory-history-"));
	});

	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	it("round-trips entries and skips bad lines and malformed fields", async () => {
		const entry: SearchHistoryEntry = {
			id: "call-1",
			session: "sess-abc",
			ts: 1_765_000_000_000,
			query: "DeepSeek 搜索 计费",
			elapsedMs: 1234,
			kind: "search",
			results: [{ title: "指南", url: "https://a.example/", snippet: "摘要" }],
		};
		await recordSearch(cwd, entry);
		// Bad lines must not break loading: unparsable JSON, wrong types, empty lines.
		appendFileSync(join(cwd, ".pi", "web-search-history.jsonl"), 'not json\n{"id":2}\n\n', "utf8");
		const entry2: SearchHistoryEntry = { ...entry, id: "call-2", query: "第二条" };
		await recordSearch(cwd, entry2);

		expect(loadHistory(cwd)).toEqual([entry, entry2]);
		expect(loadHistory(join(cwd, "missing"))).toEqual([]);
	});

	it("defaults the kind of old records without one to search", async () => {
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		appendFileSync(
			join(cwd, ".pi", "web-search-history.jsonl"),
			`${JSON.stringify({ id: "old-1", session: "s", ts: 1, query: "q", elapsedMs: 5, results: [] })}\n`,
			"utf8",
		);
		expect(loadHistory(cwd)).toEqual([
			{ id: "old-1", session: "s", ts: 1, query: "q", elapsedMs: 5, kind: "search", results: [] },
		]);
	});

	it("bills per successful request and formats the cost", () => {
		expect(formatCost(0)).toBe("$0.0000");
		expect(formatCost(1)).toBe("$0.0008");
		expect(formatCost(1000)).toBe("$0.7500");
	});
});

describe("web-memory search toggle", () => {
	let agentDir: string;
	let previousAgentDir: string | undefined;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "web-memory-toggle-"));
		previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
	});

	afterEach(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("defaults to disabled and persists the enabled state", () => {
		expect(isSearchEnabled()).toBe(false);
		writeSearchEnabled(true);
		expect(isSearchEnabled()).toBe(true);
		writeSearchEnabled(false);
		expect(isSearchEnabled()).toBe(false);
	});

	it("gates web_search behind the enabled flag", async () => {
		const result = await createWebSearchTool().execute(
			"t5",
			{ query: "Node.js 22" },
			undefined,
			undefined,
			toolContext,
		);
		expect(result.isError).toBe(true);
		expect(resultText(result.content)).toContain("[web_search error] disabled");
	});

	it("gates the deepseek fetch route behind the same flag", async () => {
		const result = await createWebFetchTool().execute(
			"t6",
			{ url: "https://a.example/page", provider: "deepseek" },
			undefined,
			undefined,
			toolContext,
		);
		expect(result.isError).toBe(true);
		expect(resultText(result.content)).toContain("[web_fetch error] disabled");
		expect(resultText(result.content)).toContain("/websearch");
	});
});

describe("web-memory bounded requests", () => {
	let server: Server;
	let baseUrl: string;
	const routes = new Map<string, { status?: number; contentType?: string; body?: string | Buffer; hang?: boolean }>();

	beforeEach(async () => {
		routes.clear();
		server = createServer((req, res) => {
			const route = routes.get(req.url ?? "");
			if (!route || route.hang) return; // No response: the request only ends through the timeout.
			res.writeHead(route.status ?? 200, { "content-type": route.contentType ?? "text/plain" });
			res.end(route.body ?? "");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	});

	afterEach(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	it("returns decoded text and the final URL", async () => {
		routes.set("/ok", { contentType: "text/html; charset=utf-8", body: "<p>你好</p>" });
		const response = await requestText(`${baseUrl}/ok`, { timeoutMs: 2000, maxBytes: 10000 });
		expect(response.status).toBe(200);
		expect(response.contentType).toContain("text/html");
		expect(response.body).toBe("<p>你好</p>");
	});

	it("decodes a non-UTF-8 charset from the header", async () => {
		// "中文" in GBK; Buffer cannot encode gbk, so the bytes are written literally.
		const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
		routes.set("/gbk", {
			contentType: "text/html; charset=gbk",
			body: Buffer.concat([Buffer.from("<p>", "utf8"), gbk, Buffer.from("</p>", "utf8")]),
		});
		const response = await requestText(`${baseUrl}/gbk`, { timeoutMs: 2000, maxBytes: 10000 });
		expect(response.body).toBe("<p>中文</p>");
	});

	it("classifies HTTP errors", async () => {
		routes.set("/missing", { status: 404, body: "gone" });
		const failure = await requestText(`${baseUrl}/missing`, { timeoutMs: 2000, maxBytes: 10000 }).catch(
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(WebRequestError);
		expect((failure as WebRequestError).kind).toBe("http_status");
	});

	it("enforces the byte cap", async () => {
		routes.set("/big", { body: "x".repeat(20000) });
		const failure = await requestText(`${baseUrl}/big`, { timeoutMs: 2000, maxBytes: 1000 }).catch(
			(error: unknown) => error,
		);
		expect((failure as WebRequestError).kind).toBe("too_large");
	});

	it("times out when the server never responds", async () => {
		routes.set("/hang", { hang: true });
		const failure = await requestText(`${baseUrl}/hang`, { timeoutMs: 300, maxBytes: 10000 }).catch(
			(error: unknown) => error,
		);
		expect((failure as WebRequestError).kind).toBe("timeout");
	});
});

describe("web-memory tool execute", () => {
	let server: Server;
	let baseUrl: string;
	const routes = new Map<string, { contentType?: string; body?: string }>();

	beforeEach(async () => {
		routes.clear();
		server = createServer((req, res) => {
			const route = routes.get(req.url ?? "");
			if (!route) {
				res.writeHead(404, { "content-type": "text/plain" });
				res.end("gone");
				return;
			}
			res.writeHead(200, { "content-type": route.contentType ?? "text/html" });
			res.end(route.body ?? "");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
	});

	afterEach(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	it("web_fetch extracts readable text and marks truncation", async () => {
		routes.set("/page", {
			body: `<html><head><title>测试页</title></head><body><p>${"正文内容。".repeat(200)}</p></body></html>`,
		});
		const result = await createWebFetchTool().execute(
			"t1",
			{ url: `${baseUrl}/page`, maxChars: 100 },
			undefined,
			undefined,
			toolContext,
		);
		const text = resultText(result.content);
		expect(result.isError).toBeUndefined();
		expect(text).toContain("标题: 测试页");
		expect(text).toContain("[已截断]");
		expect(result.details.truncated).toBe(true);
		expect(result.details.length).toBe(100);
	});

	it("web_fetch rejects non-http protocols with invalid_input", async () => {
		const result = await createWebFetchTool().execute(
			"t2",
			{ url: "ftp://example.com/x" },
			undefined,
			undefined,
			toolContext,
		);
		expect(result.isError).toBe(true);
		expect(resultText(result.content)).toContain("[web_fetch error] invalid_input");
	});

	it("web_fetch reports HTTP errors as structured text", async () => {
		const result = await createWebFetchTool().execute(
			"t3",
			{ url: `${baseUrl}/missing` },
			undefined,
			undefined,
			toolContext,
		);
		expect(result.isError).toBe(true);
		expect(resultText(result.content)).toContain("[web_fetch error] http_status");
		expect(result.details.errorKind).toBe("http_status");
	});

	it("web_search rejects an empty query with invalid_input", async () => {
		const result = await createWebSearchTool().execute("t4", { query: "   " }, undefined, undefined, toolContext);
		expect(result.isError).toBe(true);
		expect(resultText(result.content)).toContain("[web_search error] invalid_input");
	});
});
