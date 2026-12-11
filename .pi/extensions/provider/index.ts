/**
 * /provider 命令：在应用内创建与管理自定义模型提供商。
 * 管理面板（provider-manager.ts）列出内置与自定义 provider；新建流程依次收集
 * 名称/端点/key，fetch 模型列表后经多选器（model-picker.ts）选择并编辑元信息，
 * 确认后经 pi.registerProvider 注册并写入用户 models.json（先读盘合并再写回）。
 * 自定义 provider 可删除；内置 provider 仅支持端点重定向。编辑流程逐项进行
 * （自定义：端点 → API key → 模型管理；内置：仅端点），回车且未改/留空时该项保持不变并进入下一项。
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { fetchModelList } from "./provider-api.ts";
import { ModelPicker } from "./model-picker.ts";
import { ProviderManager } from "./provider-manager.ts";
import type { ProviderEntry, ManagerResult } from "./provider-manager.ts";
import {
	loadUserProvider,
	loadUserProviderIds,
	removeProvider,
	saveProvider,
	saveProviderOverride,
} from "./provider-store.ts";
import type { UserProviderConfig } from "./provider-store.ts";

export default function (pi: ExtensionAPI): void {
	pi.registerCommand("provider", {
		description: "管理模型提供商（新建 / 重定向端点 / 删除自定义 provider）",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("provider 管理需要在 TUI 模式下运行", "warning");
				return;
			}
			await runManagerLoop(pi, ctx);
		},
	});
}

async function runManagerLoop(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
	// 传给下一轮管理面板的状态（成功提示）；错误用阻塞对话框显示，避免被全屏面板顶走。
	let carryStatus = "";
	for (;;) {
		const result = await ctx.ui.custom<ManagerResult>(
			(tui, _theme, keybindings, done) => {
				const manager = new ProviderManager(tui, listProviders(ctx), keybindings, () => listProviders(ctx), async (id) => {
					pi.unregisterProvider(id);
					removeProvider(id);
				}, (value) => done(value), carryStatus);
				return manager;
			},
			{ overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", margin: 0 } },
		);
		carryStatus = "";
		if (result.action === "close") return;
		if (result.action === "add") {
			const added = await addProviderFlow(pi, ctx);
			if (added) carryStatus = `✓ provider "${added}" 已注册并写入 models.json`;
			continue;
		}
		// 编辑流程逐项进行：回车且留空/未改时该项保持不变并进入下一项，Esc 放弃整个编辑（不写任何改动）。
		// 自定义 provider 依次编辑端点与 API key；内置 provider 只有端点（写重定向覆盖）。
		const config = loadUserProvider(result.id);
		const current = ctx.modelRegistry.getProvider(result.id)?.baseUrl ?? config?.baseUrl ?? "";
		const currentEndpoint = current.replace(/\/+$/, "");

		const endpointInput = await ctx.ui.input(
			`编辑端点：${result.id}（当前 ${current || "未设置"}；回车保持不变，Esc 放弃编辑）`,
			current || "https://...",
		);
		if (endpointInput === undefined) continue;
		const endpointValue = endpointInput.trim().replace(/\/+$/, "");
		const endpoint = endpointValue === "" ? currentEndpoint : endpointValue;

		let apiKey: string;
		if (config) {
			const keyInput = await ctx.ui.input(
				`编辑 API key：${result.id}（当前 ${config.apiKey.startsWith("$") ? config.apiKey : "已设置"}；回车保持不变，Esc 放弃编辑）`,
				"sk-...",
			);
			if (keyInput === undefined) continue;
			apiKey = keyInput.trim() === "" ? config.apiKey : keyInput.trim();
		} else {
			apiKey = "";
		}

		let models = config?.models ?? [];
		if (config) {
			// 模型管理：拉取端点列表并与现有模型合并（不在线上的已有模型也能继续管理），预选现有模型。
			let ids = config.models.map((meta) => meta.id);
			ctx.ui.notify("正在拉取模型列表……", "info");
			try {
				const fetched = await fetchModelList(endpoint, apiKey);
				ids = [...new Set([...fetched.ids, ...ids])];
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				// 拉取失败不丢掉端点/key 的修改：保留原模型列表继续，或放弃整个编辑。
				const proceed = await ctx.ui.confirm(
					"拉取模型列表失败",
					`${message}\n\n选择"是"保留原模型列表继续，选择"否"放弃整个编辑。`,
				);
				if (!proceed) continue;
			}
			const picked = await ctx.ui.custom<{ models: UserProviderConfig["models"] } | undefined>(
				(tui, _theme, keybindings, done) => new ModelPicker(tui, ids, keybindings, (value) => done(value ?? undefined), config.models),
				{ overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", margin: 0 } },
			);
			if (!picked) continue;
			// 全不选视为保持原列表，防止误操作清空整个 provider。
			models = picked.models.length === 0 ? config.models : picked.models;
		}

		const unchanged = config
			? endpoint === currentEndpoint && apiKey === config.apiKey && JSON.stringify(models) === JSON.stringify(config.models)
			: endpoint === currentEndpoint;
		if (unchanged) {
			carryStatus = `provider "${result.id}" 未做修改`;
			continue;
		}
		if (config) {
			await applyUserProvider(pi, result.id, { ...config, baseUrl: endpoint, apiKey, models });
		} else {
			saveProviderOverride(result.id, endpoint);
			pi.registerProvider(result.id, { baseUrl: endpoint });
		}
		carryStatus = `✓ provider "${result.id}" 配置已更新`;
	}
}

function listProviders(ctx: ExtensionCommandContext): ProviderEntry[] {
	const userIds = new Set(loadUserProviderIds());
	const entries = new Map<string, ProviderEntry>();
	for (const model of ctx.modelRegistry.getAll()) {
		if (entries.has(model.provider)) continue;
		entries.set(model.provider, {
			id: model.provider,
			custom: userIds.has(model.provider),
			baseUrl: ctx.modelRegistry.getProvider(model.provider)?.baseUrl ?? "",
		});
	}
	// models.json 里有但当前快照没有的（未配置 key 等）也要列出来。
	for (const id of userIds) {
		if (!entries.has(id)) {
			const config = loadUserProvider(id);
			entries.set(id, { id, custom: true, baseUrl: config?.baseUrl ?? "" });
		}
	}
	return [...entries.values()].sort((a, b) => (a.custom === b.custom ? a.id.localeCompare(b.id) : a.custom ? -1 : 1));
}

async function addProviderFlow(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<string | undefined> {
	const name = await ctx.ui.input("新建 provider：名称（/model 中显示的 id）", "例如 my-relay");
	if (name === undefined || name.trim() === "") return undefined;
	const id = name.trim().replace(/\s+/g, "-").toLowerCase();

	const baseUrl = await ctx.ui.input(`新建 provider：${id} 的端点（OpenAI 兼容，到 /v1 为止）`, "https://api.example.com/v1");
	if (baseUrl === undefined || baseUrl.trim() === "") return undefined;
	const endpoint = baseUrl.trim().replace(/\/+$/, "");

	const apiKey = await ctx.ui.input(`新建 provider：${id} 的 API key（留空则使用 ${id.toUpperCase()}_API_KEY 环境变量）`, "sk-...");
	const key = apiKey === undefined || apiKey.trim() === "" ? `$${id.toUpperCase()}_API_KEY` : apiKey.trim();

	ctx.ui.notify("正在拉取模型列表……", "info");
	let ids: string[];
	try {
		ids = (await fetchModelList(endpoint, key)).ids;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		// 阻塞式展示：用户确认前不继续，错误不会被全屏面板顶走。
		await ctx.ui.confirm("拉取模型列表失败", `${message}\n\n端点：${endpoint}\n常见原因：key 无效（401）、端点非 OpenAI 兼容（404）、网络不可达。`);
		return undefined;
	}

	const picked = await ctx.ui.custom<{ models: UserProviderConfig["models"] } | undefined>(
		(tui, _theme, keybindings, done) => new ModelPicker(tui, ids, keybindings, (value) => done(value ?? undefined)),
		{ overlay: true, overlayOptions: { width: "100%", maxHeight: "100%", margin: 0 } },
	);
	if (!picked || picked.models.length === 0) return undefined;

	await applyUserProvider(pi, id, { baseUrl: endpoint, apiKey: key, models: picked.models });
	return id;
}

async function applyUserProvider(pi: ExtensionAPI, id: string, config: UserProviderConfig): Promise<void> {
	saveProvider(id, config);
	pi.registerProvider(id, {
		name: id,
		baseUrl: config.baseUrl,
		apiKey: config.apiKey,
		api: "openai-completions",
		models: config.models.map((meta) => ({
			type: "chat" as const,
			id: meta.id,
			name: meta.id,
			reasoning: meta.thinkingFormat !== "",
			input: meta.vision ? (["text", "image"] as const) : (["text"] as const),
			cost: { input: meta.costInput, output: meta.costOutput, cacheRead: 0, cacheWrite: 0 },
			contextWindow: meta.contextWindow,
			maxTokens: meta.maxTokens,
			...(meta.thinkingFormat !== "" ? { compat: { thinkingFormat: meta.thinkingFormat } } : {}),
		})),
	});
}
