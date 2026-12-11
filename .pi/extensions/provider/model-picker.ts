/**
 * 模型多选器：通过 ctx.ui.custom 的全屏覆盖层，从 fetch 到的模型列表中选择要接入的模型。
 * Tab 切换 搜索框/模型列表，↑/↓ 滚动，空格切换选中，i 编辑选中模型的元信息
 * （↑/↓ 选字段，数字字段直接输入，空格切换布尔，←/→ 切换枚举），Enter 确认，Esc 取消。
 * 进入编辑前按模型 id 做家族识别预填。
 */

import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { Component, KeybindingsManager, TUI } from "@earendil-works/pi-tui";
import { prefillMeta } from "./provider-store.ts";
import type { UserModelMeta } from "./provider-store.ts";
import { ScrollWindow } from "./scroll-window.ts";

// render() 在内容区之外还输出 4 行：标题、标题后空行、hint 前空行、hint。
const HINT_LINES = 4;
const MIN_ROWS = 6;

type Focus = "search" | "list";

/** meta 编辑器的字段：按 kind 判别，数字直接输入，布尔空格切换，枚举左右切换。 */
type MetaField =
	| { kind: "number"; key: "contextWindow" | "maxTokens" | "costInput" | "costOutput"; label: string }
	| { kind: "bool"; key: "vision"; label: string }
	| { kind: "enum"; key: "thinkingFormat"; label: string; choices: readonly string[] };

const META_FIELDS: readonly MetaField[] = [
	{ kind: "number", key: "contextWindow", label: "上下文窗口（tokens）" },
	{ kind: "number", key: "maxTokens", label: "最大输出（tokens）" },
	{ kind: "bool", key: "vision", label: "图片输入" },
	{ kind: "number", key: "costInput", label: "输入价格（$/M tokens）" },
	{ kind: "number", key: "costOutput", label: "输出价格（$/M tokens）" },
	{ kind: "enum", key: "thinkingFormat", label: "thinking 格式", choices: ["", "zai", "deepseek", "openai", "qwen", "chat-template"] },
];

interface EditorState {
	modelId: string;
	fieldIndex: number;
	draft: UserModelMeta;
}

/** token 数的人类可读格式：262144 → 262K，1048576 → 1M。 */
function humanTokens(value: number): string {
	if (value >= 1_000_000 && value % 100_000 === 0) return `${Math.round(value / 1_000_000)}M`;
	if (value >= 1000) return `${Math.round(value / 1000)}K`;
	return String(value);
}

export interface ModelPickResult {
	models: UserModelMeta[];
}

export class ModelPicker implements Component {
	readonly capturesViewportInput = true;
	private focus: Focus = "list";
	private search = "";
	private cursor = 0;
	private readonly selected = new Map<string, UserModelMeta>();
	private editor: EditorState | undefined;
	private readonly listWindow = new ScrollWindow();
	private status = "";
	private readonly tui: TUI;
	private readonly ids: string[];
	private readonly kb: KeybindingsManager;
	private readonly done: (result: ModelPickResult | undefined) => void;

	constructor(
		tui: TUI,
		ids: string[],
		kb: KeybindingsManager,
		done: (result: ModelPickResult | undefined) => void,
		initial: UserModelMeta[] = [],
	) {
		this.tui = tui;
		this.ids = ids;
		this.kb = kb;
		this.done = done;
		// 编辑流程复用：预选 provider 现有模型，反选即删除，i 编辑元信息。
		for (const meta of initial) this.selected.set(meta.id, meta);
	}

	invalidate(): void {
		// 状态都是即时计算的，无需失效缓存。
	}

	private filtered(): string[] {
		const query = this.search.trim().toLowerCase();
		return query === "" ? this.ids : this.ids.filter((id) => id.toLowerCase().includes(query));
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
		if (this.editor) this.handleEditorInput(data);
		else if (this.focus === "search") this.handleSearchInput(data);
		else this.handleListInput(data);
		this.tui.requestRender();
	}

	private handleSearchInput(data: string): void {
		if (this.kb.matches(data, "tui.select.cancel")) {
			this.done(undefined);
			return;
		}
		if (matchesKey(data, "tab") || this.kb.matches(data, "tui.select.confirm")) {
			this.focus = "list";
			return;
		}
		if (matchesKey(data, "backspace")) {
			this.search = this.search.slice(0, -1);
			this.cursor = 0;
			return;
		}
		// 可打印字符进入搜索框。
		if (data.length === 1 && data >= " " && data !== "\x7f") {
			this.search += data;
			this.cursor = 0;
		}
	}

	private handleListInput(data: string): void {
		const items = this.filtered();
		const rows = this.contentRows();
		if (this.kb.matches(data, "tui.select.cancel")) {
			this.done(undefined);
			return;
		}
		if (matchesKey(data, "tab")) {
			this.focus = "search";
			return;
		}
		if (this.kb.matches(data, "tui.select.up")) {
			this.cursor = Math.max(0, this.cursor - 1);
			this.listWindow.reveal(this.cursor, rows, items.length);
			return;
		}
		if (this.kb.matches(data, "tui.select.down")) {
			this.cursor = Math.min(items.length - 1, this.cursor + 1);
			this.listWindow.reveal(this.cursor, rows, items.length);
			return;
		}
		if (data === " ") {
			const id = items[this.cursor];
			if (id === undefined) return;
			if (this.selected.has(id)) this.selected.delete(id);
			else this.selected.set(id, prefillMeta(id));
			return;
		}
		if (data === "i" || data === "I") {
			const id = items[this.cursor];
			if (id === undefined) return;
			const meta = this.selected.get(id) ?? prefillMeta(id);
			this.selected.set(id, meta);
			this.editor = { modelId: id, fieldIndex: 0, draft: { ...meta } };
			return;
		}
		if (this.kb.matches(data, "tui.select.confirm")) {
			this.done({ models: [...this.selected.values()] });
		}
	}

