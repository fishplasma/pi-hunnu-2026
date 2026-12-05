/**
 * Plan files in `.pi/plans/YYYY-MM-DD-<topic>.md`: the on-disk record of a plan, its progress and the
 * commands plan mode blocked.
 */

import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TodoItem } from "./plan-utils.ts";

export type PlanFileStatus = "draft" | "executing" | "complete" | "abandoned";

const PLAN_FILE_STATUSES: readonly PlanFileStatus[] = ["draft", "executing", "complete", "abandoned"];

/** Everything a plan file records. */
export interface PlanFile {
	status: PlanFileStatus;
	/** Creation time, `YYYY-MM-DD HH:mm` in local time. */
	created: string;
	topic: string;
	steps: TodoItem[];
	/** Blocked commands, oldest first, each as ``HH:MM `command` ``. */
	blocked: string[];
}

/** What reading a plan file back yields; the blocked commands stay in the file only. */
export interface PlanFileSummary {
	status: PlanFileStatus;
	created: string;
	topic: string;
	steps: TodoItem[];
}

const TOPIC_MAX_LENGTH = 40;

/** A file-name-safe topic: reserved characters and whitespace become `-`, and it never ends in `.` or `-`. */
export function sanitizeTopic(raw: string): string {
	const topic = raw
		.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
		.replace(/\s+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^[.-]+/, "");
	// By code points, so a topic of wide characters is not cut inside a surrogate pair.
	return [...topic].slice(0, TOPIC_MAX_LENGTH).join("").replace(/[.-\s]+$/, "") || "plan";
}

function localDay(now: Date): string {
	return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
		.map((part) => String(part).padStart(2, "0"))
		.join("-");
}

/** `YYYY-MM-DD-<topic>.md` for the local date of `now`. */
export function planFileName(now: Date, topic: string): string {
	return `${localDay(now)}-${topic}.md`;
}

/** `YYYY-MM-DD HH:mm` in local time, as the `Created` line of a plan file. */
export function planTimestamp(now: Date): string {
	const time = [now.getHours(), now.getMinutes()].map((part) => String(part).padStart(2, "0"));
	return `${localDay(now)} ${time.join(":")}`;
}

function plansDirectory(cwd: string): string {
	return join(cwd, CONFIG_DIR_NAME, "plans");
}

/** The first free path for `fileName` in the plans directory; a taken name gets `-2`, `-3`, ... before `.md`. */
export function reservePlanFilePath(cwd: string, fileName: string): string {
	const directory = plansDirectory(cwd);
	const stem = fileName.replace(/\.md$/, "");
	let candidate = join(directory, fileName);
	for (let n = 2; existsSync(candidate); n++) {
		candidate = join(directory, `${stem}-${n}.md`);
	}
	return candidate;
}

export function writePlanFile(path: string, plan: PlanFile): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, formatPlanFile(plan), "utf8");
}

export function formatPlanFile(plan: PlanFile): string {
	const done = plan.steps.filter((step) => step.completed).length;
	const lines = [
		`# Plan: ${plan.topic}`,
		"",
		`- Status: ${plan.status}`,
		`- Created: ${plan.created}`,
		`- Progress: ${done}/${plan.steps.length}`,
		"",
		"## Steps",
		"",
		...plan.steps.map((step) => `- [${step.completed ? "x" : " "}] ${step.step}. ${step.text}`),
	];
	if (plan.blocked.length > 0) {
		lines.push("", "## Blocked commands", "", ...plan.blocked.map((entry) => `- ${entry}`));
	}
	return `${lines.join("\n")}\n`;
}

function isPlanFileStatus(value: string | undefined): value is PlanFileStatus {
	return PLAN_FILE_STATUSES.some((status) => status === value);
}

/** The plan a file records, or undefined when the text is not a plan file (truncated, rewritten, foreign). */
export function parsePlanFile(text: string): PlanFileSummary | undefined {
	const lines = text.replace(/\r\n/g, "\n");
	const topic = lines.match(/^# Plan: (.*)$/m)?.[1];
	const status = lines.match(/^- Status: (\S+)$/m)?.[1];
	const created = lines.match(/^- Created: (.*)$/m)?.[1];
	// Plan files are user-editable text, so their shape is not guaranteed.
	if (topic === undefined || created === undefined || !isPlanFileStatus(status)) return undefined;
	const steps: TodoItem[] = [];
	for (const match of lines.matchAll(/^- \[( |x)\] (\d+)\. (.*)$/gm)) {
		steps.push({ step: Number(match[2]), text: match[3], completed: match[1] === "x" });
	}
	return { status, created, topic, steps };
}

/** The newest plan file of the project, by file name (the date prefix sorts), skipping files that do not parse. */
export function readLatestPlanFile(cwd: string): (PlanFileSummary & { path: string }) | undefined {
	const directory = plansDirectory(cwd);
	if (!existsSync(directory)) return undefined;
	const fileNames = readdirSync(directory)
		.filter((fileName) => fileName.endsWith(".md"))
		.sort()
		.reverse();
	for (const fileName of fileNames) {
		const plan = parsePlanFile(readFileSync(join(directory, fileName), "utf8"));
		if (plan) return { ...plan, path: join(directory, fileName) };
	}
	return undefined;
}
