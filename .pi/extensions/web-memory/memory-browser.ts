/**
 * 记忆浏览器：通过 ctx.ui.custom 的全屏覆盖层展示，供 /memory 命令浏览与删除记忆条目。
 * 两级视图，全部逐行滚动：
 *   1. 条目列表：↑/↓ 选择、Enter 看全文、Tab 切换 全部/workspace/global、c 复制条目、Esc 退出；
 *   2. 全文视图：↑/↓ 滚动、d 删除（确认后删除并刷新列表）、c 复制条目、Esc 返回列表。
 * 底部 hint 行常驻显示可用按键，复制/删除结果在原位显示。
 */

import { deleteMemory, loadAllMemories, workspaceMemoryDir, globalMemoryDir } from "./memory-store.ts";
import type { MemoryEntry, MemoryScope } from "./memory-store.ts";
import { copyToClipboard } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { Component, KeybindingsManager, TUI } from "@earendil-works/pi-tui";
import { ScrollWindow } from "./scroll-window.ts";

// render() 在内容区之外还输出 4 行：标题、标题后空行、hint 前空行、hint。
const HINT_LINES = 4;
/** 每屏内容行数的下限，防止极端小终端下渲染出负数行。 */
const MIN_ROWS = 6;

type ViewMode = "entries" | "detail";
type Scope = "all" | MemoryScope;

interface Picked {
	entry: MemoryEntry;
	scope: MemoryScope;
}

export class MemoryBrowser implements Component {
	readonly capturesViewportInput = true;
	private mode: ViewMode = "entries";
	private scope: Scope = "all";
	private entries: Picked[] = [];
	private selectedIndex = 0;
	private readonly entryWindow = new ScrollWindow();
	private readonly detailWindow = new ScrollWindow();
	/** 操作结果提示（已复制/已删除），下一次按键清除。 */
	private status = "";
	/** 命令参数带来的关键词过滤；空串不过滤。 */
	private readonly filter: string;
	private readonly tui: TUI;
	private readonly cwd: string;
	private readonly kb: KeybindingsManager;
	private readonly done: () => void;

	constructor(tui: TUI, cwd: string, kb: KeybindingsManager, filter: string, done: () => void) {
		this.tui = tui;
		this.cwd = cwd;
		this.kb = kb;
		this.filter = filter;
		this.done = done;
		this.reload();
	}

