/**
 * `/plan`: read-only planning with `ask_question`, an approval step, then tracked execution of the approved steps.
 */

import {
	type ExtensionAPI,
	type ExtensionContext,
	isToolCallEventType,
	type SessionEntry,
	type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { relative } from "node:path";
import { lastAssistantMessage, textWithThinking } from "./messages.ts";
import { NOTICE_TYPE } from "./notice.ts";
import {
	planFileName,
	planTimestamp,
	readLatestPlanFile,
	reservePlanFilePath,
	sanitizeTopic,
	writePlanFile,
	type PlanFileStatus,
} from "./plan-file.ts";
import { allStepsComplete, extractTodoItems, isSafeCommand, markCompletedSteps, type TodoItem } from "./plan-utils.ts";
import { clip, type StatusView } from "./status-view.ts";

/** Session entry that holds the plan state; undefined data records that plan mode was left. */
const PLAN_ENTRY_TYPE = "autonomy-plan";

/** Tools plan mode takes away. PowerShell has no read-only allowlist, so it goes entirely. */
const PLAN_DISABLED_TOOLS: readonly string[] = ["edit", "write", "powershell"];

/** How often the model is asked to restate a missing "Plan:" section before only the user is told. */
const MAX_PLAN_RETRIES = 1;

/** Steps the widget lists; a longer plan shows the rest as a count. */
const WIDGET_STEP_LIMIT = 8;

const APPROVE = "批准并执行";
const REVISE = "退回修改";
const LATER = "暂不处理";

const PLAN_FILE_STATUS_LABELS: Record<PlanFileStatus, string> = {
	draft: "草稿",
	executing: "执行中",
	complete: "已完成",
	abandoned: "已放弃",
};

const PLANNING_SECTION = `Plan mode is active: this turn is read-only planning.
- edit, write and powershell are disabled, and bash runs only read-only commands from an allowlist.
- Explore with read, grep, find, ls and read-only bash. Do not try to change anything.
- When a requirement is ambiguous in a way that changes the plan, use ask_question first, with a few concrete choices.
- End your reply with the plan as a numbered list under a "Plan:" header, one step per line:
Plan:
1. First step
2. Second step
The user then approves, returns or defers the plan. Do not start executing it.`;

export type PlanPhase = "planning" | "executing";

/** The live plan. It is stored in the session as it is, so a resumed session continues where it was. */
export interface PlanState {
	phase: PlanPhase;
	/** Absolute path of the plan file, once a draft exists. */
	file?: string;
	/** `YYYY-MM-DD HH:mm`, fixed when the plan file is created. */
	created?: string;
	topic?: string;
	steps: TodoItem[];
	/** The active tools before plan mode took any away. */
	toolsBeforePlanMode?: string[];
}

export interface PlanReport {
	/** `/status`: the live plan, else the newest plan file of the project, else nothing. */
	lines(ctx: ExtensionContext): string[];
}

function isPlanState(value: unknown): value is PlanState {
	if (typeof value !== "object" || value === null) return false;
	// A session entry is persisted input: it may come from an older version of this extension.
	const { phase, steps } = value as Partial<PlanState>;
	return (
		(phase === "planning" || phase === "executing") &&
		Array.isArray(steps) &&
		steps.every((step) => typeof step?.text === "string")
	);
}

function lastPlanState(entries: SessionEntry[]): unknown {
	const entry = entries.findLast((item) => item.type === "custom" && item.customType === PLAN_ENTRY_TYPE);
	return entry?.type === "custom" ? entry.data : undefined;
}

/** The command plan mode blocks in this call, or undefined when the call may run. */
function blockedCommand(event: ToolCallEvent): string | undefined {
	// PowerShell has no read-only allowlist, so every call is blocked; bash is checked against it.
	if (isToolCallEventType("powershell", event)) return event.input.command;
	if (isToolCallEventType("bash", event) && !isSafeCommand(event.input.command)) return event.input.command;
	return undefined;
}

function executionSection(steps: TodoItem[]): string {
	const open = steps.filter((step) => !step.completed);
	if (open.length === 0) {
		return "You are executing an approved plan with full tool access.\nEvery step is already complete. Confirm that and stop.";
	}
	return [
		"You are executing an approved plan with full tool access.",
		"Steps still open:",
		...open.map((step) => `${step.step}. ${step.text}`),
		'Work through the open steps in order. When a step is finished, put the tag [DONE:n] in your reply, n being the step number. When every step is finished, say "All steps complete" and stop.',
	].join("\n");
}

function doneCount(steps: TodoItem[]): number {
	return steps.filter((step) => step.completed).length;
}

export function registerPlanMode(pi: ExtensionAPI, view: StatusView): PlanReport {
	let state: PlanState | undefined;
	/** Blocked commands of the current plan-mode stretch, oldest first. They are not restored on resume. */
	const blocked: string[] = [];
	/** Consecutive replies without a "Plan:" section. */
	let planRetries = 0;
	/** The prompt of the latest run, used as the plan topic when the session has no name. */
	let lastPrompt: string | undefined;
	/**
	 * The execution order to send once the current run has settled. Continuation runs of the same
	 * prompt never run before_agent_start, so a followUp sent right after the approval would keep
	 * the planning section in the model's prompt; from agent_settled a fresh run gets the new section.
	 */
	let approvedKickoff: string | undefined;

	view.addSection(() => {
		const plan = state;
		if (!plan) return [];
		if (plan.phase === "planning") {
			return [`plan：规划中（只读）${plan.steps.length > 0 ? `，草稿 ${plan.steps.length} 步待审批` : ""}`];
		}
		const shown = plan.steps
			.slice(0, WIDGET_STEP_LIMIT)
			.map((step) => `${step.completed ? "[x]" : "[ ]"} ${step.step}. ${clip(step.text, 60)}`);
		const rest = plan.steps.length - WIDGET_STEP_LIMIT;
		return [`plan：${doneCount(plan.steps)}/${plan.steps.length} 执行中`, ...shown, ...(rest > 0 ? [`…还有 ${rest} 步`] : [])];
	});

	function persist(): void {
		pi.appendEntry(PLAN_ENTRY_TYPE, state);
	}

	/** Rewrite the plan file in its current status. Without a plan file there is nothing to write. */
	function syncPlanFile(ctx: ExtensionContext, status: PlanFileStatus): void {
		if (state?.file === undefined || state.topic === undefined || state.created === undefined) return;
		try {
			writePlanFile(state.file, {
				status,
				created: state.created,
				topic: state.topic,
				steps: state.steps,
				blocked,
			});
		} catch (error) {
			ctx.ui.notify(`计划文件写入失败：${state.file}（${error instanceof Error ? error.message : String(error)}）`, "warning");
		}
	}

	function commit(ctx: ExtensionContext, status: PlanFileStatus): void {
		persist();
		syncPlanFile(ctx, status);
		view.refresh(ctx);
	}

	function restrictTools(plan: PlanState): void {
		plan.toolsBeforePlanMode ??= pi.getActiveTools();
		pi.setActiveTools(plan.toolsBeforePlanMode.filter((name) => !PLAN_DISABLED_TOOLS.includes(name)));
	}

	function restoreTools(plan: PlanState): void {
		// Without the recorded set, bring back the tools plan mode takes away if they are registered:
		// setActiveTools ignores names that are not.
		pi.setActiveTools(plan.toolsBeforePlanMode ?? [...pi.getActiveTools(), ...PLAN_DISABLED_TOOLS]);
	}

	function enable(ctx: ExtensionContext): void {
		state = { phase: "planning", steps: [] };
		restrictTools(state);
		commit(ctx, "draft");
		ctx.ui.notify("plan 模式已开启：只能读取和分析，edit/write/powershell 已禁用，bash 只允许只读命令。", "info");
	}

	function disable(ctx: ExtensionContext): void {
		const plan = state;
		if (!plan) return;
		restoreTools(plan);
		syncPlanFile(ctx, "abandoned");
		state = undefined;
		commit(ctx, "abandoned");
		ctx.ui.notify("plan 模式已关闭，工具已恢复。", "info");
	}

	function ensurePlanFile(ctx: ExtensionContext, plan: PlanState): void {
		if (plan.file !== undefined) return;
		const now = new Date();
		plan.topic = sanitizeTopic(pi.getSessionName() ?? lastPrompt ?? "plan");
		plan.created = planTimestamp(now);
		plan.file = reservePlanFilePath(ctx.cwd, planFileName(now, plan.topic));
	}

	function requestPlan(ctx: ExtensionContext): void {
		if (planRetries >= MAX_PLAN_RETRIES) {
			ctx.ui.notify("模型仍未输出 Plan: 段。请换个说法，或直接说明你要的计划。", "warning");
			return;
		}
		planRetries++;
		ctx.ui.notify("模型没有输出 Plan: 段，已要求它重试。", "warning");
		pi.sendUserMessage(
			'Your reply has no "Plan:" section. State the plan now, in exactly this form:\n\nPlan:\n1. First step\n2. Second step',
			{ deliverAs: "followUp" },
		);
	}

	async function reviewDraft(ctx: ExtensionContext, plan: PlanState): Promise<void> {
		if (!ctx.hasUI) return;
		const file = plan.file === undefined ? "" : `，已保存到 ${relative(ctx.cwd, plan.file)}`;
		const choice = await ctx.ui.select(`审批计划：${plan.steps.length} 步${file}`, [APPROVE, REVISE, LATER]);
		if (choice === APPROVE) {
			plan.phase = "executing";
			restoreTools(plan);
			pi.appendEntry(NOTICE_TYPE, {
				title: `计划已批准（${plan.steps.length} 步）`,
				lines: plan.steps.map((step) => `${step.step}. ${step.text}`),
			});
			commit(ctx, "executing");
			approvedKickoff = "计划已批准，请按步骤执行。";
		} else if (choice === REVISE) {
			const feedback = await ctx.ui.input("退回修改：输入修改意见（Esc 取消）", "留空则让模型自行完善");
			if (feedback !== undefined) {
				pi.sendUserMessage(feedback.trim() || "请完善计划，然后重新输出 Plan: 段。", { deliverAs: "followUp" });
			}
		} else {
			ctx.ui.notify("计划保持为草稿。可以继续讨论，模型下次回复后会再次弹出审批。", "info");
		}
	}

	async function settleExecution(ctx: ExtensionContext, plan: PlanState, last: AssistantMessage): Promise<void> {
		const text = textWithThinking(last);
		const marked = markCompletedSteps(text, plan.steps);
		// A model that wraps up without [DONE:n] tags still finishes the plan when it says all steps are complete.
		if (plan.steps.length > 0 && allStepsComplete(text)) {
			for (const step of plan.steps) step.completed = true;
		}
		if (!plan.steps.every((step) => step.completed)) {
			if (marked > 0) commit(ctx, "executing");
			return;
		}
		syncPlanFile(ctx, "complete");
		state = undefined;
		persist();
		pi.appendEntry(NOTICE_TYPE, {
			title: `计划执行完成（${plan.steps.length} 步）`,
			lines: plan.file === undefined ? [] : [relative(ctx.cwd, plan.file)],
		});
		view.refresh(ctx);
		ctx.ui.notify("计划已全部执行完成。", "info");
	}

	pi.registerCommand("plan", {
		description: "切换 plan 模式：只读分析并出计划，审批后再执行",
		handler: async (_args, ctx) => {
			if (state) disable(ctx);
			else enable(ctx);
		},
	});

	pi.registerFlag("plan", {
		description: "Start in plan mode (read-only planning)",
		type: "boolean",
		default: false,
	});

	pi.on("session_start", async (_event, ctx) => {
		const restored = lastPlanState(ctx.sessionManager.getEntries());
		if (isPlanState(restored)) state = restored;
		const plan = state;
		if (!plan) {
			if (pi.getFlag("plan") === true) enable(ctx);
			return;
		}
		// A session saved in plan mode resumes with the reduced tool set, so the restriction is applied
		// again; an executing one resumes from the planning loadout, so its full set comes back.
		if (plan.phase === "planning") restrictTools(plan);
		else restoreTools(plan);
		view.refresh(ctx);
	});

	pi.on("session_shutdown", async () => {
		state = undefined;
		blocked.length = 0;
		planRetries = 0;
		lastPrompt = undefined;
		approvedKickoff = undefined;
	});

	pi.on("agent_settled", async (event, ctx) => {
		// An aborted run means the user interrupted; the approved plan waits and 继续 resumes it.
		if (approvedKickoff === undefined || event.aborted) {
			approvedKickoff = undefined;
			return;
		}
		const kickoff = approvedKickoff;
		approvedKickoff = undefined;
		pi.sendUserMessage(kickoff);
		view.refresh(ctx);
	});

	pi.on("before_agent_start", (event) => {
		if (event.messageType === "user") lastPrompt = event.prompt;
		const plan = state;
		if (!plan) return;
		event.systemPromptOptions.sections["autonomy-plan"] =
			plan.phase === "planning" ? PLANNING_SECTION : executionSection(plan.steps);
	});

	pi.on("tool_call", async (event, ctx) => {
		if (state?.phase !== "planning") return;
		const command = blockedCommand(event);
		if (command === undefined) return;
		blocked.push(`${planTimestamp(new Date()).slice(11)} \`${clip(command, 120)}\``);
		syncPlanFile(ctx, "draft");
		view.refresh(ctx);
		ctx.ui.notify(`plan 模式已拦截命令：${clip(command, 80)}`, "warning");
		return {
			block: true,
			reason: `Plan mode is read-only and this command is not on its allowlist. Put the change into the plan instead. Command: ${command}`,
		};
	});

	pi.on("turn_end", async (event, ctx) => {
		const plan = state;
		if (plan?.phase !== "executing" || event.message.role !== "assistant") return;
		if (markCompletedSteps(textWithThinking(event.message), plan.steps) > 0) commit(ctx, "executing");
	});

	pi.on("agent_end", async (event, ctx) => {
		const plan = state;
		if (!plan) return;
		const last = lastAssistantMessage(event.messages);
		// Escape leaves everything as it is, so the user continues from the same point with the next message.
		if (!last || last.stopReason === "aborted") return;
		if (plan.phase === "executing") {
			await settleExecution(ctx, plan, last);
			return;
		}
		const extracted = extractTodoItems(textWithThinking(last));
		if (extracted.length > 0) {
			planRetries = 0;
			plan.steps = extracted;
			ensurePlanFile(ctx, plan);
			commit(ctx, "draft");
		} else if (plan.steps.length === 0) {
			requestPlan(ctx);
			return;
		}
		await reviewDraft(ctx, plan);
	});

	function lines(ctx: ExtensionContext): string[] {
		const plan = state;
		if (plan) {
			const file = plan.file === undefined ? "" : `，文件 ${relative(ctx.cwd, plan.file)}`;
			return [
				`plan：${plan.phase === "planning" ? "规划中" : "执行中"}，${doneCount(plan.steps)}/${plan.steps.length} 步${file}`,
				...plan.steps.map((step) => `  ${step.completed ? "[x]" : "[ ]"} ${step.step}. ${step.text}`),
				...(blocked.length > 0 ? [`  plan 模式已拦截 ${blocked.length} 条命令，最近一条：${blocked[blocked.length - 1]}`] : []),
			];
		}
		// Without a live plan the newest plan file is the project's current one.
		const latest = readLatestPlanFile(ctx.cwd);
		if (!latest) return [];
		return [
			`plan：${PLAN_FILE_STATUS_LABELS[latest.status]}，${doneCount(latest.steps)}/${latest.steps.length} 步，创建于 ${latest.created}，文件 ${relative(ctx.cwd, latest.path)}`,
		];
	}

	return { lines };
}