	private handleEditorInput(data: string): void {
		const editor = this.editor!;
		const field = META_FIELDS[editor.fieldIndex]!;
		if (this.kb.matches(data, "tui.select.cancel")) {
			this.editor = undefined;
			return;
		}
		if (this.kb.matches(data, "tui.select.up")) {
			editor.fieldIndex = Math.max(0, editor.fieldIndex - 1);
			return;
		}
		if (this.kb.matches(data, "tui.select.down")) {
			editor.fieldIndex = Math.min(META_FIELDS.length - 1, editor.fieldIndex + 1);
			return;
		}
		if (this.kb.matches(data, "tui.select.confirm")) {
			this.selected.set(editor.modelId, { ...editor.draft });
			this.editor = undefined;
			this.status = `已更新 ${editor.modelId}`;
			return;
		}
		if (field.kind === "bool" && (data === " " || matchesKey(data, "left") || matchesKey(data, "right"))) {
			editor.draft.vision = !editor.draft.vision;
			return;
		}
		if (field.kind === "enum" && (matchesKey(data, "left") || matchesKey(data, "right"))) {
			const index = field.choices.indexOf(editor.draft.thinkingFormat);
			const delta = matchesKey(data, "left") ? -1 : 1;
			editor.draft.thinkingFormat = field.choices[(index + delta + field.choices.length) % field.choices.length]!;
			return;
		}
		if (field.kind === "number") {
			const text = String(editor.draft[field.key]);
			if (data.length === 1 && data >= "0" && data <= "9") {
				editor.draft[field.key] = Number(text === "0" ? data : text + data) || 0;
				return;
			}
			if (matchesKey(data, "backspace")) {
				editor.draft[field.key] = Number(text.slice(0, -1)) || 0;
				return;
			}
		}
	}

	private fieldValue(editor: EditorState, field: MetaField): string {
		const value = editor.draft[field.key];
		if (field.kind === "bool") return value ? "开" : "关";
		if (field.kind === "enum") return value === "" ? "（自动探测）" : value;
		return String(value);
	}

	private hint(): string {
		if (this.editor) return "↑↓ 字段  数字直接输入  空格切换  ←→ 切换  Enter 保存  Esc 取消";
		if (this.focus === "search") return "输入过滤  Tab 到列表  Esc 取消";
		return `Tab 搜索  ↑↓ 选择  空格 选中(${this.selected.size})  i 编辑  Enter 完成  Esc 取消`;
	}

	render(width: number): string[] {
		const rows = this.contentRows();
		const title = this.editor
			? `编辑模型元信息：${truncateToWidth(this.editor.modelId, Math.max(20, width - 14))}`
			: `选择要接入的模型（已选 ${this.selected.size} 个）`;
		const searchLines = this.focus === "search" || this.search !== "" ? [truncateToWidth(`${this.focus === "search" ? "▸" : " "} 搜索: ${this.search}_`, width), ""] : [];
		const listRows = rows - searchLines.length;
		const listLines = this.editor ? this.renderEditor(width) : this.renderList(width, listRows);
		const padded = listLines.slice(0, rows);
		while (padded.length < rows) padded.push("");
		return [
			truncateToWidth(title, width),
			"",
			...searchLines,
			...padded,
			"",
			truncateToWidth(this.status ? `${this.hint()}  ✓ ${this.status}` : this.hint(), width),
		];
	}

	private renderList(width: number, rows: number): string[] {
		const items = this.filtered();
		if (items.length === 0) return ["（无匹配模型）"];
		this.listWindow.reveal(this.cursor, rows, items.length);
		const start = this.listWindow.top();
		const lines: string[] = [];
		for (let index = start; index < Math.min(items.length, start + rows); index++) {
			const id = items[index]!;
			const mark = this.selected.has(id) ? "[x]" : "[ ]";
			const cursorMark = this.focus === "list" && index === this.cursor ? "▸" : " ";
			lines.push(truncateToWidth(`${cursorMark} ${mark} ${id}`, width));
			// Peek 行：高亮条目下方直接显示当前元信息（未编辑时即家族预填值），免去逐个按 i 查看。
			if (this.focus === "list" && index === this.cursor) {
				const meta = this.selected.get(id) ?? prefillMeta(id);
				const summary = `ctx ${humanTokens(meta.contextWindow)} · 输出 ${humanTokens(meta.maxTokens)} · 图片 ${meta.vision ? "开" : "关"} · $${meta.costInput}/$${meta.costOutput} 每M · thinking ${meta.thinkingFormat || "自动"}`;
				lines.push(truncateToWidth(`      ${summary}`, width));
			}
		}
		if (items.length > rows) lines.push(`（${start + 1}-${Math.min(items.length, start + rows)} / ${items.length}）`);
		return lines;
	}

	private renderEditor(width: number): string[] {
		const editor = this.editor!;
		return META_FIELDS.map((field, index) => {
			const marker = index === editor.fieldIndex ? "▸ " : "  ";
			return truncateToWidth(`${marker}${field.label}: ${this.fieldValue(editor, field)}`, width);
		});
	}
}
