/**
 * `/goal`: keeps the agent on one goal, continuing after every run, until it reports the goal complete or a limit is reached.
 */

import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { judgeGoal } from "./goal-judge.ts";
import { lastAssistantMessage, spent, visibleText } from "./messages.ts";
import { NOTICE_TYPE } from "./notice.ts";
import { clip, type StatusView } from "./status-view.ts";

const DEFAULT_MAX_TURNS = 10;

/** Characters of the latest reply that are reported as the progress when a goal stops unfinished. */
const PROGRESS_LENGTH = 300;

const GOAL_USAGE = "用法：/goal [--max-turns N] [--max-cost 美元] [--verify [--judge-model provider/model]] <目标文本>";

const GOAL_OPTION_PATTERN = /^(?:--(max-turns|max-cost|judge-model)\s+(\S+)\s*|--verify\s*)/;

type GoalOptionName = "max-turns" | "max-cost" | "judge-model";

/** Why a goal ended. Every goal ends with exactly one. */
type GoalStop = "complete" | "maxTurns" | "maxCost" | "interrupted" | "error" | "off";

const GOAL_STOP_LABELS: Record<GoalStop, string> = {
	complete: "已完成",
	maxTurns: "达到轮次上限",
	maxCost: "超出费用预算",
	interrupted: "被中断",
	error: "模型出错",
	off: "已手动停止",
};

export interface GoalOptions {
	maxTurns: number;
	maxCost: number | undefined;
	/** Judge the agent's completion claim with a second model call. */
	verify: boolean;
	/** `provider/model-id` of the judge model; the session model when undefined. */
	judgeModel: string | undefined;
}

export interface GoalState extends GoalOptions {
	text: string;
	/** Runs finished so far; the first run is round 1. */
	rounds: number;
	cost: number;
	tokens: number;
	/** Set by goal_complete. */
	completed: boolean;
	/** Text of the latest reply, reported as the progress when the goal stops unfinished. */
	lastText: string;
}

export type GoalArgs = { error: string } | { options: GoalOptions; text: string };

/** Applies one option. Returns the error text when its value is invalid. */
function applyOption(options: GoalOptions, name: GoalOptionName, value: string): string | undefined {
	switch (name) {
		case "max-turns": {
			if (!/^[1-9]\d*$/.test(value)) return `--max-turns 需要正整数，收到：${value}`;
			options.maxTurns = Number(value);
			return undefined;
		}
		case "max-cost": {
			const cost = Number(value);
			if (!Number.isFinite(cost) || cost < 0) return `--max-cost 需要非负数，收到：${value}`;
			options.maxCost = cost;
			return undefined;
		}
		case "judge-model": {
			const separator = value.indexOf("/");
			if (separator <= 0 || separator === value.length - 1) {
				return `--judge-model 需要写成 provider/model，收到：${value}`;
			}
			options.judgeModel = value;
			return undefined;
		}
	}
}

/** Options come first; the goal text is everything after them. */
export function parseGoalArgs(args: string): GoalArgs {
	const options: GoalOptions = {
		maxTurns: DEFAULT_MAX_TURNS,
		maxCost: undefined,
		verify: false,
		judgeModel: undefined,
	};
	let rest = args.trim();
	for (;;) {
		const match = GOAL_OPTION_PATTERN.exec(rest);
		if (!match) break;
		const name = match[1];
		if (name === undefined) {
			options.verify = true;
		} else {
			const invalid = applyOption(options, name as GoalOptionName, match[2] ?? "");
			if (invalid !== undefined) return { error: invalid };
		}
		rest = rest.slice(match[0].length);
	}
	if (rest.startsWith("--")) return { error: `未知选项：${rest.split(/\s+/)[0]}\n${GOAL_USAGE}` };
	if (!rest) return { error: `缺少目标文本。\n${GOAL_USAGE}` };
	return { options, text: rest };
}

interface GoalCompleteDetails {
	verdict: "none" | "pass" | "fail" | "skipped";
	reason: string;
	/** The user accepted a rejected completion. */
	accepted: boolean;
}

function describe(goal: GoalState): string {
	const budget = goal.maxCost === undefined ? "" : `，预算 $${goal.maxCost}`;
	return `「${goal.text}」已进行 ${goal.rounds} 轮（上限 ${goal.maxTurns}），花费 $${goal.cost.toFixed(4)}${budget}`;
}

