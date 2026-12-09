/**
 * 自定义 provider 的持久化与元信息预填：读改写用户的 models.json（先读盘合并再写回，
 * 避免覆盖手工编辑），以及按模型 id 的家族识别预填（contextWindow/thinkingFormat 等）。
 * models.json 的路径是 ~/.pi/agent/models.json，Pi 启动与打开 /model 时都会加载它。
 */

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";

/** 用户可编辑的模型元信息（/provider 的 meta 编辑器直接对应这些字段）。 */
export interface UserModelMeta {
	id: string;
	contextWindow: number;
	maxTokens: number;
	vision: boolean;
	/** 每百万 token 的价格（美元）。 */
	costInput: number;
	costOutput: number;
	/** thinking 参数格式；空串表示不设置（由 Pi 按 URL 自动探测）。 */
	thinkingFormat: string;
}

/** models.json 里一个自定义 provider 的用户侧配置。 */
export interface UserProviderConfig {
	baseUrl: string;
	apiKey: string;
	models: UserModelMeta[];
}

/** 家族识别表：id 含该关键词时预填这些字段（手工维护的小表，识别不到就落默认值）。 */
const FAMILY_TABLE: Record<string, Omit<UserModelMeta, "id" | "costInput" | "costOutput">> = {
	glm: { contextWindow: 201_000, maxTokens: 131_072, vision: true, thinkingFormat: "zai" },
	deepseek: { contextWindow: 128_000, maxTokens: 8_192, vision: false, thinkingFormat: "deepseek" },
	qwen: { contextWindow: 131_072, maxTokens: 32_768, vision: false, thinkingFormat: "qwen" },
	kimi: { contextWindow: 131_072, maxTokens: 16_384, vision: false, thinkingFormat: "" },
	claude: { contextWindow: 200_000, maxTokens: 64_000, vision: true, thinkingFormat: "" },
	gemini: { contextWindow: 1_000_000, maxTokens: 65_536, vision: true, thinkingFormat: "" },
	gpt: { contextWindow: 128_000, maxTokens: 16_384, vision: true, thinkingFormat: "openai" },
	llama: { contextWindow: 131_072, maxTokens: 16_384, vision: false, thinkingFormat: "" },
	mistral: { contextWindow: 131_072, maxTokens: 16_384, vision: false, thinkingFormat: "" },
};

/** 家族识别的默认值：256K 上下文、8K 输出、无 vision、无 thinking 格式覆盖。 */
export const DEFAULT_META: Omit<UserModelMeta, "id"> = {
	contextWindow: 262_144,
	maxTokens: 8_192,
	vision: false,
	costInput: 0,
	costOutput: 0,
	thinkingFormat: "",
};

/** 按模型 id 做一轮家族识别，识别不到用默认值。 */
export function prefillMeta(modelId: string): UserModelMeta {
	const lower = modelId.toLowerCase();
	for (const [family, meta] of Object.entries(FAMILY_TABLE)) {
		if (lower.includes(family)) return { ...DEFAULT_META, ...meta, id: modelId };
	}
	return { ...DEFAULT_META, id: modelId };
}

function modelsJsonPath(): string {
	return path.join(getAgentDir(), "models.json");
}

/**
 * 读 models.json 并合并写入一个自定义 provider；保留文件中的其他内容（$schema、
 * 其他 provider、modelOverrides）。文件缺失或损坏时从最小结构开始，损坏内容不保留。
 */
export function saveProvider(id: string, config: UserProviderConfig): void {
	const file = modelsJsonPath();
	let doc: Record<string, unknown> = {};
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			doc = parsed as Record<string, unknown>;
		}
	} catch {
		// 缺失或损坏：从最小结构开始。
	}
	doc.$schema ??= "https://pi.dev/schemas/models.schema.json";
	const providers = (doc.providers && typeof doc.providers === "object" && !Array.isArray(doc.providers)
		? { ...(doc.providers as Record<string, unknown>) }
		: {}) as Record<string, unknown>;
	providers[id] = {
		baseUrl: config.baseUrl,
		api: "openai-completions",
		apiKey: config.apiKey,
		models: config.models.map(toModelsJsonModel),
	};
	doc.providers = providers;
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
}

