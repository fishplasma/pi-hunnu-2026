/**
 * /memory 命令：打开全屏记忆浏览器（memory-browser.ts），浏览、检索、删除记忆条目。
 * 命令参数作为关键词过滤条目（匹配主题与内容）；非 TUI 模式提示不可用。
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { MemoryBrowser } from "./memory-browser.ts";

export function registerMemoryCommand(pi: ExtensionAPI): void {
	pi.registerCommand("memory", {
		description: "浏览 / 检索 / 删除跨会话记忆（全屏浏览器）",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("记忆浏览器需要在 TUI 模式下运行", "warning");
				return;
			}
			const filter = args.trim();
			await ctx.ui.custom<undefined>(
				(tui, _theme, keybindings, done) => new MemoryBrowser(tui, ctx.cwd, keybindings, filter, () => done(undefined)),
				{
					overlay: true,
					overlayOptions: { width: "100%", maxHeight: "100%", margin: 0 },
				},
			);
		},
	});
}
