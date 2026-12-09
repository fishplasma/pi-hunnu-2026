/**
 * 搜索记录浏览器：通过 ctx.ui.custom 的全屏覆盖层展示，供 /websearch 面板浏览记录。
 * 三级视图，全部可滚动：
 *   1. 记录列表：↑/↓ 选择、Enter 看该条的结果列表、Tab 切换 本会话/全部、c 复制记录全文、Esc 退出；
 *   2. 结果列表：↑/↓ 选择、Enter 看单条结果全文、c 复制记录全文、Esc 返回记录列表；
 *   3. 结果全文：↑/↓ 滚动、c 复制本条结果、Esc 返回结果列表。
 * 底部 hint 行常驻显示可用按键，复制后在原位显示"已复制"。
 */

import { copyToClipboard } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { Component, KeybindingsManager, TUI } from "@earendil-works/pi-tui";
import { entryDetail, entryLabel, formatCost, formatTime } from "./search-history.ts";
import type { SearchHistoryEntry } from "./search-history.ts";

// render() 在内容区之外还输出 4 行：标题、标题后空行、hint 前空行、hint。
const HINT_LINES = 4;
/** 每屏内容行数的下限，防止极端小终端下渲染出负数行。 */
const MIN_ROWS = 6;

type ViewMode = "entries" | "results" | "detail";

/** 滚动窗口：只保存偏移，行数与总数在每次操作时传入（终端高度可变）。 */
class ScrollWindow {
	private offset = 0;

	reveal(index: number, rows: number, total: number): void {
		if (index < this.offset) this.offset = index;
		if (index >= this.offset + rows) this.offset = index - rows + 1;
		this.clamp(rows, total);
	}

	scrollUp(rows: number, total: number): void {
		this.offset -= 1;
		this.clamp(rows, total);
	}

	scrollDown(rows: number, total: number): void {
		this.offset += 1;
		this.clamp(rows, total);
	}

	end(rows: number, total: number): void {
		this.offset = total - rows;
		this.clamp(rows, total);
	}

	reset(): void {
		this.offset = 0;
	}

	top(): number {
		return this.offset;
	}

	clamp(rows: number, total: number): void {
		this.offset = Math.max(0, Math.min(this.offset, Math.max(0, total - rows)));
	}
}

export class SearchHistoryBrowser implements Component {
	readonly capturesViewportInput = true;
	private mode: ViewMode = "entries";
	/** Tab 切换的会话过滤；entries 在过滤后展示。 */
	private scope: "all" | "session" = "all";
	private entryIndex = 0;
	private resultIndex = 0;
	private readonly entryWindow = new ScrollWindow();
	private readonly resultWindow = new ScrollWindow();
	private readonly detailWindow = new ScrollWindow();
	private status = "";
	private readonly tui: TUI;
	private readonly entries: SearchHistoryEntry[];
	private readonly currentSession: string;
	private readonly done: () => void;
	private readonly kb: KeybindingsManager;

	constructor(tui: TUI, entries: SearchHistoryEntry[], currentSession: string, done: () => void, kb: KeybindingsManager) {
		this.tui = tui;
		this.entries = entries;
		this.currentSession = currentSession;
		this.done = done;
		// 键位走宿主键位管理器（tui.select.*），与官方列表一致且尊重用户重绑。
		this.kb = kb;
	}

	invalidate(): void {
		// 状态都是即时计算的，无需失效缓存。
	}

