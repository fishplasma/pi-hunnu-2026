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
	agentDir,
	encodeSessionDirName,
	formatDateTime,
	latestSessionForCwd,
	loadSessionIndex,
	sessionLabel,
	type SessionRecord,
} from "./sessions.ts";

const USAGE = [
	"/worktree — git 工作目录管理",
	"",
	"  new <name>       新建 worktree 与同名分支（目录建在仓库旁：<仓库名>-<name>）",
	"  list             列出所有 worktree、分支与最近会话",
	"  remove <name>    删除 worktree（默认保留分支）",
	"  help             显示本说明",
	"",
	"选项",
	"  --reuse            new 时分支已存在则复用它（默认报错）",
	"  --shared-sessions  new 时与主工作目录共用会话目录",
	"  --open             new 后尝试在新终端打开",
	"  --force            remove 时强制删除（丢弃未提交修改 / 未合并分支）",
	"  --delete-branch    remove 时一并删除分支",
	"",
	"示例",
	"  /worktree new feat-login",
	"  /worktree remove feat-login --delete-branch",
].join("\n");

const SUBCOMMAND_COMPLETIONS = [
	{ value: "new", label: "new", description: "新建 worktree 与同名分支" },
	{ value: "list", label: "list", description: "列出 worktree、分支与最近会话" },
	{ value: "remove", label: "remove", description: "删除 worktree（默认保留分支）" },
	{ value: "help", label: "help", description: "显示用法" },
];

const FLAG_COMPLETIONS: Record<string, { value: string; label: string; description: string }[]> = {
	new: [
		{ value: "--reuse", label: "--reuse", description: "分支已存在时复用它" },
		{ value: "--shared-sessions", label: "--shared-sessions", description: "与主工作目录共用会话目录" },
		{ value: "--open", label: "--open", description: "创建后在新终端打开" },
	],
	remove: [
		{ value: "--force", label: "--force", description: "强制删除（丢弃未提交修改 / 未合并分支）" },
		{ value: "--delete-branch", label: "--delete-branch", description: "一并删除分支" },
	],
};

/** Argument completions for `/worktree`: subcommands, then flags of the chosen subcommand. */
export function worktreeCompletions(prefix: string): { value: string; label: string; description?: string }[] | null {
	const text = prefix.trimStart();
	const spaceIndex = text.indexOf(" ");
	if (spaceIndex === -1) {
		const matches = SUBCOMMAND_COMPLETIONS.filter((item) => item.value.startsWith(text));
		return matches.length > 0 ? matches : null;
	}
	const sub = text.slice(0, spaceIndex);
	const rest = text.slice(spaceIndex + 1);
	const flags = FLAG_COMPLETIONS[sub];
	if (!flags) return null;
	const lastToken = rest.split(/\s+/).pop() ?? "";
	const matches = flags.filter((item) => item.value.startsWith(lastToken));
	return matches.length > 0 ? matches : null;
}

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

function quotePath(value: string): string {
	return `"${value}"`;
}

/**
 * Repo root when pi was started from source (`pi-test.sh` runs
 * `packages/coding-agent/src/cli.ts`). Undefined for installed/bundled builds.
 */
export function currentSourceRepoRoot(): string | undefined {
	const script = process.argv[1];
	if (!script) return undefined;
	const normalized = script.replace(/\\/g, "/");
	const marker = "/packages/coding-agent/src/";
	const index = normalized.indexOf(marker);
	return index > 0 ? script.slice(0, index) : undefined;
}

/** Command (without `cd`) that starts the same build the user is running now. */
function startCommand(sharedSessionDir?: string): string {
	const suffix = sharedSessionDir ? ` --session-dir ${quotePath(sharedSessionDir)}` : "";
	const sourceRoot = currentSourceRepoRoot();
	if (!sourceRoot) return `pi${suffix}`;
	const launcher = process.platform === "win32" ? join(sourceRoot, "pi-test.bat") : join(sourceRoot, "pi-test.sh");
	const prefix = process.platform === "win32" && process.env.PSModulePath ? "& " : "";
	return `${prefix}${quotePath(launcher)}${suffix}`;
}

/** Lines shown to the user after `worktree new`, so the next launch uses the same build. */
export function launchHint(target: string, sharedSessionDir?: string): string[] {
	const lines = [`  cd ${quotePath(target)}`, `  ${startCommand(sharedSessionDir)}`];
	if (currentSourceRepoRoot()) {
		lines.push("  当前是 Dev（源码）构建：用同一启动器启动，避免误开安装版 pi。");
	}
	return lines;
}

