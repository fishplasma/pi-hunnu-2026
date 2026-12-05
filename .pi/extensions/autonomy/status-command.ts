/**
 * `/status`: the plan and the goal at a glance, and the switch for the widget that shows them.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { StatusView } from "./status-view.ts";

/** Lines of one feature's state for `/status`; none when the feature is idle. */
export type StatusLines = (ctx: ExtensionContext) => string[];

export function registerStatus(pi: ExtensionAPI, view: StatusView, reports: StatusLines[]): void {
	pi.registerCommand("status", {
		description: "查看当前计划与 goal；/status off 和 /status on 关闭或打开常驻状态栏",
		handler: async (args, ctx) => {
			const arg = args.trim();
			if (arg === "on" || arg === "off") {
				view.setVisible(arg === "on");
				view.refresh(ctx);
				ctx.ui.notify(arg === "on" ? "status 状态栏已打开。" : "status 状态栏已关闭，plan 与 goal 照常运行。", "info");
				return;
			}
			const lines = reports.flatMap((report) => report(ctx));
			ctx.ui.notify(lines.length > 0 ? lines.join("\n") : "无活动计划/目标", "info");
		},
	});
}
