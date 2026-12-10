/**
 * /worktree — create, list, and remove git worktrees from inside pi.
 *
 * pi cannot change its own process cwd (a session's cwd is fixed at creation), so
 * "switching" a session in place is impossible. Instead `new` prints the path and a
 * copyable launch command, and optionally opens a terminal there.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getRepoRoot, lastLine, listWorktrees, runGit, samePath, type WorktreeEntry } from "./git.ts";
import {
	formatDateTime,
	latestSessionForCwd,
	loadSessionIndex,
	sessionLabel,
	type SessionRecord,
} from "./sessions.ts";

const USAGE = [
	"用法:",
	"  /worktree new <name> [--open]   创建 worktree 与同名分支",
	"  /worktree list                  列出 worktree、分支与最近会话",
	"  /worktree remove <name> [--force]  删除 worktree（保留分支）",
].join("\n");

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,80}$/;

function emit(ctx: ExtensionCommandContext, text: string, type: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI) ctx.ui.notify(text, type);
	else console.log(`[worktree] ${text}`);
}

function currentSessionFile(ctx: ExtensionCommandContext): string | undefined {
	try {
		return ctx.sessionManager.getSessionFile();
	} catch {
		return undefined;
	}
}

function describeEntry(entry: WorktreeEntry, record: SessionRecord | undefined): string {
	const branch = entry.detached ? "(detached)" : (entry.branch ?? "(unknown)");
	const marker = entry.isMain ? "*" : " ";
	const session = record
		? `最近会话: ${sessionLabel(record)} · ${formatDateTime(record.endedAt)} · ${record.messageCount} 条消息`
		: "最近会话: （无）";
	return `${marker} ${branch}\n    ${entry.path}\n    ${session}`;
}

async function confirmDirty(ctx: ExtensionCommandContext, title: string, message: string): Promise<boolean> {
	if (!ctx.hasUI) return false;
	return await ctx.ui.confirm(title, message);
}

function launchCommand(path: string): { cd: string; run: string } {
	if (process.platform === "win32") {
		return { cd: `cd /d "${path}"`, run: "pi" };
	}
	return { cd: `cd "${path}"`, run: "pi" };
}

/** Best-effort terminal launch. Never throws: a missing terminal must not fail the command. */
function tryOpenTerminal(path: string): boolean {
	try {
		const { cd, run } = launchCommand(path);
		if (process.platform === "win32") {
			const child = spawn("cmd.exe", ["/d", "/s", "/c", `start "" cmd /k ${cd} && ${run}`], {
				detached: true,
				stdio: "ignore",
			});
			child.on("error", () => {});
			child.unref();
			return true;
		}
		if (process.platform === "darwin") {
			const script = `tell application "Terminal" to do script ${JSON.stringify(`${cd} && ${run}`)}`;
			const child = spawn("osascript", ["-e", script], { detached: true, stdio: "ignore" });
			child.on("error", () => {});
			child.unref();
			return true;
		}
		const child = spawn("x-terminal-emulator", ["-e", `bash -lc ${JSON.stringify(`${cd} && ${run}`)}`], {
			detached: true,
			stdio: "ignore",
		});
		child.on("error", () => {});
		child.unref();
		return true;
	} catch {
		return false;
	}
}

async function createWorktree(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	name: string,
	open: boolean,
): Promise<void> {
	if (!NAME_PATTERN.test(name) || name.includes("..") || name.endsWith("/")) {
		emit(ctx, `无效的 worktree 名称: ${name}\n名称只能包含字母、数字、. _ - /，且不能以 - 或 / 开头。`, "error");
		return;
	}

	const root = await getRepoRoot(pi, ctx.cwd);
	if (!root) {
		emit(ctx, "当前目录不是 git 仓库，/worktree 不可用。", "error");
		return;
	}

	const branchCheck = await runGit(pi, root, ["rev-parse", "--verify", `refs/heads/${name}`]);
	if (branchCheck.ok) {
		emit(ctx, `分支 ${name} 已存在，未创建任何内容（不覆盖）。`, "error");
		return;
	}

	const entries = await listWorktrees(pi, root);
	if (entries.some((entry) => entry.branch === name)) {
		emit(ctx, `已存在使用分支 ${name} 的 worktree，未创建任何内容（不覆盖）。`, "error");
		return;
	}

	const slug = name.replace(/[/\\]+/g, "-");
	const target = join(dirname(root), `${basename(root)}-${slug}`);
	if (existsSync(target)) {
		emit(ctx, `目标目录已存在: ${target}\n未创建任何内容（不覆盖）。`, "error");
		return;
	}
	if (entries.some((entry) => samePath(entry.path, target))) {
		emit(ctx, `目标路径已被另一个 worktree 使用: ${target}`, "error");
		return;
	}

	const status = await runGit(pi, root, ["status", "--porcelain"]);
	if (status.ok && status.stdout.trim()) {
		const proceed = await confirmDirty(
			ctx,
			"当前工作区有未提交的修改",
			`继续在新 worktree 中创建分支 ${name}？\n新 worktree 从当前 HEAD 创建，不会携带未提交修改。`,
		);
		if (!proceed) {
			emit(ctx, "已取消创建。", "warning");
			return;
		}
	}

	const created = await runGit(pi, root, ["worktree", "add", "-b", name, target]);
	if (!created.ok) {
		emit(ctx, `git worktree add 失败:\n${lastLine(created.stderr) || lastLine(created.stdout)}`, "error");
		return;
	}

	const { cd, run } = launchCommand(target);
	const opened = open && tryOpenTerminal(target);
	const lines = [
		`worktree 创建成功`,
		`  分支: ${name}`,
		`  路径: ${target}`,
		"",
		"在新目录启动 pi（会话按工作目录分组，因此是独立会话组）:",
		`  ${cd}`,
		`  ${run}`,
	];
	if (open) lines.push("", opened ? "已尝试在新终端中打开。" : "未能自动打开终端，请复制上面的命令。");
	emit(ctx, lines.join("\n"));
}

