/**
 * Session reading utilities shared by /history and /daily.
 *
 * Sessions live under `sessions/<encoded-cwd>/<timestamp>_<id>.jsonl`. This module only
 * reads them (plus a cache under the agent dir) so scans never touch session files.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

export interface SessionMessageRecord {
	role: string;
	/** Entry timestamp in epoch milliseconds. */
	timestamp: number;
	/** Searchable text: visible text, thinking, tool calls, tool results. */
	text: string;
	usage?: UsageTotals;
}

export interface SessionRecord {
	path: string;
	id: string;
	cwd: string;
	name?: string;
	mtimeMs: number;
	size: number;
	startedAt: number;
	endedAt: number;
	messageCount: number;
	skippedLines: number;
	messages: SessionMessageRecord[];
}

export interface SessionIndex {
	records: SessionRecord[];
	cachedFiles: number;
}

interface CacheEntry {
	mtimeMs: number;
	size: number;
	record: SessionRecord;
}

interface CacheFile {
	version: number;
	files: Record<string, CacheEntry>;
}

const CACHE_VERSION = 2;
/** Cap indexed text per message so the cache stays small on large sessions. */
const MAX_INDEXED_TEXT = 8000;
/** Refuse to index absurdly large files (binary mistakes, runaway logs). */
const MAX_SESSION_BYTES = 64 * 1024 * 1024;

export function emptyUsage(): UsageTotals {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

export function addUsage(target: UsageTotals, source: UsageTotals | undefined): void {
	if (!source) return;
	target.input += source.input;
	target.output += source.output;
	target.cacheRead += source.cacheRead;
	target.cacheWrite += source.cacheWrite;
	target.cost += source.cost;
}

/** Reads PI_CODING_AGENT_DIR with the documented default of `~/.pi/agent`. */
export function agentDir(): string {
	const override = process.env.PI_CODING_AGENT_DIR;
	return override && override.trim() ? override : join(homedir(), ".pi", "agent");
}

export function cacheDir(): string {
	return join(agentDir(), "cache", "session-insights");
}

/**
 * Candidate session roots, in priority order. The env override wins, then the agent
 * dir, then the root inferred from the current session file.
 */
export function sessionRoots(currentSessionFile?: string): string[] {
	const roots: string[] = [];
	const sessionDirOverride = process.env.PI_CODING_AGENT_SESSION_DIR;
	if (sessionDirOverride && sessionDirOverride.trim()) roots.push(sessionDirOverride);
	roots.push(join(agentDir(), "sessions"));
	if (currentSessionFile) {
		// `<sessions>/<encoded-cwd>/<file>.jsonl` -> `<sessions>`
		roots.push(dirname(dirname(currentSessionFile)));
	}
	return dedupePaths(roots);
}

function dedupePaths(paths: string[]): string[] {
	const seen = new Set<string>();
	const result: string[] = [];
	for (const path of paths) {
		let key: string;
		try {
			key = resolve(path).toLowerCase();
		} catch {
			key = path.toLowerCase();
		}
		if (seen.has(key)) continue;
		seen.add(key);
		result.push(path);
	}
	return result;
}

/** Mirrors SessionManager's cwd-to-directory encoding: `C:\a\b` -> `--C--a-b--`. */
export function encodeSessionDirName(cwd: string): string {
	return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

export function listSessionFiles(roots: string[]): string[] {
	const files: string[] = [];
	for (const root of roots) {
		if (!existsSync(root)) continue;
		let entries: string[];
		try {
			entries = readdirSync(root);
		} catch {
			continue;
		}
		for (const entry of entries) {
			const dirPath = join(root, entry);
			let isDir = false;
			try {
				isDir = statSync(dirPath).isDirectory();
			} catch {
				continue;
			}
			if (!isDir) continue;
			let inner: string[];
			try {
				inner = readdirSync(dirPath);
			} catch {
				continue;
			}
			for (const name of inner) {
				if (!name.endsWith(".jsonl")) continue;
				files.push(join(dirPath, name));
			}
		}
	}
	return files;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseTimestamp(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		if (!Number.isNaN(parsed)) return parsed;
	}
	return undefined;
}

function readUsage(value: unknown): UsageTotals | undefined {
	const usage = asRecord(value);
	if (!usage) return undefined;
	const cost = asRecord(usage.cost);
	return {
		input: asNumber(usage.input) ?? 0,
		output: asNumber(usage.output) ?? 0,
		cacheRead: asNumber(usage.cacheRead) ?? 0,
		cacheWrite: asNumber(usage.cacheWrite) ?? 0,
		cost: asNumber(cost?.total) ?? 0,
	};
}

function textFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		const record = asRecord(block);
		if (!record) continue;
		if (record.type === "text") {
			const text = asString(record.text);
			if (text) parts.push(text);
		} else if (record.type === "thinking") {
			const thinking = asString(record.thinking);
			if (thinking) parts.push(thinking);
		} else if (record.type === "toolCall") {
			const name = asString(record.name) ?? "tool";
			const args = asRecord(record.arguments);
			parts.push(`${name} ${args ? JSON.stringify(args) : ""}`);
		}
	}
	return parts.join("\n");
}