/** Best-effort terminal launch. Never throws: a missing terminal must not fail the command. */
function tryOpenTerminal(path: string, sharedSessionDir?: string): boolean {
	try {
		const cd = `cd /d ${quotePath(path)}`;
		const run = startCommand(sharedSessionDir);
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
	reuse: boolean,
	sharedSessions: boolean,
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
	const branchExists = branchCheck.ok;
	const entries = await listWorktrees(pi, root);
	const owner = entries.find((entry) => entry.branch === name);
	if (owner) {
		emit(ctx, `分支 ${name} 已被 worktree ${owner.path} 使用，未创建任何内容。`, "error");
		return;
	}

	let reuseBranch = branchExists && reuse;
	if (branchExists && !reuse) {
		if (ctx.hasUI) {
			reuseBranch = await ctx.ui.confirm(
				`分支 ${name} 已存在`,
				`该分支当前没有挂载 worktree（通常是上次 /worktree remove 时保留了分支）。\n是否在现有分支上创建 worktree？\n\n选「否」不会改动任何内容；也可以先 git branch -D ${name} 再重建。`,
			);
		}
		if (!reuseBranch) {
			emit(
				ctx,
				`分支 ${name} 已存在，未创建任何内容（不覆盖）。\n` +
					`在现有分支上创建 worktree: /worktree new ${name} --reuse\n` +
					`删除该分支: git branch -D ${name}`,
				"error",
			);
			return;
		}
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

	const created = branchExists
		? await runGit(pi, root, ["worktree", "add", target, name])
		: await runGit(pi, root, ["worktree", "add", "-b", name, target]);
	if (!created.ok) {
		emit(ctx, `git worktree add 失败:\n${lastLine(created.stderr) || lastLine(created.stdout)}`, "error");
		return;
	}

	const mainPath = entries.find((entry) => entry.isMain)?.path ?? root;
	// Opt-in: both worktrees read/write the main worktree's session directory.
	const sharedDir = sharedSessions ? join(agentDir(), "sessions", encodeSessionDirName(mainPath)) : undefined;
	const opened = open && tryOpenTerminal(target, sharedDir);
	const lines = [
		`worktree 创建成功${branchExists ? "（复用已有分支）" : ""}`,
		`  分支: ${name}`,
		`  路径: ${target}`,
		"",
		sharedDir
			? "在新目录启动 pi（--shared-sessions：与主工作树共享同一个会话目录）:"
			: "在新目录启动 pi（会话按工作目录分组，因此是独立会话组；需要共享会话用 --shared-sessions）:",
		...launchHint(target, sharedDir),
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
	deleteBranch: boolean,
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
		const available =
			entries
				.map((entry) => `${entry.detached ? "(detached)" : (entry.branch ?? "?")} (${entry.path})`)
				.join("\n  ") || "（无）";
		const branchExists = (await runGit(pi, root, ["rev-parse", "--verify", `refs/heads/${name}`])).ok;
		if (branchExists && deleteBranch) {
			// No worktree to remove, but the branch is still there: honor --delete-branch.
			const deleted = await runGit(pi, root, ["branch", force ? "-D" : "-d", name]);
			emit(
				ctx,
				deleted.ok
					? `没有名为 ${name} 的 worktree，已删除分支 ${name}。`
					: `没有名为 ${name} 的 worktree；删除分支失败（${lastLine(deleted.stderr)}）。\n  强制删除: git branch -D ${name}`,
				deleted.ok ? "info" : "error",
			);
			return;
		}
		const head = `没有名为 ${name} 的 worktree。`;
		const tail = branchExists
			? `分支 ${name} 仍然存在。\n  重新挂载: /worktree new ${name} --reuse\n  删除分支: /worktree remove ${name} --delete-branch（或 git branch -D ${name}）`
			: `也没有同名分支。`;
		emit(ctx, `${head}\n${tail}\n现有 worktree:\n  ${available}`, "error");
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

	const branch = target.branch;
	let branchNote: string;
	if (deleteBranch && branch) {
		const deleted = await runGit(pi, root, ["branch", force ? "-D" : "-d", branch]);
		branchNote = deleted.ok
			? `分支 ${branch} 已删除。`
			: `分支 ${branch} 未删除（${lastLine(deleted.stderr)}）。\n  强制删除: git branch -D ${branch}`;
	} else if (branch) {
		branchNote = `分支 ${branch} 保留。\n  一并删除: /worktree remove ${name} --delete-branch`;
	} else {
		branchNote = "该 worktree 处于 detached HEAD，没有分支可处理。";
	}
	emit(ctx, `已删除 worktree: ${target.path}\n${branchNote}`);
}

export async function worktreeCommand(pi: ExtensionAPI, ctx: ExtensionCommandContext, args: string): Promise<void> {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	const sub = tokens[0];
	if (!sub) {
		// First-use path: show the command reference instead of silently listing.
		emit(ctx, USAGE);
		return;
	}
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
			await createWorktree(
				pi,
				ctx,
				name,
				flags.has("--open") || flags.has("-o"),
				flags.has("--reuse") || flags.has("-r"),
				flags.has("--shared-sessions"),
			);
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
			await removeWorktree(
				pi,
				ctx,
				name,
				flags.has("--force") || flags.has("-f"),
				flags.has("--delete-branch") || flags.has("-db"),
			);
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
