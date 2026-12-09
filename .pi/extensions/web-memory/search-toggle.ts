/**
 * web_search 的启用开关、搜索记录面板与 /websearch 设置入口。
 *
 * DeepSeek 搜索 API 按成功请求计费，所以 web_search 默认禁用，只有用户在 /websearch 面板里
 * 显式启用后才可调用。开关持久化在全局 ~/.pi/agent/web-memory.json（计费跟 DeepSeek 账号走，
 * 与具体项目无关）；搜索记录按 workspace 存 JSONL（search-history.ts）。面板显示密钥检测、
 * 当前会话与当前 workspace 的搜索次数与花费，浏览用可滚动的记录浏览器（search-browser.ts）。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { SearchHistoryBrowser } from "./search-browser.ts";
import { formatCost, loadHistory } from "./search-history.ts";
import { resolveDeepSeekApiKey } from "./search.ts";

const CONFIG_FILE = "web-memory.json";
const BILLING_NOTE = "DeepSeek 搜索与抓取 API 均按成功请求计费（约 $0.75 / 1000 次），密钥复用 AI Provider 中的 DeepSeek 平台密钥；启用后 web_search 与 web_fetch 的 deepseek 路由才可用。";

export function searchTogglePath(): string {
	return path.join(getAgentDir(), CONFIG_FILE);
}

/** web_search 是否已启用。未配置时默认 false：扣费操作必须显式 opt-in。 */
export function isSearchEnabled(): boolean {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(searchTogglePath(), "utf8"));
		if (typeof parsed !== "object" || parsed === null) return false;
		const enabled = (parsed as Record<string, unknown>).webSearchEnabled;
		return enabled === true;
	} catch {
		return false;
	}
}

/** 写入启用状态；保留文件中的其他字段，配置损坏时从空开始。 */
export function writeSearchEnabled(enabled: boolean): void {
	const file = searchTogglePath();
	fs.mkdirSync(path.dirname(file), { recursive: true });
	// 信任边界：文件可被手工编辑，写回时逐字段校验，保留未知字段。
	let merged: Record<string, unknown> = {};
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			merged = parsed as Record<string, unknown>;
		}
	} catch {
		// 缺失或损坏：从空配置开始。
	}
	merged.webSearchEnabled = enabled;
	fs.writeFileSync(file, JSON.stringify(merged, null, 2) + "\n", "utf8");
}

function keyStatusText(): string {
	return resolveDeepSeekApiKey()
		? "已检测到 DeepSeek 密钥。"
		: "未检测到 DeepSeek 密钥：请先在 AI Provider 设置中添加 deepseek（/login），或设置 DEEPSEEK_API_KEY 环境变量。";
}

async function setEnabled(ctx: ExtensionCommandContext, enabled: boolean): Promise<void> {
	if (enabled && !resolveDeepSeekApiKey()) {
		ctx.ui.notify(`未启用：${keyStatusText()}`, "warning");
		return;
	}
	const ok = await ctx.ui.confirm("web_search 设置", `确定${enabled ? "启用" : "禁用"} web_search？\n${BILLING_NOTE}`);
	if (!ok) return;
	writeSearchEnabled(enabled);
	ctx.ui.notify(`web_search 已${enabled ? "启用" : "禁用"}（${searchTogglePath()}）`, "info");
}

/** 打开记录浏览器（全屏覆盖层，Tab 切换 本会话/全部）；自定义覆盖层只在 TUI 模式可用。 */
async function browseHistory(ctx: ExtensionCommandContext): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify("浏览搜索记录需要在 TUI 模式下运行", "warning");
		return;
	}
	const entries = loadHistory(ctx.cwd);
	const sessionId = ctx.sessionManager.getSessionId();
	await ctx.ui.custom<undefined>(
		(tui, _theme, keybindings, done) => new SearchHistoryBrowser(tui, entries, sessionId, () => done(undefined), keybindings),
		{
			overlay: true,
			overlayOptions: { width: "100%", maxHeight: "100%", margin: 0 },
		},
	);
}

/** /websearch：查看并切换 web_search 的启用状态，浏览搜索记录与花费。 */
export function registerWebSearchCommand(pi: ExtensionAPI): void {
	pi.registerCommand("websearch", {
		description: "启用 / 禁用 web_search，浏览搜索记录与花费（DeepSeek 搜索按次计费，默认关闭）",
		handler: async (_args, ctx) => {
			const sessionId = ctx.sessionManager.getSessionId();
			const entries = loadHistory(ctx.cwd);
			const sessionCount = entries.filter((entry) => entry.session === sessionId).length;
			const enabled = isSearchEnabled();
			const selected = await ctx.ui.select(
				[
					`web_search 当前状态：${enabled ? "已启用" : "已禁用"}`,
					`本会话：${sessionCount} 次搜索（${formatCost(sessionCount)}）；本 workspace：${entries.length} 次（${formatCost(entries.length)}）`,
					BILLING_NOTE,
					keyStatusText(),
				].join("\n"),
				[enabled ? "禁用 web_search" : "启用 web_search", "浏览搜索记录（Tab 切换 本会话/全部）"],
			);
			if (selected === "启用 web_search") await setEnabled(ctx, true);
			else if (selected === "禁用 web_search") await setEnabled(ctx, false);
			else if (selected === "浏览搜索记录（Tab 切换 本会话/全部）") await browseHistory(ctx);
		},
	});
}