function goalLines(goal: GoalState | undefined): string[] {
	if (!goal) return [];
	const budget = goal.maxCost === undefined ? "" : ` / 预算 $${goal.maxCost}`;
	return [`goal：第 ${goal.rounds + 1}/${goal.maxTurns} 轮，$${goal.cost.toFixed(4)}${budget}`, `  ${clip(goal.text, 60)}`];
}

export interface GoalReport {
	/** `/status`: the active goal, else nothing. */
	lines(): string[];
}

export function registerGoal(pi: ExtensionAPI, view: StatusView): GoalReport {
	let goal: GoalState | undefined;
	/** Whether the --goal flag already started its goal, so later prompts of the session stay plain. */
	let flagGoalUsed = false;

	view.addSection(() => goalLines(goal));

	function start(ctx: ExtensionContext, options: GoalOptions, text: string): void {
		goal = { ...options, text, rounds: 0, cost: 0, tokens: 0, completed: false, lastText: "" };
		view.refresh(ctx);
		const limits = `上限 ${options.maxTurns} 轮${options.maxCost === undefined ? "" : `、预算 $${options.maxCost}`}${options.verify ? "、开启判卷" : ""}`;
		ctx.ui.notify(`goal 已启动（${limits}）：${text}`, "info");
		pi.sendUserMessage(
			`目标：${text}\n\n请持续推进这个目标直到全部完成，不要停下来询问是否继续；完成后调用 goal_complete 汇报。`,
			ctx.isIdle() ? undefined : { deliverAs: "followUp" },
		);
	}

	function finish(ctx: ExtensionContext, reason: GoalStop): void {
		const ended = goal;
		if (!ended) return;
		goal = undefined;
		const progress =
			reason !== "complete" && ended.lastText ? `最近进展：${clip(ended.lastText.replace(/\s+/g, " "), PROGRESS_LENGTH)}` : "";
		pi.appendEntry(NOTICE_TYPE, {
			title: `goal ${GOAL_STOP_LABELS[reason]}`,
			lines: [describe(ended), ...(progress ? [progress] : [])],
		});
		view.refresh(ctx);
		ctx.ui.notify(
			`goal ${GOAL_STOP_LABELS[reason]}：${describe(ended)}${progress ? `\n${progress}` : ""}`,
			reason === "complete" ? "info" : "warning",
		);
	}

	pi.registerCommand("goal", {
		description: "设定目标并自动续跑：/goal [选项] <目标文本>；/goal off 停止",
		handler: async (args, ctx) => {
			const input = args.trim();
			if (input === "off") {
				if (!goal) {
					ctx.ui.notify("没有正在运行的 goal。", "info");
					return;
				}
				finish(ctx, "off");
				if (!ctx.isIdle()) ctx.abort();
				return;
			}
			if (input === "") {
				ctx.ui.notify(goal ? `goal 运行中：${describe(goal)}` : GOAL_USAGE, "info");
				return;
			}
			// Print mode exits and aborts unfinished work as soon as a command returns, so a goal started
			// here would be cut off; the --goal flag starts it inside the awaited prompt instead.
			if (!ctx.hasUI) throw new Error(`-p 模式下请用启动参数：pi -p --goal "<目标文本>"`);
			const parsed = parseGoalArgs(input);
			if ("error" in parsed) {
				ctx.ui.notify(parsed.error, "warning");
				return;
			}
			start(ctx, parsed.options, parsed.text);
		},
	});

	pi.registerFlag("goal", {
		description: "Run the first prompt as a goal: keep going until goal_complete or the turn limit",
		type: "boolean",
		default: false,
	});

	pi.registerTool({
		name: "goal_complete",
		label: "Goal Complete",
		description:
			"Report that the active goal is fully achieved. Call it once, as the last action, with a short summary of what was done.",
		promptSnippet: "Report the active goal as complete",
		promptGuidelines: ["While a goal is active, call goal_complete once the whole goal is achieved, then stop working."],
		exposure: "model-only",
		parameters: Type.Object({
			summary: Type.String({ description: "What was accomplished, in a sentence or two" }),
		}),

		async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<AgentToolResult<GoalCompleteDetails>> {
			const active = goal;
			const details: GoalCompleteDetails = { verdict: "none", reason: "", accepted: false };
			if (!active) {
				details.reason = "当前没有运行中的 goal。";
				return { content: [{ type: "text", text: "No goal is active, so there is nothing to complete." }], details, isError: true };
			}

			const judge = active.verify
				? await judgeGoal(ctx, active.text, params.summary, active.judgeModel, signal)
				: undefined;
			if (judge) {
				details.verdict = judge.outcome;
				details.reason = judge.reason;
			}
			if (!judge || judge.outcome !== "fail") {
				active.completed = true;
				// A judge that could not run is reported, and the claim counts as it stands.
				const note =
					judge?.outcome === "skipped" ? ` The reviewer could not run (${judge.reason}), so the claim was taken as it is.` : "";
				return {
					content: [
						{
							type: "text",
							text: `Goal recorded as complete after ${active.rounds + 1} round(s).${note} Give a brief final summary and stop.`,
						},
					],
					details,
					usage: judge?.usage,
				};
			}

			const rejected = `The reviewer rejected this completion: ${judge.reason}`;
			// A goal with a judge can only start from the /goal command, which needs a dialog-capable mode.
			const proceed = await ctx.ui.confirm(
				"判卷未通过",
				`模型报告已完成，但判卷认为目标未完成：${judge.reason}\n选“Yes”继续推进，选“No”接受完成。`,
			);
			details.accepted = !proceed;
			active.completed = !proceed;
			return {
				content: [
					{
						type: "text",
						text: proceed
							? `${rejected}. The user chose to keep going: continue working on the goal and call goal_complete again when it is done.`
							: `${rejected}. The user accepted the completion anyway. Give a brief final summary and stop.`,
					},
				],
				details,
				usage: judge.usage,
			};
		},

		renderResult(result, _options, theme) {
			const { verdict, reason, accepted } = result.details;
			if (verdict === "fail") {
				const decision = accepted ? theme.fg("muted", "（用户接受完成）") : theme.fg("muted", "（继续推进）");
				return new Text(`${theme.fg("warning", "判卷未通过：")}${theme.fg("text", reason)}${decision}`, 0, 0);
			}
			if (verdict === "none") return new Text(theme.fg("warning", reason), 0, 0);
			const judgeNote = verdict === "skipped" ? theme.fg("muted", `（判卷未运行：${reason}）`) : "";
			return new Text(`${theme.fg("success", "goal 已完成")}${judgeNote}`, 0, 0);
		},
	});

	pi.on("session_shutdown", async () => {
		goal = undefined;
		flagGoalUsed = false;
	});

	pi.on("before_agent_start", (event) => {
		if (pi.getFlag("goal") === true && event.messageType === "user" && !flagGoalUsed) {
			flagGoalUsed = true;
			goal = {
				maxTurns: DEFAULT_MAX_TURNS,
				maxCost: undefined,
				verify: false,
				judgeModel: undefined,
				text: event.prompt,
				rounds: 0,
				cost: 0,
				tokens: 0,
				completed: false,
				lastText: "",
			};
		}
		if (goal) event.systemPromptOptions.sections["autonomy-goal"] = `A goal is active for this session. Work on it until it is fully achieved, without asking whether to continue, then call the goal_complete tool with a short summary.\nGoal: ${goal.text}`;
	});

	pi.on("agent_end", async (event, ctx) => {
		const active = goal;
		if (!active) return;
		const used = spent(event.messages);
		active.cost += used.cost;
		active.tokens += used.tokens;
		const last = lastAssistantMessage(event.messages);
		// An aborted or failed run is dealt with at agent_settled: Pi may still retry a failed one.
		if (!last || last.stopReason === "aborted" || last.stopReason === "error") return;
		active.rounds++;
		active.lastText = visibleText(last);
		if (active.completed) finish(ctx, "complete");
		else if (active.rounds >= active.maxTurns) finish(ctx, "maxTurns");
		else if (active.maxCost !== undefined && active.cost >= active.maxCost) finish(ctx, "maxCost");
		else {
			pi.sendUserMessage(
				`[goal] 第 ${active.rounds}/${active.maxTurns} 轮结束，目标尚未完成。请继续推进，直到全部完成后调用 goal_complete。\n目标：${active.text}`,
				{ deliverAs: "followUp" },
			);
		}
		view.refresh(ctx);
	});

	pi.on("agent_settled", async (event, ctx) => {
		// A goal still active here got no continuation: its run was aborted or ended in an error.
		if (goal) finish(ctx, event.aborted ? "interrupted" : "error");
	});

	return {
		lines() {
			return goal ? [`goal：${describe(goal)}`, `  ${goal.text}`] : [];
		},
	};
}
