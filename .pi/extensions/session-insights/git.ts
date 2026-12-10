/**
 * Thin git helpers built on `pi.exec`, the same mechanism the bundled
 * `git-checkpoint.ts` example uses. No shell, no global state.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface GitResult {
	ok: boolean;
	code: number;
	stdout: string;
	stderr: string;
}

export interface WorktreeEntry {
	path: string;
	head?: string;
	branch?: string;
	detached: boolean;
	bare: boolean;
	isMain: boolean;
}

export async function runGit(pi: ExtensionAPI, cwd: string, args: string[]): Promise<GitResult> {
	try {
		const result = await pi.exec("git", args, { cwd, timeout: 20000 });
		return { ok: result.code === 0, code: result.code, stdout: result.stdout, stderr: result.stderr };
	} catch (error) {
		return { ok: false, code: 1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
	}
}

export async function getRepoRoot(pi: ExtensionAPI, cwd: string): Promise<string | undefined> {
	const result = await runGit(pi, cwd, ["rev-parse", "--show-toplevel"]);
	if (!result.ok) return undefined;
	const root = result.stdout.trim();
	return root ? root : undefined;
}

/** `git worktree list --porcelain`, parsed into entries. The first entry is the main worktree. */
export async function listWorktrees(pi: ExtensionAPI, cwd: string): Promise<WorktreeEntry[]> {
	const result = await runGit(pi, cwd, ["worktree", "list", "--porcelain"]);
	if (!result.ok) return [];
	const entries: WorktreeEntry[] = [];
	let current: WorktreeEntry | undefined;
	for (const line of result.stdout.split("\n")) {
		if (!line.trim()) {
			if (current) {
				current.isMain = entries.length === 0;
				entries.push(current);
				current = undefined;
			}
			continue;
		}
		if (line.startsWith("worktree ")) {
			if (current) entries.push(current);
			current = { path: line.slice("worktree ".length), detached: false, bare: false, isMain: false };
			continue;
		}
		if (!current) continue;
		if (line.startsWith("HEAD ")) {
			current.head = line.slice("HEAD ".length);
			continue;
		}
		if (line.startsWith("branch ")) {
			const ref = line.slice("branch ".length);
			current.branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
			continue;
		}
		if (line === "detached") {
			current.detached = true;
			continue;
		}
		if (line === "bare") {
			current.bare = true;
		}
	}
	if (current) entries.push(current);
	if (entries.length > 0) entries[0].isMain = true;
	return entries;
}

export function samePath(a: string, b: string): boolean {
	const normalize = (value: string) => value.replace(/[/\\]+/g, "/").replace(/\/+$/, "").toLowerCase();
	return normalize(a) === normalize(b);
}

export function lastLine(value: string): string {
	const lines = value.trim().split("\n");
	return lines.length > 0 ? (lines[lines.length - 1] ?? "") : "";
}