	private scopedEntries(): SearchHistoryEntry[] {
		return this.scope === "session"
			? this.entries.filter((entry) => entry.session === this.currentSession)
			: this.entries;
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
		else if (this.mode === "results") this.handleResultsInput(data);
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
			this.scope = this.scope === "all" ? "session" : "all";
			this.entryIndex = 0;
			this.entryWindow.reset();
			return;
		}
		if (this.kb.matches(data, "tui.select.up")) {
			this.entryIndex = Math.max(0, this.entryIndex - 1);
			this.entryWindow.reveal(this.entryIndex, rows, total);
			return;
		}
		if (this.kb.matches(data, "tui.select.down")) {
			this.entryIndex = Math.min(total - 1, this.entryIndex + 1);
			this.entryWindow.reveal(this.entryIndex, rows, total);
			return;
		}
		if (matchesKey(data, "home")) {
			this.entryIndex = 0;
			this.entryWindow.reveal(0, rows, total);
			return;
		}
		if (matchesKey(data, "end")) {
			this.entryIndex = total - 1;
			this.entryWindow.reveal(this.entryIndex, rows, total);
			return;
		}
		if (this.kb.matches(data, "tui.select.confirm") && total > 0) {
			this.mode = "results";
			this.resultIndex = 0;
			this.resultWindow.reset();
			return;
		}
		if (data === "c" || data === "C") this.copyText(entryDetail(this.scopedEntries()[this.entryIndex]!), "已复制记录全文");
	}

	private handleResultsInput(data: string): void {
		const results = this.scopedEntries()[this.entryIndex]?.results ?? [];
		const rows = this.contentRows();
		if (this.kb.matches(data, "tui.select.cancel")) {
			this.mode = "entries";
			return;
		}
		if (this.kb.matches(data, "tui.select.up")) {
			this.resultIndex = Math.max(0, this.resultIndex - 1);
			this.resultWindow.reveal(this.resultIndex, rows, results.length);
			return;
		}
		if (this.kb.matches(data, "tui.select.down")) {
			this.resultIndex = Math.min(results.length - 1, this.resultIndex + 1);
			this.resultWindow.reveal(this.resultIndex, rows, results.length);
			return;
		}
		if (matchesKey(data, "home")) {
			this.resultIndex = 0;
			this.resultWindow.reveal(0, rows, results.length);
			return;
		}
		if (matchesKey(data, "end")) {
			this.resultIndex = results.length - 1;
			this.resultWindow.reveal(this.resultIndex, rows, results.length);
			return;
		}
		if (this.kb.matches(data, "tui.select.confirm") && results.length > 0) {
			this.mode = "detail";
			this.detailWindow.reset();
			return;
		}
		if (data === "c" || data === "C") this.copyText(entryDetail(this.scopedEntries()[this.entryIndex]!), "已复制记录全文");
	}

	private handleDetailInput(data: string): void {
		const lines = this.detailLines();
		const rows = this.contentRows();
		if (this.kb.matches(data, "tui.select.cancel")) {
			this.mode = "results";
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
		if (data === "c" || data === "C") {
			const result = this.scopedEntries()[this.entryIndex]?.results[this.resultIndex];
			if (result) this.copyText(`${result.title}\n${result.url}\n${result.snippet}`, "已复制本条结果");
		}
	}

	private copyText(text: string, message: string): void {
		void copyToClipboard(text)
			.then(() => {
				this.status = message;
				this.tui.requestRender();
			})
			.catch(() => {
				this.status = "复制失败";
				this.tui.requestRender();
			});
	}

	/** 当前选中结果的全文明细。 */
	private detailLines(): string[] {
		const entry = this.scopedEntries()[this.entryIndex]!;
		const result = entry.results[this.resultIndex]!;
		return [
			`记录：${entry.query}（${formatTime(entry.ts)}，会话 ${entry.session}）`,
			"",
			`标题: ${result.title}`,
			`URL: ${result.url}`,
			"摘要（全文）:",
			...result.snippet.split("\n"),
		];
	}

	private hint(): string {
		const copyHint = "c 复制";
		if (this.mode === "entries") return `Tab ${this.scope === "all" ? "只看本会话" : "看全部"}  ↑↓ 选择  Enter 详情  ${copyHint}  Esc 退出`;
		if (this.mode === "results") return `↑↓ 选择  Enter 全文  ${copyHint}  Esc 返回`;
		return `↑↓ 滚动  ${copyHint}  Esc 返回`;
	}

	render(width: number): string[] {
		const rows = this.contentRows();
		const title =
			this.mode === "entries"
				? `web_search 搜索记录 — ${this.scope === "all" ? "全部会话" : "本会话"}（本会话 ${this.entries.filter((entry) => entry.session === this.currentSession).length} 条 / 全部 ${this.entries.length} 条，共 ${formatCost(this.entries.length)}）`
				: `详情：${truncateToWidth(this.scopedEntries()[this.entryIndex]?.query ?? "", Math.max(20, width - 10))}`;
		const content =
			this.mode === "entries"
				? this.renderEntries(width)
				: this.mode === "results"
					? this.renderResults(width)
					: this.renderDetail(width);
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
		if (entries.length === 0) return ["（暂无搜索记录）"];
		const rows = this.contentRows();
		this.entryWindow.reveal(this.entryIndex, rows, entries.length);
		const start = this.entryWindow.top();
		const lines: string[] = [];
		for (let index = start; index < Math.min(entries.length, start + rows); index++) {
			const marker = index === this.entryIndex ? "▸ " : "  ";
			lines.push(truncateToWidth(`${marker}${entryLabel(entries[index]!)}`, width));
		}
		lines.push(this.scrollIndicator(start, entries.length, rows));
		return lines;
	}

	private renderResults(width: number): string[] {
		const entry = this.scopedEntries()[this.entryIndex]!;
		const rows = this.contentRows();
		this.resultWindow.reveal(this.resultIndex, rows, entry.results.length);
		const start = this.resultWindow.top();
		const lines: string[] = [];
		for (let index = start; index < Math.min(entry.results.length, start + rows); index++) {
			const result = entry.results[index]!;
			const marker = index === this.resultIndex ? "▸ " : "  ";
			lines.push(truncateToWidth(`${marker}${index + 1}. ${result.title}`, width));
			if (index === this.resultIndex) lines.push(truncateToWidth(`    ${result.url}`, width));
		}
		lines.push(this.scrollIndicator(start, entry.results.length, rows));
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