	private reload(): void {
		const all = loadAllMemories(this.cwd);
		this.entries = [
			...all.workspace.map((entry) => ({ entry, scope: "workspace" as const })),
			...all.global.map((entry) => ({ entry, scope: "global" as const })),
		].filter((picked) => this.matches(picked));
		this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.entries.length - 1));
		this.entryWindow.clamp(this.contentRows(), this.scopedEntries().length);
	}

	/** 关键词过滤：大小写不敏感的子串，匹配主题与内容。 */
	private matches(picked: Picked): boolean {
		if (this.filter === "") return true;
		const haystack = `${picked.entry.key}\n${picked.entry.text}`.toLowerCase();
		return haystack.includes(this.filter.toLowerCase());
	}

	private scopedEntries(): Picked[] {
		if (this.scope === "all") return this.entries;
		return this.entries.filter((picked) => picked.scope === this.scope);
	}

	/** 终端行数。factory 拿到的 TUI 是宿主代理，terminal 异常时退回常见高度，避免 NaN 撑坏布局。 */
	private terminalRows(): number {
		const rows = this.tui.terminal?.rows;
		return typeof rows === "number" && Number.isFinite(rows) && rows > 0 ? rows : 24;
	}

	/** 内容区行数：终端高度减去标题与 hint。 */
	private contentRows(): number {
		return Math.max(MIN_ROWS, this.terminalRows() - HINT_LINES);
	}

	handleInput(data: string): void {
		this.status = "";
		if (this.mode === "entries") this.handleEntriesInput(data);
		else this.handleDetailInput(data);
		this.tui.requestRender();
	}

	private handleEntriesInput(data: string): void {
		const total = this.scopedEntries().length;
		const rows = this.contentRows();
		if (this.kb.matches(data, "tui.select.cancel") || data === "q" || data === "Q") {
			this.done();
			return;
		}
		if (matchesKey(data, "tab")) {
			this.scope = this.scope === "all" ? "workspace" : this.scope === "workspace" ? "global" : "all";
			this.selectedIndex = 0;
			this.entryWindow.reset();
			return;
		}
		if (this.kb.matches(data, "tui.select.up")) {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
			this.entryWindow.reveal(this.selectedIndex, rows, total);
			return;
		}
		if (this.kb.matches(data, "tui.select.down")) {
			this.selectedIndex = Math.min(total - 1, this.selectedIndex + 1);
			this.entryWindow.reveal(this.selectedIndex, rows, total);
			return;
		}
		if (matchesKey(data, "home")) {
			this.selectedIndex = 0;
			this.entryWindow.reveal(0, rows, total);
			return;
		}
		if (matchesKey(data, "end")) {
			this.selectedIndex = total - 1;
			this.entryWindow.reveal(this.selectedIndex, rows, total);
			return;
		}
		if (this.kb.matches(data, "tui.select.confirm") && total > 0) {
			this.mode = "detail";
			this.detailWindow.reset();
			return;
		}
		if (data === "c" || data === "C") this.copySelected();
	}

	private handleDetailInput(data: string): void {
		const lines = this.detailLines();
		const rows = this.contentRows();
		if (this.kb.matches(data, "tui.select.cancel")) {
			this.mode = "entries";
			return;
		}
		if (this.kb.matches(data, "tui.select.up")) {
			this.detailWindow.scrollUp(rows, lines.length);
			return;
		}
		if (this.kb.matches(data, "tui.select.down")) {
			this.detailWindow.scrollDown(rows, lines.length);
			return;
		}
		if (matchesKey(data, "home")) {
			this.detailWindow.reset();
			return;
		}
		if (matchesKey(data, "end")) {
			this.detailWindow.end(rows, lines.length);
			return;
		}
		if (data === "c" || data === "C") this.copySelected();
		if (data === "d" || data === "D") this.deleteSelected();
	}

	private copySelected(): void {
		const picked = this.scopedEntries()[this.selectedIndex];
		if (!picked) return;
		void copyToClipboard(`[${picked.scope}] ${picked.entry.key}: ${picked.entry.text}`)
			.then(() => {
				this.status = "已复制到剪贴板";
				this.tui.requestRender();
			})
			.catch(() => {
				this.status = "复制失败";
				this.tui.requestRender();
			});
	}

	private deleteSelected(): void {
		const picked = this.scopedEntries()[this.selectedIndex];
		if (!picked) return;
		void deleteMemory(picked.scope, this.cwd, picked.entry.id).then((removed) => {
			this.reload();
			this.status = removed ? `已删除 [${picked.scope}] ${picked.entry.key}` : "条目不存在，可能已被删除";
			if (this.mode === "detail") this.mode = "entries";
			this.tui.requestRender();
		});
	}

	private detailLines(): string[] {
		const picked = this.scopedEntries()[this.selectedIndex]!;
		return [`[${picked.scope}] ${picked.entry.key}`, "", ...picked.entry.text.split("\n")];
	}

	private hint(): string {
		if (this.mode === "entries") {
			const nextScope = this.scope === "all" ? "workspace" : this.scope === "workspace" ? "global" : "全部";
			return `Tab 只看${nextScope}  ↑↓ 选择  Enter 全文  c 复制  Esc 退出`;
		}
		return "↑↓ 滚动  d 删除  c 复制  Esc 返回";
	}

	render(width: number): string[] {
		const rows = this.contentRows();
		const counts = {
			workspace: this.entries.filter((picked) => picked.scope === "workspace").length,
			global: this.entries.filter((picked) => picked.scope === "global").length,
		};
		const title =
			this.mode === "entries"
				? `跨会话记忆 — ${this.scope}（workspace ${counts.workspace} 条 / global ${counts.global} 条）`
				: `全文：${truncateToWidth(this.scopedEntries()[this.selectedIndex]?.entry.key ?? "", Math.max(20, width - 10))}`;
		const content = this.mode === "entries" ? this.renderEntries(width) : this.renderDetail(width);
		// overlay 高度自适应内容：必须补空行到内容区满额，盒子才会铺满整个终端。
		const padded = content.slice(0, rows);
		while (padded.length < rows) padded.push("");
		return [
			truncateToWidth(title, width),
			"",
			...padded,
			"",
			truncateToWidth(this.status ? `${this.hint()}  ✓ ${this.status}` : this.hint(), width),
		];
	}

	private renderEntries(width: number): string[] {
		const entries = this.scopedEntries();
		if (entries.length === 0) {
			return [
				"（暂无记忆条目）",
				truncateToWidth(`workspace 目录：${workspaceMemoryDir(this.cwd)}`, width),
				truncateToWidth(`global 目录：${globalMemoryDir()}`, width),
			];
		}
		const rows = this.contentRows();
		this.entryWindow.reveal(this.selectedIndex, rows, entries.length);
		const start = this.entryWindow.top();
		const lines: string[] = [];
		for (let index = start; index < Math.min(entries.length, start + rows); index++) {
			const picked = entries[index]!;
			const marker = index === this.selectedIndex ? "▸ " : "  ";
			lines.push(truncateToWidth(`${marker}[${picked.scope}] ${picked.entry.key} — ${picked.entry.text}`, width));
		}
		lines.push(this.scrollIndicator(start, entries.length, rows));
		return lines;
	}

	private renderDetail(width: number): string[] {
		const lines = this.detailLines();
		const rows = this.contentRows();
		this.detailWindow.clamp(rows, lines.length);
		const start = this.detailWindow.top();
		const shown = lines.slice(start, start + rows).map((line) => truncateToWidth(line, width));
		shown.push(this.scrollIndicator(start, lines.length, rows));
		return shown;
	}

	private scrollIndicator(start: number, total: number, rows: number): string {
		if (total <= rows) return "";
		return `（${start + 1}-${Math.min(total, start + rows)} / ${total}）`;
	}
}