/** 从 models.json 删除一个自定义 provider；文件损坏时保持原样不动。 */
export function removeProvider(id: string): void {
	const file = modelsJsonPath();
	let doc: Record<string, unknown>;
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
		doc = parsed as Record<string, unknown>;
	} catch {
		return;
	}
	const providers = doc.providers;
	if (typeof providers !== "object" || providers === null || Array.isArray(providers)) return;
	if (!(id in (providers as Record<string, unknown>))) return;
	const next = { ...(providers as Record<string, unknown>) };
	delete next[id];
	if (Object.keys(next).length === 0) delete doc.providers;
	else doc.providers = next;
	fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
}

/** 读 models.json 里当前的全部自定义 provider（供管理面板标注来源）。 */
export function loadUserProviderIds(): string[] {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(modelsJsonPath(), "utf8"));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return [];
		const providers = (parsed as Record<string, unknown>).providers;
		if (typeof providers !== "object" || providers === null || Array.isArray(providers)) return [];
		return Object.keys(providers);
	} catch {
		return [];
	}
}

/** 读一个自定义 provider 的用户配置；不存在或损坏返回 undefined。 */
export function loadUserProvider(id: string): UserProviderConfig | undefined {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(modelsJsonPath(), "utf8"));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
		const entry = (parsed as Record<string, unknown>).providers;
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
		const provider = (entry as Record<string, unknown>)[id];
		if (typeof provider !== "object" || provider === null) return undefined;
		const record = provider as Record<string, unknown>;
		if (typeof record.baseUrl !== "string" || typeof record.apiKey !== "string" || !Array.isArray(record.models)) return undefined;
		const models: UserModelMeta[] = [];
		for (const item of record.models) {
			if (typeof item !== "object" || item === null) continue;
			const model = item as Record<string, unknown>;
			if (typeof model.id !== "string") continue;
			models.push({
				id: model.id,
				contextWindow: typeof model.contextWindow === "number" ? model.contextWindow : DEFAULT_META.contextWindow,
				maxTokens: typeof model.maxTokens === "number" ? model.maxTokens : DEFAULT_META.maxTokens,
				vision: Array.isArray(model.input) && model.input.includes("image"),
				costInput: costOf(model.cost, "input"),
				costOutput: costOf(model.cost, "output"),
				thinkingFormat: thinkingFormatOf(model.compat),
			});
		}
		return { baseUrl: record.baseUrl, apiKey: record.apiKey, models };
	} catch {
		return undefined;
	}
}

function costOf(cost: unknown, field: string): number {
	if (typeof cost !== "object" || cost === null) return 0;
	const value = (cost as Record<string, unknown>)[field];
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function thinkingFormatOf(compat: unknown): string {
	if (typeof compat !== "object" || compat === null) return "";
	const value = (compat as Record<string, unknown>).thinkingFormat;
	return typeof value === "string" ? value : "";
}

/** 为内置 provider 写一条端点重定向覆盖（只写 baseUrl，不动目录）。 */
export function saveProviderOverride(id: string, baseUrl: string): void {
	const file = modelsJsonPath();
	let doc: Record<string, unknown> = {};
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) doc = parsed as Record<string, unknown>;
	} catch {
		// 缺失或损坏：从最小结构开始。
	}
	doc.$schema ??= "https://pi.dev/schemas/models.schema.json";
	const providers = (doc.providers && typeof doc.providers === "object" && !Array.isArray(doc.providers)
		? { ...(doc.providers as Record<string, unknown>) }
		: {}) as Record<string, unknown>;
	providers[id] = { baseUrl };
	doc.providers = providers;
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
}

/** 用户元信息 → models.json 的 chat 模型条目。 */
function toModelsJsonModel(meta: UserModelMeta): Record<string, unknown> {
	const entry: Record<string, unknown> = {
		id: meta.id,
		name: meta.id,
		reasoning: meta.thinkingFormat !== "",
		input: meta.vision ? ["text", "image"] : ["text"],
		cost: { input: meta.costInput, output: meta.costOutput, cacheRead: 0, cacheWrite: 0 },
		contextWindow: meta.contextWindow,
		maxTokens: meta.maxTokens,
	};
	if (meta.thinkingFormat !== "") entry.compat = { thinkingFormat: meta.thinkingFormat };
	return entry;
}
