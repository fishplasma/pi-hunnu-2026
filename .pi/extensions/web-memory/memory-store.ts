/**
 * 记忆存储：workspace（<cwd>/.pi/memory/）与 global（~/.pi/agent/memory/）两个作用域的
 * 条目读写与检索。存储格式为 JSONL（每行一个 JSON 对象），便于手工编辑；
 * 坏行（无法解析或字段缺失）直接跳过，不影响其他条目。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, withFileMutationQueue } from "@earendil-works/pi-coding-agent";

export type MemoryScope = "workspace" | "global";

export interface MemoryEntry {
	/** 作用域内唯一 id，删除时定位条目 */
	id: string;
	/** 短主题，冲突身份：两个作用域出现相同 key 时 workspace 遮蔽 global */
	key: string;
	/** 记忆内容（单行文本，写入时已折叠换行） */
	text: string;
	/** 创建/更新时间（epoch ms），注入预算按新旧截断的排序依据 */
	created: number;
}

/** 两个作用域各一份条目列表 */
export interface MemoryCollection {
	workspace: MemoryEntry[];
	global: MemoryEntry[];
}

const MEMORY_FILE = "memories.jsonl";

export function workspaceMemoryDir(cwd: string): string {
	return path.join(cwd, CONFIG_DIR_NAME, "memory");
}

export function globalMemoryDir(): string {
	return path.join(getAgentDir(), "memory");
}

function scopeMemoryDir(scope: MemoryScope, cwd: string): string {
	return scope === "workspace" ? workspaceMemoryDir(cwd) : globalMemoryDir();
}

function newId(): string {
	return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** 单行解析。记忆文件由用户手工编辑，属于信任边界，字段必须逐个校验。 */
function parseMemoryLine(line: string): MemoryEntry | undefined {
	const raw: unknown = JSON.parse(line);
	if (typeof raw !== "object" || raw === null) return undefined;
	const record = raw as Record<string, unknown>;
	if (
		typeof record.id !== "string" ||
		typeof record.key !== "string" ||
		typeof record.text !== "string" ||
		typeof record.created !== "number"
	) {
		return undefined;
	}
	return { id: record.id, key: record.key, text: record.text, created: record.created };
}

/** 读取一个作用域的全部条目。文件缺失或不可读返回空列表。 */
export function loadScope(dir: string): MemoryEntry[] {
	const file = path.join(dir, MEMORY_FILE);
	let content: string;
	try {
		content = fs.readFileSync(file, "utf8");
	} catch {
		return [];
	}
	const entries: MemoryEntry[] = [];
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const entry = parseMemoryLine(trimmed);
			if (entry) entries.push(entry);
		} catch {
			// 坏行：跳过，不崩溃
		}
	}
	return entries;
}

/** 读取两个作用域的全部条目 */
export function loadAllMemories(cwd: string): MemoryCollection {
	return {
		workspace: loadScope(workspaceMemoryDir(cwd)),
		global: loadScope(globalMemoryDir()),
	};
}

function byNewest(a: MemoryEntry, b: MemoryEntry): number {
	return b.created - a.created;
}

/** 按关键词（大小写不敏感的子串，匹配 key 与 text）检索；空关键词返回全部条目。按新到旧排序。 */
export function searchEntries(entries: MemoryEntry[], query: string): MemoryEntry[] {
	const q = query.trim().toLowerCase();
	const sorted = [...entries].sort(byNewest);
	if (!q) return sorted;
	return sorted.filter((e) => `${e.key}\n${e.text}`.toLowerCase().includes(q));
}

function serialize(entries: MemoryEntry[]): string {
	return entries.map((e) => JSON.stringify(e)).join("\n") + (entries.length > 0 ? "\n" : "");
}

async function writeScope(dir: string, entries: MemoryEntry[]): Promise<void> {
	const file = path.join(dir, MEMORY_FILE);
	await fs.promises.mkdir(dir, { recursive: true });
	await withFileMutationQueue(file, async () => {
		await fs.promises.writeFile(file, serialize(entries), "utf8");
	});
}

export interface UpsertResult {
	entry: MemoryEntry;
	/** true 表示同 key 条目已存在、本次为更新 */
	updated: boolean;
}

/** 保存或更新一条记忆：同作用域内同 key 视为同一条目，更新内容并把时间提到最新。 */
export async function upsertMemory(scope: MemoryScope, cwd: string, key: string, text: string): Promise<UpsertResult> {
	const dir = scopeMemoryDir(scope, cwd);
	const entries = loadScope(dir);
	const now = Date.now();
	const existing = entries.find((e) => e.key === key);
	if (existing) {
		existing.text = text;
		existing.created = now;
		await writeScope(dir, entries);
		return { entry: existing, updated: true };
	}
	const entry: MemoryEntry = { id: newId(), key, text, created: now };
	entries.push(entry);
	await writeScope(dir, entries);
	return { entry, updated: false };
}

/** 按 id 删除一个作用域内的条目；找不到返回 false。 */
export async function deleteMemory(scope: MemoryScope, cwd: string, id: string): Promise<boolean> {
	const dir = scopeMemoryDir(scope, cwd);
	const entries = loadScope(dir);
	const next = entries.filter((e) => e.id !== id);
	if (next.length === entries.length) return false;
	await writeScope(dir, next);
	return true;
}
