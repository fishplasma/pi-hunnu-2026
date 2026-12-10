/**
 * /daily — aggregate one day (or one week) of sessions and git commits into a journal file.
 *
 * Data comes from session JSONL `usage` fields (per assistant message) and
 * `git log`. The journal file carries a hidden JSON snapshot so re-running the same day
 * merges instead of duplicating.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { runGit } from "./git.ts";
import {
	addUsage,
	dateKey,
	emptyUsage,
	formatCost,
	formatDuration,
	formatNumber,
	loadSessionIndex,
	sessionLabel,
	type SessionRecord,
	type UsageTotals,
} from "./sessions.ts";

export type JournalPeriod = "day" | "week";

interface JournalSession {
	key: string;
	name: string;
	cwd: string;
	messages: number;
	startedAt: number;
	endedAt: number;
	usage: UsageTotals;
}

interface JournalCommit {
	hash: string;
	short: string;
	date: string;
	subject: string;
}

interface JournalData {
	sessions: JournalSession[];
	commits: JournalCommit[];
}

interface JournalRange {
	period: JournalPeriod;
	start: Date;
	end: Date;
	label: string;
	title: string;
	fileName: string;
}

const DATA_MARKER = /<!-- session-insights:data ([\s\S]*?)-->/;
const BEGIN_MARKER = "<!-- session-insights:begin -->";
const END_MARKER = "<!-- session-insights:end -->";

const DAILY_COMPLETIONS = [
	{ value: "--week", label: "--week", description: "生成周报（默认日报）" },
	{ value: "--day", label: "--day", description: "生成日报（默认）" },
	{ value: "--yes", label: "--yes", description: "跳过确认（非交互模式必须）" },
];

/** Complete `/daily` flags. Dates are free-form, so they get no candidates. */
export function dailyCompletions(prefix: string): { value: string; label: string; description?: string }[] | null {
	const lastToken = prefix.trimStart().split(/\s+/).pop() ?? "";
	if (!lastToken.startsWith("-")) return null;
	const matches = DAILY_COMPLETIONS.filter((item) => item.value.startsWith(lastToken));
	return matches.length > 0 ? matches : null;
}

function emit(ctx: ExtensionCommandContext, text: string, type: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI) ctx.ui.notify(text, type);
	else console.log(`[daily] ${text}`);
}

function pad(value: number): string {
	return value.toString().padStart(2, "0");
}

