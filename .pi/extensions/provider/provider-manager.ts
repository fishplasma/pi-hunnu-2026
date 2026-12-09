/**
 * provider 管理面板：通过 ctx.ui.custom 的全屏覆盖层，列出内置与自定义 provider。
 * ↑/↓ 选择，a 新建（交给命令流程处理），Enter 编辑端点（自定义或重定向内置），d 删除
 * 自定义 provider（连按两次确认），Esc 关闭。删除与刷新通过回调委托给命令流程。
 */

import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { Component, KeybindingsManager, TUI } from "@earendil-works/pi-tui";
import { ScrollWindow } from "./scroll-window.ts";

// render() 在内容区之外还输出 4 行：标题、标题后空行、hint 前空行、hint。
const HINT_LINES = 4;
const MIN_ROWS = 6;

export interface ProviderEntry {
	id: string;
	/** true = models.json 里的用户自定义 provider；false = 内置。 */
	custom: boolean;
	baseUrl: string;
}

export type ManagerResult = { action: "add" } | { action: "edit"; id: string } | { action: "close" };

export class ProviderManager implements Component {
	readonly capturesViewportInput = true;
	private cursor = 0;
	private readonly listWindow = new ScrollWindow();
	/** 删除的二次确认：记录待删除 id，再次按 d 执行。 */
	private armedDelete = "";
	private status = "";
	private entries: ProviderEntry[];
	private readonly tui: TUI;
	private readonly kb: KeybindingsManager;
	private readonly reload: () => ProviderEntry[];
	private readonly onDelete: (id: string) => Promise<void>;
	private readonly done: (result: ManagerResult) => void;

	constructor(
		tui: TUI,
		entries: ProviderEntry[],
		kb: KeybindingsManager,
		reload: () => ProviderEntry[],
		onDelete: (id: string) => Promise<void>,
		done: (result: ManagerResult) => void,
		initialStatus = "",
	) {
		this.tui = tui;
		this.entries = entries;
		this.kb = kb;
		this.reload = reload;
		this.onDelete = onDelete;
		this.done = done;
		this.status = initialStatus;
	}

	setStatus(status: string): void {
		this.status = status;
	}

	invalidate(): void {
		// 状态都是即时计算的，无需失效缓存。
	}

	private terminalRows(): number {
		const rows = this.tui.terminal?.rows;
		return typeof rows === "number" && Number.isFinite(rows) && rows > 0 ? rows : 24;
	}

	private contentRows(): number {
		return Math.max(MIN_ROWS, this.terminalRows() - HINT_LINES);
	}

	handleInput(data: string): void {
		this.status = "";
		const total = this.entries.length;
		const rows = this.contentRows();
		if (this.kb.matches(data, "tui.select.cancel")) {
			this.done({ action: "close" });
			return;
		}
		if (data === "a" || data === "A") {
			this.done({ action: "add" });
			return;
		}
		if (this.kb.matches(data, "tui.select.up")) {
			this.cursor = Math.max(0, this.cursor - 1);
			this.listWindow.reveal(this.cursor, rows, total);
			return;
		}
		if (this.kb.matches(data, "tui.select.down")) {
			this.cursor = Math.min(total - 1, this.cursor + 1);
			this.listWindow.reveal(this.cursor, rows, total);
			return;
		}
		if (this.kb.matches(data, "tui.select.confirm")) {
			const entry = this.entries[this.cursor];
			if (entry) this.done({ action: "edit", id: entry.id });
			return;
		}
		if ((data === "d" || data === "D") && this.entries[this.cursor]?.custom) {
			const id = this.entries[this.cursor]!.id;
			if (this.armedDelete === id) {
				this.armedDelete = "";
				void this.onDelete(id).then(() => {
					this.entries = this.reload();
					this.cursor = Math.min(this.cursor, Math.max(0, this.entries.length - 1));
					this.status = `已删除 ${id}`;
					this.tui.requestRender();
				});
				return;
			}
			this.armedDelete = id;
			this.status = "再按一次 d 确认删除";
			return;
		}
	}

	private hint(): string {
		return "a 新建  ↑↓ 选择  Enter 编辑端点  d 删除自定义  Esc 关闭";
	}

	render(width: number): string[] {
		const rows = this.contentRows();
		const customCount = this.entries.filter((entry) => entry.custom).length;
		const title = `Provider 管理（内置 ${this.entries.length - customCount} / 自定义 ${customCount}）`;
		const entries = this.entries;
		if (entries.length === 0) return [truncateToWidth(title, width), "", "（没有任何 provider）", "", truncateToWidth(this.hint(), width)];
		this.listWindow.reveal(this.cursor, rows, entries.length);
		const start = this.listWindow.top();
		const lines: string[] = [];
		for (let index = start; index < Math.min(entries.length, start + rows); index++) {
			const entry = entries[index]!;
			const marker = index === this.cursor ? "▸ " : "  ";
			const source = entry.custom ? "自定义" : "内置";
			const armed = this.armedDelete === entry.id ? "  ← 确认删除?" : "";
			lines.push(
				truncateToWidth(`${marker}[${source}] ${entry.id}${entry.baseUrl ? ` — ${entry.baseUrl}` : ""}${armed}`, width),
			);
		}
		if (entries.length > rows) lines.push(`（${start + 1}-${Math.min(entries.length, start + rows)} / ${entries.length}）`);
		const padded = lines.slice(0, rows);
		while (padded.length < rows) padded.push("");
		return [truncateToWidth(title, width), "", ...padded, "", truncateToWidth(this.status ? `${this.hint()}  ✓ ${this.status}` : this.hint(), width)];
	}
}