function messageText(message: Record<string, unknown>): string {
	const role = asString(message.role);
	if (role === "user") return textFromContent(message.content);
	if (role === "assistant") return textFromContent(message.content);
	if (role === "toolResult") {
		const name = asString(message.toolName) ?? "tool";
		return `${name}\n${textFromContent(message.content)}`;
	}
	// Custom app messages: best-effort text extraction.
	return textFromContent(message.content);
}

/** Parse one session JSONL file. Malformed lines are skipped, never fatal. */
export function readSessionFile(path: string): SessionRecord | undefined {
	let stat: ReturnType<typeof statSync>;
	try {
		stat = statSync(path);
	} catch {
		return undefined;
	}
	if (!stat.isFile() || stat.size > MAX_SESSION_BYTES) return undefined;

	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		return undefined;
	}

	let header: Record<string, unknown> | undefined;
	let id = "";
	let cwd = "";
	let name: string | undefined;
	let skippedLines = 0;
	const messages: SessionMessageRecord[] = [];

	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			skippedLines += 1;
			continue;
		}
		const entry = asRecord(parsed);
		if (!entry) {
			skippedLines += 1;
			continue;
		}
		if (entry.type === "session") {
			header ??= entry;
			id = asString(entry.id) ?? id;
			cwd = asString(entry.cwd) ?? cwd;
			continue;
		}
		if (entry.type === "session_info") {
			const nextName = asString(entry.name);
			if (nextName) name = nextName;
			continue;
		}
		if (entry.type !== "message") continue;

		const message = asRecord(entry.message);
		if (!message) continue;
		const role = asString(message.role) ?? "unknown";
		const timestamp = parseTimestamp(entry.timestamp) ?? parseTimestamp(message.timestamp) ?? 0;
		messages.push({
			role,
			timestamp,
			text: messageText(message).slice(0, MAX_INDEXED_TEXT),
			usage: readUsage(message.usage),
		});
	}

	if (!header && messages.length === 0) return undefined;
	const timestamps = messages.map((message) => message.timestamp).filter((value) => value > 0);
	const headerTimestamp = parseTimestamp(header?.timestamp) ?? 0;
	const startedAt = timestamps.length > 0 ? Math.min(...timestamps) : headerTimestamp;
	const endedAt = timestamps.length > 0 ? Math.max(...timestamps) : headerTimestamp;

	return {
		path,
		id: id || path,
		cwd,
		name,
		mtimeMs: stat.mtimeMs,
		size: stat.size,
		startedAt,
		endedAt,
		messageCount: messages.length,
		skippedLines,
		messages,
	};
}