async function listAll(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
	const root = await getRepoRoot(pi, ctx.cwd);
	if (!root) {
		emit(ctx, "当前目录不是 git 仓库，/worktree 不可用。", "error");
		return;
	}
	const entries = await listWorktrees(pi, root);
	if (entries.length === 0) {
		emit(ctx, "没有找到任何 worktree。", "warning");
		return;
	}
	const index = loadSessionIndex(currentSessionFile(ctx));
	const lines = [`worktree（* 为主工作树，当前: ${root}）`];
	for (const entry of entries) {
		lines.push(describeEntry(entry, latestSessionForCwd(index.records, entry.path)));
	}
	emit(ctx, lines.join("\n"));
}

async function removeWorktree(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	name: string,
	force: boolean,
): Promise<void> {
	const root = await getRepoRoot(pi, ctx.cwd);
	if (!root) {
		emit(ctx, "当前目录不是 git 仓库，/worktree 不可用。", "error");
		return;
	}
	const entries = await listWorktrees(pi, root);
	const target = entries.find(
		(entry) => entry.branch === name || basename(entry.path) === name || samePath(entry.path, name),
	);
	if (!target) {
		emit(
			ctx,
			`没有名为 ${name} 的 worktree。可用: ${entries
				.map((entry) => (entry.detached ? basename(entry.path) : (entry.branch ?? basename(entry.path))))
				.join(", ")}`,
			"error",
		);
		return;
	}
	const mainWorktree = entries.find((entry) => entry.isMain) ?? entries[0];
	if (mainWorktree && samePath(target.path, mainWorktree.path)) {
		emit(ctx, "拒绝删除主工作树。", "error");
		return;
	}
	if (samePath(target.path, root) || samePath(target.path, ctx.cwd)) {
		emit(ctx, "拒绝删除当前所在的 worktree。请切换到其他目录后重试。", "error");
		return;
	}

	const status = await runGit(pi, target.path, ["status", "--porcelain"]);
	const dirty = status.ok && status.stdout.trim().length > 0;
	if (dirty && !force) {
		const proceed = await confirmDirty(
			ctx,
			"目标 worktree 有未提交的修改",
			`${target.path}\n强制删除会丢弃这些修改。继续？`,
		);
		if (!proceed) {
			emit(ctx, "已取消删除（未使用 --force）。", "warning");
			return;
		}
	}

	const args = ["worktree", "remove"];
	if (force || (dirty && ctx.hasUI)) args.push("--force");
	args.push(target.path);
	const removed = await runGit(pi, root, args);
	if (!removed.ok) {
		emit(ctx, `git worktree remove 失败:\n${lastLine(removed.stderr) || lastLine(removed.stdout)}`, "error");
		return;
	}
	emit(ctx, `已删除 worktree: ${target.path}\n分支 ${target.branch ?? name} 保留，可用 git branch -D 删除。`);
}

export async function worktreeCommand(pi: ExtensionAPI, ctx: ExtensionCommandContext, args: string): Promise<void> {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	const sub = tokens[0] ?? "list";
	const rest = tokens.slice(1);
	const flags = new Set(rest.filter((token) => token.startsWith("--")));
	const positional = rest.filter((token) => !token.startsWith("--"));

	switch (sub) {
		case "new":
		case "add": {
			const name = positional[0];
			if (!name) {
				emit(ctx, USAGE, "error");
				return;
			}
			await createWorktree(pi, ctx, name, flags.has("--open") || flags.has("-o"));
			return;
		}
		case "list":
		case "ls": {
			await listAll(pi, ctx);
			return;
		}
		case "remove":
		case "rm": {
			const name = positional[0];
			if (!name) {
				emit(ctx, USAGE, "error");
				return;
			}
			await removeWorktree(pi, ctx, name, flags.has("--force") || flags.has("-f"));
			return;
		}
		case "help":
		case "--help":
		case "-h": {
			emit(ctx, USAGE);
			return;
		}
		default:
			emit(ctx, `未知子命令: ${sub}\n\n${USAGE}`, "error");
	}
}
