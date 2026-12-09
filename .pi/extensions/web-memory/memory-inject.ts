/**
 * 注入文本构建：把记忆条目编译成追加到系统提示的文本（机制同官方示例 claude-rules.ts）。
 * 带 token 预算：workspace 条目优先，同级按新到旧；超出预算从最旧开始截断，
 * 并在注入文本末尾注明"部分记忆未注入"。
 */

import type { MemoryCollection, MemoryEntry } from "./memory-store.ts";

/** 默认注入预算（约 2000 token）。可用环境变量 PI_MEMORY_BUDGET_TOKENS 覆盖。 */
const DEFAULT_BUDGET_TOKENS = 2000;

/**
 * 粗略 token 估算：CJK 字符（含全角标点）按 1 token 计，其余按 4 字符折 1 token。
 * 只用于预算控制，不需要精确分词。
 */
export function estimateTokens(text: string): number {
	let cjk = 0;
	let other = 0;
	for (const ch of text) {
		const code = ch.codePointAt(0);
		if (code !== undefined && code >= 0x2e80) {
			cjk++;
		} else {
			other++;
		}
	}
	return Math.ceil(cjk + other / 4);
}

/** 读取注入预算（token 数）。环境变量是字符串输入，属于信任边界，需要校验。 */
export function memoryBudgetTokens(): number {
	const raw = process.env.PI_MEMORY_BUDGET_TOKENS;
	if (raw !== undefined && raw.trim() !== "") {
		const parsed = Number(raw);
		if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
	}
	return DEFAULT_BUDGET_TOKENS;
}

function renderEntry(entry: MemoryEntry, scope: "workspace" | "global"): string {
	return `- [${scope}] ${entry.key}: ${entry.text}`;
}

const INTRO = `## 跨会话记忆

以下是此前保存的持久记忆（格式 [作用域] 主题: 内容）。相关问答可直接引用；同主题同时存在 workspace 与 global 条目时，workspace 优先（列表中已去重，只保留 workspace 版本）：`;

const RULES = `使用规则：
- 用户要求"记住……"时，先对照上面列表：已有同主题条目则用 memory_write 更新（相同 key 覆盖旧内容），没有则新增。
- 项目相关记忆用 workspace 作用域，用户个人偏好用 global 作用域。
- 上面列表不够回答记忆相关问题时，用 memory_search 检索全部条目。`;

export interface InjectionResult {
	/** 追加到系统提示末尾的完整注入文本 */
	prompt: string;
	/** 实际注入的条目数 */
	injectedCount: number;
	/** 超出预算被跳过的条目数 */
	skippedCount: number;
}

/**
 * 构建注入文本。没有可用条目或预算内一条都放不下时返回 undefined（本次不注入）。
 * 候选顺序：workspace 条目（新到旧）在前，global 条目（新到旧、去掉被 workspace
 * 同 key 遮蔽的）在后；依次放入，放不下的（以及其后全部更旧的）按超限截断。
 */
export function buildMemoryInjection(all: MemoryCollection, budgetTokens: number): InjectionResult | undefined {
	const workspaceKeys = new Set(all.workspace.map((e) => e.key));
	const byNewest = (a: MemoryEntry, b: MemoryEntry) => b.created - a.created;
	const workspace = [...all.workspace].sort(byNewest);
	const global = [...all.global].filter((e) => !workspaceKeys.has(e.key)).sort(byNewest);
	const candidates: Array<{ entry: MemoryEntry; scope: "workspace" | "global" }> = [
		...workspace.map((entry) => ({ entry, scope: "workspace" as const })),
		...global.map((entry) => ({ entry, scope: "global" as const })),
	];
	if (candidates.length === 0) return undefined;

	const noticeReserve = estimateTokens(
		`（部分记忆未注入：${candidates.length} 条较早记忆超出 token 预算 ${budgetTokens}，已跳过）`,
	);
	let used = estimateTokens(INTRO) + estimateTokens(RULES) + noticeReserve;
	const taken: Array<{ entry: MemoryEntry; scope: "workspace" | "global" }> = [];
	for (const candidate of candidates) {
		const cost = estimateTokens(renderEntry(candidate.entry, candidate.scope)) + 1;
		if (used + cost > budgetTokens) break;
		taken.push(candidate);
		used += cost;
	}
	if (taken.length === 0) return undefined;
	const skippedCount = candidates.length - taken.length;

	const lines = [
		INTRO,
		"",
		...taken.map((c) => renderEntry(c.entry, c.scope)),
		"",
		RULES,
	];
	if (skippedCount > 0) {
		lines.push(
			`（部分记忆未注入：${skippedCount} 条较早记忆超出 token 预算 ${budgetTokens}，已跳过）`,
		);
	}
	return { prompt: lines.join("\n"), injectedCount: taken.length, skippedCount };
}