function loadCache(cachePath: string): CacheFile {
	try {
		const parsed = JSON.parse(readFileSync(cachePath, "utf8")) as CacheFile;
		if (parsed && parsed.version === CACHE_VERSION && parsed.files) return parsed;
	} catch {
		// Missing or corrupt cache: rebuild from scratch.
	}
	return { version: CACHE_VERSION, files: {} };
}

function saveCache(cachePath: string, cache: CacheFile): void {
	try {
		mkdirSync(dirname(cachePath), { recursive: true });
		writeFileSync(cachePath, JSON.stringify(cache));
	} catch {
		// A read-only home directory must not break the command.
	}
}

/**
 * Scan all session files, reusing cached parses for unchanged files (mtime + size).
 * This is the "incremental index": the first run parses everything, later runs only
 * re-read files that changed.
 */
export function loadSessionIndex(currentSessionFile?: string): SessionIndex {
	const roots = sessionRoots(currentSessionFile);
	const cachePath = join(cacheDir(), "sessions-index.json");
	const cache = loadCache(cachePath);
	const files = listSessionFiles(roots);
	const nextFiles: Record<string, CacheEntry> = {};
	const records: SessionRecord[] = [];
	let cachedFiles = 0;

	for (const path of files) {
		let stat: ReturnType<typeof statSync>;
		try {
			stat = statSync(path);
		} catch {
			continue;
		}
		const cached = cache.files[path];
		if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
			nextFiles[path] = cached;
			records.push(cached.record);
			cachedFiles += 1;
			continue;
		}
		const record = readSessionFile(path);
		if (!record) continue;
		nextFiles[path] = { mtimeMs: record.mtimeMs, size: record.size, record };
		records.push(record);
	}

	// Only rewrite the cache when files were added, removed, or re-parsed.
	const changed =
		cachedFiles !== Object.keys(nextFiles).length || Object.keys(cache.files).length !== Object.keys(nextFiles).length;
	if (changed) saveCache(cachePath, { version: CACHE_VERSION, files: nextFiles });
	records.sort((a, b) => b.endedAt - a.endedAt);
	return { records, cachedFiles };
}

function normalizeDirPath(path: string): string {
	return resolve(path).replace(/[/\\]+$/, "").toLowerCase();
}

/** Most recent session recorded in a working directory, if any. */
export function latestSessionForCwd(records: SessionRecord[], cwd: string): SessionRecord | undefined {
	const target = normalizeDirPath(cwd);
	let latest: SessionRecord | undefined;
	for (const record of records) {
		if (!record.cwd) continue;
		let recordCwd: string;
		try {
			recordCwd = normalizeDirPath(record.cwd);
		} catch {
			continue;
		}
		if (recordCwd !== target) continue;
		if (!latest || record.endedAt > latest.endedAt) latest = record;
	}
	return latest;
}

export function sessionLabel(record: SessionRecord): string {
	if (record.name) return record.name;
	const firstUserMessage = record.messages.find((message) => message.role === "user" && message.text.trim());
	if (firstUserMessage) {
		const text = firstUserMessage.text.replace(/\s+/g, " ").trim();
		return text.length > 40 ? `${text.slice(0, 37)}…` : text;
	}
	const base = record.path.split(/[/\\]/).pop() ?? record.id;
	return base.replace(/\.jsonl$/, "");
}

export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "0m";
	const totalMinutes = Math.round(ms / 60000);
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	if (hours === 0) return `${minutes}m`;
	return `${hours}h${minutes.toString().padStart(2, "0")}m`;
}

export function formatNumber(value: number): string {
	return value.toLocaleString("en-US");
}

export function formatCost(value: number): string {
	return `$${value.toFixed(4)}`;
}

export function formatDateTime(ms: number): string {
	if (!ms) return "-";
	const date = new Date(ms);
	const pad = (n: number) => n.toString().padStart(2, "0");
	const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
	return `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Local calendar date key, `YYYY-MM-DD`. */
export function dateKey(date: Date): string {
	const pad = (n: number) => n.toString().padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}
