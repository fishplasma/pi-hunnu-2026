import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fetchModelList, resolveApiKeyRef } from "../../../.pi/extensions/provider/provider-api.ts";
import {
	loadUserProvider,
	loadUserProviderIds,
	prefillMeta,
	removeProvider,
	saveProvider,
	saveProviderOverride,
} from "../../../.pi/extensions/provider/provider-store.ts";

describe("provider store", () => {
	let agentDir: string;
	let previousAgentDir: string | undefined;

	beforeEach(() => {
		agentDir = mkdtempSync(join(tmpdir(), "provider-store-"));
		previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
	});

	afterEach(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(agentDir, { recursive: true, force: true });
	});

	it("round-trips a custom provider through models.json", () => {
		const config = {
			baseUrl: "https://relay.example.com/v1",
			apiKey: "$MY_RELAY_API_KEY",
			models: [
				{
					id: "glm-5.3-flash",
					contextWindow: 201_000,
					maxTokens: 131_072,
					vision: true,
					costInput: 0.5,
					costOutput: 2,
					thinkingFormat: "zai",
				},
			],
		};
		saveProvider("my-relay", config);
		expect(loadUserProviderIds()).toEqual(["my-relay"]);
		expect(loadUserProvider("my-relay")).toEqual(config);
	});

	it("merges into an existing models.json without dropping other content", () => {
		mkdirSync(agentDir, { recursive: true });
		const file = join(agentDir, "models.json");
		writeFileSync(
			file,
			JSON.stringify({
				$schema: "https://pi.dev/schemas/models.schema.json",
				providers: { other: { baseUrl: "https://other.example.com/v1", models: [] } },
				modelOverrides: { "some-model": { maxTokens: 1 } },
			}),
			"utf8",
		);
		saveProvider("mine", { baseUrl: "https://a.example.com/v1", apiKey: "k", models: [] });
		const doc = JSON.parse(readFileSync(file, "utf8"));
		expect(Object.keys(doc.providers)).toEqual(["other", "mine"]);
		expect(doc.modelOverrides["some-model"].maxTokens).toBe(1);
		expect(doc.$schema).toContain("models.schema.json");
	});

	it("writes and removes a builtin endpoint override", () => {
		saveProviderOverride("zai", "https://relay.example.com/v1");
		expect(loadUserProviderIds()).toContain("zai");
		expect(loadUserProvider("zai")).toBeUndefined(); // 覆盖条目不是完整自定义 provider
		removeProvider("zai");
		expect(loadUserProviderIds()).not.toContain("zai");
	});

	it("prefills meta from the family table and falls back to defaults", () => {
		const glm = prefillMeta("GLM-5.3-Flash");
		expect(glm.thinkingFormat).toBe("zai");
		expect(glm.vision).toBe(true);
		const unknown = prefillMeta("totally-unknown-model");
		expect(unknown).toMatchObject({ contextWindow: 262_144, vision: false, costInput: 0, thinkingFormat: "" });
	});
});

describe("provider api", () => {
	it("resolves apiKey references", () => {
		process.env.PROVIDER_TEST_KEY = "sk-env";
		try {
			expect(resolveApiKeyRef("$PROVIDER_TEST_KEY")).toBe("sk-env");
			expect(resolveApiKeyRef("$$literal")).toBe("$literal");
			expect(resolveApiKeyRef("sk-plain")).toBe("sk-plain");
		} finally {
			delete process.env.PROVIDER_TEST_KEY;
		}
	});

	describe("fetchModelList", () => {
		let server: Server;
		let baseUrl: string;
		const routes = new Map<string, { status?: number; body?: string }>();

		beforeEach(async () => {
			routes.clear();
			server = createServer((req, res) => {
				const route = routes.get(req.url ?? "");
				if (!route) {
					res.writeHead(404, { "content-type": "application/json" });
					res.end(JSON.stringify({ error: "gone" }));
					return;
				}
				res.writeHead(route.status ?? 200, { "content-type": "application/json" });
				res.end(route.body ?? "");
			});
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
		});

		afterEach(async () => {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		});

		it("fetches and deduplicates model ids from the data array", async () => {
			routes.set("/v1/models", {
				body: JSON.stringify({ data: [{ id: "b" }, { id: "a" }, { id: "a" }, { nope: 1 }] }),
			});
			expect((await fetchModelList(baseUrl, "sk-test")).ids).toEqual(["a", "b"]);
		});

		it("classifies HTTP errors and malformed JSON", async () => {
			routes.set("/v1/models", { status: 401, body: "unauthorized" });
			await expect(fetchModelList(baseUrl, "sk-test")).rejects.toThrow("HTTP 401");
			routes.set("/v1/models", { body: "<html>not json</html>" });
			await expect(fetchModelList(baseUrl, "sk-test")).rejects.toThrow("无法解析的 JSON");
		});

		it("rejects an empty model list", async () => {
			routes.set("/v1/models", { body: JSON.stringify({ data: [] }) });
			await expect(fetchModelList(baseUrl, "sk-test")).rejects.toThrow("未返回任何模型");
		});
	});
});
