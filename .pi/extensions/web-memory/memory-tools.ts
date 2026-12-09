/**
 * 提供给模型的记忆工具：memory_write（保存/更新）与 memory_search（检索）。
 * 对话中说"记住……"时模型调用 memory_write；需要回忆跨会话信息时调用 memory_search。
 */

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { loadAllMemories, searchEntries, upsertMemory } from "./memory-store.ts";
import type { MemoryEntry, MemoryScope } from "./memory-store.ts";

/** 记忆内容必须是单行文本，才能保证 JSONL 每行一条、注入列表每条一行。 */
function normalizeText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function scopeLabel(scope: MemoryScope): string {
	return scope === "workspace" ? "workspace（.pi/memory/）" : "global（~/.pi/agent/memory/）";
}

function formatEntries(entries: MemoryEntry[], scope: MemoryScope): string[] {
	return entries.map((e) => `- [${scope}] ${e.key}: ${e.text}`);
}

export function registerMemoryTools(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "memory_write",
		label: "Memory Write",
		description:
			"保存或更新一条跨会话记忆。同作用域内相同 key 视为同一条目（更新内容），不同 key 新增。",
		promptSnippet: "保存/更新跨会话记忆（用户说\"记住……\"时调用）",
		promptGuidelines: [
			"用户要求记住某事（如\"记住：本项目测试用 ./test.sh\"）时，用 memory_write 保存；先对照系统提示中的记忆列表，已有同主题条目就复用其 key 更新，避免重复新增。",
		],
		parameters: Type.Object({
			key: Type.String({ description: "短主题（冲突身份），例如：测试命令、代码风格、用户偏好" }),
			text: Type.String({ description: "记忆内容，一句话，不要换行" }),
			scope: Type.Optional(
				StringEnum(["workspace", "global"] as const, {
					description: "存储作用域：workspace 存本项目（默认），global 跨项目（用户个人偏好）",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const scope: MemoryScope = params.scope ?? "workspace";
			const key = params.key.trim();
			const { entry, updated } = await upsertMemory(scope, ctx.cwd, key, normalizeText(params.text));
			const action = updated ? "已更新" : "已保存";
			return {
				content: [{ type: "text", text: `${action}（${scopeLabel(scope)}）[${scope}] ${entry.key}: ${entry.text}` }],
				details: {},
			};
		},
	});

	pi.registerTool({
		name: "memory_search",
		label: "Memory Search",
		description: "按关键词检索全部跨会话记忆（workspace + global），大小写不敏感的子串匹配。空关键词列出全部。",
		promptSnippet: "检索跨会话记忆（需要回忆已保存信息时调用）",
		promptGuidelines: [
			"需要回忆之前保存的记忆而系统提示中的列表没有相关内容时，用 memory_search 检索。",
		],
		parameters: Type.Object({
			query: Type.String({ description: "关键词，匹配记忆的主题或内容；传空字符串列出全部" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const all = loadAllMemories(ctx.cwd);
			const lines = [
				...formatEntries(searchEntries(all.workspace, params.query), "workspace"),
				...formatEntries(searchEntries(all.global, params.query), "global"),
			];
			if (lines.length === 0) {
				return { content: [{ type: "text", text: "未找到匹配的记忆。" }], details: {} };
			}
			return { content: [{ type: "text", text: `共 ${lines.length} 条：\n${lines.join("\n")}` }], details: {} };
		},
	});
}