function startOfDay(date: Date): Date {
	return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function addDays(date: Date, days: number): Date {
	const next = new Date(date);
	next.setDate(next.getDate() + days);
	return next;
}

function isoWeekNumber(date: Date): { year: number; week: number } {
	const target = new Date(date.getFullYear(), date.getMonth(), date.getDate());
	const dayNumber = (target.getDay() + 6) % 7;
	target.setDate(target.getDate() - dayNumber + 3);
	const firstThursday = new Date(target.getFullYear(), 0, 4);
	const firstDayNumber = (firstThursday.getDay() + 6) % 7;
	firstThursday.setDate(firstThursday.getDate() - firstDayNumber + 3);
	const week = 1 + Math.round((target.getTime() - firstThursday.getTime()) / (7 * 24 * 60 * 60 * 1000));
	return { year: target.getFullYear(), week };
}

function buildRange(period: JournalPeriod, anchor: Date): JournalRange {
	if (period === "day") {
		const start = startOfDay(anchor);
		const end = addDays(start, 1);
		const label = dateKey(start);
		return {
			period,
			start,
			end,
			label,
			title: `工作日报 ${label}`,
			fileName: `${label}.md`,
		};
	}
	const shifted = startOfDay(anchor);
	const offset = (shifted.getDay() + 6) % 7;
	const start = addDays(shifted, -offset);
	const end = addDays(start, 7);
	const { year, week } = isoWeekNumber(start);
	const label = `${year}-W${pad(week)}`;
	return {
		period,
		start,
		end,
		label,
		title: `工作周报 ${label}`,
		fileName: `${label}.md`,
	};
}

function inRange(timestamp: number, range: JournalRange): boolean {
	return timestamp >= range.start.getTime() && timestamp < range.end.getTime();
}

function collectSessions(records: SessionRecord[], range: JournalRange): JournalSession[] {
	const sessions: JournalSession[] = [];
	for (const record of records) {
		let messages = 0;
		let startedAt = 0;
		let endedAt = 0;
		const usage = emptyUsage();
		for (const message of record.messages) {
			if (!inRange(message.timestamp, range)) continue;
			messages += 1;
			if (!startedAt || message.timestamp < startedAt) startedAt = message.timestamp;
			if (message.timestamp > endedAt) endedAt = message.timestamp;
			if (message.role === "assistant") addUsage(usage, message.usage);
		}
		if (messages === 0) continue;
		sessions.push({
			key: basename(record.path).replace(/\.jsonl$/, ""),
			name: sessionLabel(record),
			cwd: record.cwd,
			messages,
			startedAt,
			endedAt,
			usage,
		});
	}
	sessions.sort((a, b) => a.startedAt - b.startedAt);
	return sessions;
}

async function collectCommits(
	pi: ExtensionAPI,
	cwd: string,
	range: JournalRange,
): Promise<{ commits: JournalCommit[]; gitAvailable: boolean }> {
	// `--until` is inclusive; step back 1ms so the next day's midnight commit is excluded.
	const until = new Date(range.end.getTime() - 1).toISOString();
	const result = await runGit(pi, cwd, [
		"log",
		`--since=${range.start.toISOString()}`,
		`--until=${until}`,
		"--pretty=format:%h%x1f%aI%x1f%s",
	]);
	if (!result.ok) return { commits: [], gitAvailable: false };
	const commits: JournalCommit[] = [];
	for (const line of result.stdout.split("\n")) {
		if (!line.trim()) continue;
		const [short, date, subject] = line.split("\x1f");
		if (!short) continue;
		commits.push({ hash: short, short, date: date ?? "", subject: subject ?? "" });
	}
	return { commits, gitAvailable: true };
}

function totalsOf(data: JournalData): UsageTotals {
	const usage = emptyUsage();
	for (const session of data.sessions) addUsage(usage, session.usage);
	return usage;
}

function table(lines: string[], headers: string[], rows: string[][]): void {
	lines.push(`| ${headers.join(" | ")} |`);
	lines.push(`| ${headers.map(() => "---").join(" | ")} |`);
	for (const row of rows) lines.push(`| ${row.join(" | ")} |`);
}

function sessionsTable(sessions: JournalSession[]): string[] {
	const lines: string[] = [];
	if (sessions.length === 0) {
		lines.push("（无）");
		return lines;
	}
	table(
		lines,
		["会话", "时间", "消息数", "时长", "输入", "输出", "缓存读", "缓存写", "费用"],
		sessions.map((session) => [
			session.name.replace(/\|/g, "\\|"),
			`${pad(new Date(session.startedAt).getHours())}:${pad(new Date(session.startedAt).getMinutes())}`,
			String(session.messages),
			formatDuration(session.endedAt - session.startedAt),
			formatNumber(session.usage.input),
			formatNumber(session.usage.output),
			formatNumber(session.usage.cacheRead),
			formatNumber(session.usage.cacheWrite),
			formatCost(session.usage.cost),
		]),
	);
	return lines;
}

function commitsTable(commits: JournalCommit[]): string[] {
	const lines: string[] = [];
	if (commits.length === 0) {
		lines.push("（无）");
		return lines;
	}
	table(
		lines,
		["提交", "时间", "说明"],
		commits.map((commit) => [
			`\`${commit.short}\``,
			commit.date ? commit.date.replace("T", " ").slice(0, 16) : "-",
			commit.subject.replace(/\|/g, "\\|"),
		]),
	);
	return lines;
}

function totalsLine(data: JournalData): string {
	const totals = totalsOf(data);
	const messages = data.sessions.reduce((sum, session) => sum + session.messages, 0);
	const tokens = totals.input + totals.output;
	const usage =
		`输入 ${formatNumber(totals.input)} / 输出 ${formatNumber(totals.output)} / ` +
		`缓存读 ${formatNumber(totals.cacheRead)} / 缓存写 ${formatNumber(totals.cacheWrite)} tokens，` +
		`合计 ${formatNumber(tokens)} tokens，费用 ${formatCost(totals.cost)}`;
	return `会话 ${data.sessions.length} 个，消息 ${messages} 条，${usage}；提交 ${data.commits.length} 个。`;
}

function renderDefault(range: JournalRange, data: JournalData, gitAvailable: boolean): string {
	const lines: string[] = [];
	lines.push(`# ${range.title}`);
	lines.push("");
	lines.push(`> 区间: ${range.start.toLocaleString()} ~ ${range.end.toLocaleString()}`);
	lines.push(`> 生成: ${new Date().toLocaleString()}（session-insights /daily）`);
	lines.push("");
	lines.push("## 概览");
	lines.push("");
	lines.push(totalsLine(data));
	lines.push("");
	lines.push("## 会话");
	lines.push("");
	for (const line of sessionsTable(data.sessions)) lines.push(line);
	lines.push("");
	lines.push("## 提交");
	lines.push("");
	for (const line of commitsTable(data.commits)) lines.push(line);
	if (!gitAvailable) {
		lines.push("");
		lines.push("> 当前目录不是 git 仓库，提交区块已降级为仅会话摘要。");
	}
	return lines.join("\n");
}

function renderTemplate(template: string, range: JournalRange, data: JournalData, gitAvailable: boolean): string {
	return template
		.replaceAll("{{title}}", range.title)
		.replaceAll("{{label}}", range.label)
		.replaceAll("{{range}}", `${range.start.toLocaleString()} ~ ${range.end.toLocaleString()}`)
		.replaceAll("{{generated_at}}", new Date().toLocaleString())
		.replaceAll("{{totals}}", totalsLine(data))
		.replaceAll("{{sessions}}", sessionsTable(data.sessions).join("\n"))
		.replaceAll("{{commits}}", commitsTable(data.commits).join("\n"))
		.replaceAll("{{git_note}}", gitAvailable ? "" : "> 当前目录不是 git 仓库，提交区块已降级为仅会话摘要。");
}

function serializeData(data: JournalData): string {
	const json = JSON.stringify(data).replace(/-->/g, "--\\u003e");
	return `<!-- session-insights:data ${json} -->`;
}

function parseExistingData(content: string): JournalData | undefined {
	const match = DATA_MARKER.exec(content);
	if (!match) return undefined;
	try {
		const parsed = JSON.parse(match[1]) as JournalData;
		if (!parsed || !Array.isArray(parsed.sessions) || !Array.isArray(parsed.commits)) return undefined;
		return parsed;
	} catch {
		return undefined;
	}
}

function mergeData(previous: JournalData | undefined, next: JournalData): JournalData {
	if (!previous) return next;
	const sessions = new Map<string, JournalSession>();
	for (const session of previous.sessions) sessions.set(session.key, session);
	for (const session of next.sessions) sessions.set(session.key, session);
	const commits = new Map<string, JournalCommit>();
	for (const commit of previous.commits) commits.set(commit.hash, commit);
	for (const commit of next.commits) commits.set(commit.hash, commit);
	return {
		sessions: Array.from(sessions.values()).sort((a, b) => a.startedAt - b.startedAt),
		commits: Array.from(commits.values()).sort((a, b) => a.date.localeCompare(b.date)),
	};
}

function loadTemplate(cwd: string, period: JournalPeriod): string | undefined {
	const path = join(cwd, ".pi", "templates", period === "day" ? "daily.md" : "weekly.md");
	if (!existsSync(path)) return undefined;
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}

export async function dailyCommand(pi: ExtensionAPI, ctx: ExtensionCommandContext, args: string): Promise<void> {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	let period: JournalPeriod = "day";
	let dateArgument: string | undefined;
	let assumeYes = false;
	for (const token of tokens) {
		if (token === "--week" || token === "week" || token === "-w") {
			period = "week";
			continue;
		}
		if (token === "--day" || token === "day" || token === "-d") {
			period = "day";
			continue;
		}
		if (token === "--yes" || token === "-y") {
			assumeYes = true;
			continue;
		}
		if (token.startsWith("-")) continue;
		dateArgument = token;
	}

	const anchor = dateArgument ? parseIsoDate(dateArgument) : new Date();
	if (!anchor) {
		emit(ctx, `无效日期: ${dateArgument}，请使用 YYYY-MM-DD。`, "error");
		return;
	}
	const range = buildRange(period, anchor);

	let sessionFile: string | undefined;
	try {
		sessionFile = ctx.sessionManager.getSessionFile();
	} catch {
		sessionFile = undefined;
	}

	const index = loadSessionIndex(sessionFile);
	const collected: JournalData = {
		sessions: collectSessions(index.records, range),
		commits: [],
	};
	const { commits, gitAvailable } = await collectCommits(pi, ctx.cwd, range);
	collected.commits = commits;

	const journalDir = join(ctx.cwd, "docs", "journal");
	const journalPath = join(journalDir, range.fileName);
	const previousContent = existsSync(journalPath) ? safeRead(journalPath) : undefined;
	const merged = mergeData(previousContent ? parseExistingData(previousContent) : undefined, collected);

	const template = loadTemplate(ctx.cwd, period);
	const body = template
		? renderTemplate(template, range, merged, gitAvailable)
		: renderDefault(range, merged, gitAvailable);
	const note = `> 本区块由 /daily 维护，重复运行会合并同一天的会话与提交。`;
	const content = `${body}\n\n${BEGIN_MARKER}\n${note}\n${END_MARKER}\n\n${serializeData(merged)}\n`;

	const sessionPreview = merged.sessions
		.slice(0, 5)
		.map(
			(session) =>
				`  - ${session.name} · ${session.messages} 条 · ${formatDuration(session.endedAt - session.startedAt)}`,
		);
	const preview = [
		range.title,
		`区间: ${range.start.toLocaleString()} ~ ${range.end.toLocaleString()}`,
		totalsLine(merged),
		`目标文件: docs/journal/${range.fileName}`,
		"",
		"会话:",
		...sessionPreview,
		...(merged.sessions.length > 5 ? [`  …共 ${merged.sessions.length} 个`] : []),
		"提交:",
		...merged.commits.slice(0, 5).map((commit) => `  - ${commit.short} ${commit.subject}`),
		...(merged.commits.length > 5 ? [`  …共 ${merged.commits.length} 个`] : []),
	].join("\n");

	if (ctx.hasUI && !assumeYes) {
		const confirmed = await ctx.ui.confirm(range.title, preview);
		if (!confirmed) {
			emit(ctx, "已取消生成。", "warning");
			return;
		}
	} else if (!ctx.hasUI && !assumeYes) {
		emit(ctx, `非交互模式需要 --yes 才会写入文件。预览:\n${preview}`, "warning");
		return;
	}

	try {
		mkdirSync(journalDir, { recursive: true });
		writeFileSync(journalPath, content, "utf8");
	} catch (error) {
		emit(ctx, `写入失败: ${error instanceof Error ? error.message : String(error)}`, "error");
		return;
	}
	emit(ctx, `已生成${period === "day" ? "日报" : "周报"}: docs/journal/${range.fileName}\n${totalsLine(merged)}`);
}

function parseIsoDate(value: string): Date | undefined {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!match) return undefined;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const date = new Date(year, month - 1, day);
	if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return undefined;
	return date;
}

function safeRead(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
}
