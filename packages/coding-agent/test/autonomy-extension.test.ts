import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	type JsonObject,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { parseGoalArgs } from "../../../.pi/extensions/autonomy/goal.ts";
import autonomy from "../../../.pi/extensions/autonomy/index.ts";
import {
	parsePlanFile,
	planFileName,
	readLatestPlanFile,
	reservePlanFilePath,
	sanitizeTopic,
} from "../../../.pi/extensions/autonomy/plan-file.ts";
import { extractTodoItems, isSafeCommand, markCompletedSteps } from "../../../.pi/extensions/autonomy/plan-utils.ts";
import type { ExtensionUIContext } from "../src/core/extensions/index.ts";
import {
	createHarness,
	createTestUiContext,
	getAssistantTexts,
	getToolResult,
	getUserTexts,
	type Harness,
} from "./suite/harness.ts";

const harnesses: Harness[] = [];

afterEach(() => {
	while (harnesses.length > 0) {
		harnesses.pop()?.cleanup();
	}
});

/** What the extension asked and showed through the UI. */
interface UiLog {
	selects: Array<{ title: string; options: string[] }>;
	inputs: string[];
	confirmations: string[];
	notices: string[];
	widgets: Array<string[] | undefined>;
}

function emptyLog(): UiLog {
	return { selects: [], inputs: [], confirmations: [], notices: [], widgets: [] };
}

/** `selects` are answered in order, the last one repeating. */
function createUi(
	log: UiLog,
	answers: { selects?: string[]; input?: string; confirm?: boolean } = {},
): ExtensionUIContext {
	return createTestUiContext({
		select: async (title, options) => {
			log.selects.push({ title, options });
			return answers.selects?.shift() ?? answers.selects?.at(-1);
		},
		input: async (title) => {
			log.inputs.push(title);
			return answers.input;
		},
		confirm: async (title) => {
			log.confirmations.push(title);
			return answers.confirm ?? false;
		},
		notify: (message) => {
			log.notices.push(message);
		},
		// The widget takes lines or a component factory; this extension only passes lines.
		setWidget: (_key, content) => {
			log.widgets.push(content as string[] | undefined);
		},
	});
}

async function setup(options: { ui?: ExtensionUIContext; mode?: "tui" | "print" } = {}): Promise<Harness> {
	const harness = await createHarness({ extensionFactories: [autonomy] });
	harnesses.push(harness);
	// Print mode has no UI in production, and hasUI follows the bound UI context, so print tests bind none.
	await harness.session.bindExtensions(
		options.mode === "print" ? { mode: "print" } : { uiContext: options.ui ?? createTestUiContext(), mode: "tui" },
	);
	return harness;
}

function toolCall(name: string, args: JsonObject) {
	return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

/** Records the system prompt of the request, then replies. */
function recordingReply(
	prompts: string[],
	reply: string,
	options: { stopReason?: AssistantMessage["stopReason"] } = {},
) {
	return (context: TranscriptContext) => {
		prompts.push(getCurrentSystemPrompt(context.messages));
		return fauxAssistantMessage(reply, options);
	};
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve: () => void = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

/** Resolves once `runs` agent runs have started. */
function waitForRuns(harness: Harness, runs: number): Promise<void> {
	return new Promise((resolve) => {
		const unsubscribe = harness.session.subscribe(() => {
			if (harness.eventsOfType("agent_start").length < runs) return;
			unsubscribe();
			resolve();
		});
	});
}

/** Resolves on the next `agent_settled`. A goal started from its command runs outside `prompt()`. */
function nextSettle(harness: Harness): Promise<void> {
	return new Promise((resolve) => {
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type !== "agent_settled") return;
			unsubscribe();
			resolve();
		});
	});
}

/** Resolves on the nth `agent_settled` from now; plan approval starts its run only after the current one settles. */
function nextSettles(harness: Harness, count: number): Promise<void> {
	return new Promise((resolve) => {
		let seen = 0;
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type !== "agent_settled") return;
			seen++;
			if (seen < count) return;
			unsubscribe();
			resolve();
		});
	});
}

function bashResults(harness: Harness): ToolResultMessage[] {
	return harness.session.messages.filter((message): message is ToolResultMessage => message.role === "toolResult");
}

function onlyPlanFile(harness: Harness): string {
	const directory = join(harness.tempDir, ".pi", "plans");
	const [fileName, ...rest] = readdirSync(directory);
	expect(rest).toEqual([]);
	return readFileSync(join(directory, fileName), "utf8");
}

describe("autonomy extension: ask_question", () => {
	it("asks each question with choices or free text and returns the answers", async () => {
		const log = emptyLog();
		const harness = await setup({ ui: createUi(log, { selects: ["tests"], input: "feature-x" }) });
		harness.setResponses([
			toolCall("ask_question", {
				questions: [{ question: "Scope?", options: ["src", "tests"] }, { question: "Name?" }],
			}),
			fauxAssistantMessage("ok"),
		]);

		await harness.session.prompt("plan the change");

		const result = getToolResult(harness, "ask_question");
		expect(result.isError).toBe(false);
		expect(result.content).toEqual([{ type: "text", text: "Q: Scope?\nA: tests\n\nQ: Name?\nA: feature-x" }]);
		expect(log.selects).toEqual([{ title: "Scope?", options: ["src", "tests", "其他（手动输入）"] }]);
	});

	it("tells the model to proceed on its own when no user can answer", async () => {
		const harness = await setup({ mode: "print" });
		harness.setResponses([
			toolCall("ask_question", { questions: [{ question: "Scope?" }] }),
			fauxAssistantMessage("ok"),
		]);

		await harness.session.prompt("plan the change");

		expect(getToolResult(harness, "ask_question").content[0]).toMatchObject({
			type: "text",
			text: expect.stringContaining("No user can answer"),
		});
	});
});

describe("autonomy extension: plan mode", () => {
	it("plans read-only, restores the tools after approval, and tracks the execution", async () => {
		const log = emptyLog();
		const harness = await setup({ ui: createUi(log, { selects: ["批准并执行"] }) });
		const before = harness.session.getActiveToolNames();
		const prompts: string[] = [];

		await harness.session.prompt("/plan");
		expect(harness.session.getActiveToolNames()).toEqual(
			before.filter((name) => !["edit", "write", "powershell"].includes(name)),
		);
		expect(harness.session.getActiveToolNames()).toContain("ask_question");

		harness.setResponses([
			recordingReply(prompts, "Plan:\n1. Step one\n2. Step two"),
			recordingReply(prompts, "[DONE:1] Step one done"),
		]);
		// Approval ends the planning run, and the execution run starts after it settles.
		const settles = nextSettles(harness, 2);
		await harness.session.prompt("now plan it");
		await settles;

		expect(prompts[0]).toContain("Plan mode is active");
		expect(log.selects[0]).toMatchObject({ title: expect.stringContaining("审批计划：2 步") });
		expect(log.selects[0]?.options).toEqual(["批准并执行", "退回修改", "暂不处理"]);
		expect(getUserTexts(harness)).toEqual(["now plan it", "计划已批准，请按步骤执行。"]);
		// Restoring the tools appends the ones plan mode took away, so compare as sets.
		expect([...harness.session.getActiveToolNames()].sort()).toEqual([...before].sort());
		expect(prompts[1]).toContain("Steps still open:\n1. Step one\n2. Step two");
		expect(onlyPlanFile(harness)).toContain("- Status: executing");
		expect(log.widgets.at(-1)?.join("\n")).toContain("plan：1/2 执行中");

		// An interrupted execution continues from the step that is still open.
		harness.setResponses([recordingReply(prompts, "All steps complete")]);
		await harness.session.prompt("继续");
		expect(prompts.at(-1)).toContain("Steps still open:\n2. Step two");
		expect(onlyPlanFile(harness)).toContain("- Status: complete");
		expect(onlyPlanFile(harness)).toContain("- Progress: 2/2");
		expect(log.widgets.at(-1)).toBeUndefined();

		// Nothing of plan mode stays in the prompt once it is over.
		harness.setResponses([recordingReply(prompts, "ok")]);
		await harness.session.prompt("thanks");
		expect(prompts.at(-1)).not.toContain("Plan mode is active");
		expect(prompts.at(-1)).not.toContain("approved plan");
	});

	it("keeps the progress when the execution is aborted", async () => {
		const log = emptyLog();
		const harness = await setup({ ui: createUi(log, { selects: ["批准并执行"] }) });
		await harness.session.prompt("/plan");
		const gate = deferred();
		harness.setResponses([
			fauxAssistantMessage("Plan:\n1. Step one\n2. Step two"),
			() => gate.promise.then(() => fauxAssistantMessage("too late")),
		]);
		const prompt = harness.session.prompt("now plan it");
		await waitForRuns(harness, 2);
		const aborted = harness.session.abort();
		gate.resolve();
		await aborted;
		await prompt;

		// The plan stays in executing with nothing marked, and /status reads the same state.
		expect(log.widgets.at(-1)?.join("\n")).toContain("plan：0/2 执行中");
		await harness.session.prompt("/status");
		expect(log.notices.at(-1)).toContain("执行中，0/2 步");

		harness.setResponses([fauxAssistantMessage("All steps complete")]);
		await harness.session.prompt("继续");
		expect(onlyPlanFile(harness)).toContain("- Status: complete");
	});

	it("blocks commands outside the read-only allowlist and records them", async () => {
		const log = emptyLog();
		const harness = await setup({ ui: createUi(log, { selects: ["暂不处理"] }) });
		await harness.session.prompt("/plan");
		harness.setResponses([
			toolCall("bash", { command: "git push origin main" }),
			toolCall("bash", { command: "echo hi" }),
			fauxAssistantMessage("Plan:\n1. Write the migration\n2. Test the migration"),
		]);

		await harness.session.prompt("plan a migration");

		const [blocked, allowed] = bashResults(harness);
		expect(blocked?.isError).toBe(true);
		expect(JSON.stringify(blocked?.content)).toContain("Plan mode is read-only");
		expect(allowed?.isError).toBe(false);
		expect(log.notices).toContainEqual(expect.stringContaining("plan 模式已拦截命令：git push origin main"));

		const file = onlyPlanFile(harness);
		expect(file).toContain("## Blocked commands");
		expect(file).toContain("`git push origin main`");
		expect(file).not.toContain("`echo hi`");
		await harness.session.prompt("/status");
		expect(log.notices.at(-1)).toContain("plan 模式已拦截 1 条命令");
	});

	it("asks the model once for a missing Plan: section, then only tells the user", async () => {
		const log = emptyLog();
		const harness = await setup({ ui: createUi(log) });
		await harness.session.prompt("/plan");
		harness.setResponses([fauxAssistantMessage("just chatting"), fauxAssistantMessage("still no plan")]);

		await harness.session.prompt("hello");

		// The retry is a follow-up, so it runs within the same prompt; the second miss only notifies.
		expect(getUserTexts(harness)).toHaveLength(2);
		expect(getUserTexts(harness)[1]).toContain('Your reply has no "Plan:" section');
		expect(log.selects).toEqual([]);
		expect(log.notices.at(-1)).toContain("模型仍未输出 Plan: 段");
	});

	it("returns the plan with the feedback when asked to revise", async () => {
		const log = emptyLog();
		const harness = await setup({
			ui: createUi(log, { selects: ["退回修改", "暂不处理"], input: "add tests" }),
		});
		await harness.session.prompt("/plan");
		const toolsWhilePlanning = harness.session.getActiveToolNames();
		harness.setResponses([
			fauxAssistantMessage("Plan:\n1. Write the code"),
			fauxAssistantMessage("Plan:\n1. Write the code\n2. Add tests"),
		]);

		await harness.session.prompt("plan it");

		expect(getUserTexts(harness)).toEqual(["plan it", "add tests"]);
		expect(harness.session.getActiveToolNames()).toEqual(toolsWhilePlanning);
		expect(onlyPlanFile(harness)).toContain("- Status: draft");
		// The plan helpers strip a leading verb, so the steps read "Code" and "Tests".
		expect(onlyPlanFile(harness)).toContain("- [ ] 2. Tests");
	});

	it("marks the plan file abandoned when plan mode is left with a draft", async () => {
		const harness = await setup({ mode: "print" });
		await harness.session.prompt("/plan");
		harness.setResponses([fauxAssistantMessage("Plan:\n1. Write the code")]);

		await harness.session.prompt("plan it");
		// Nobody can approve in print mode, so the draft waits.
		expect(onlyPlanFile(harness)).toContain("- Status: draft");
		expect(getUserTexts(harness)).toEqual(["plan it"]);

		await harness.session.prompt("/plan");
		expect(onlyPlanFile(harness)).toContain("- Status: abandoned");
	});

	it("restores a planning session with its reduced tools", async () => {
		const first = await setup();
		await first.session.prompt("/plan");
		const toolsWhilePlanning = first.session.getActiveToolNames();
		expect(toolsWhilePlanning).not.toContain("edit");

		const resumed = await createHarness({
			extensionFactories: [autonomy],
			sessionManager: first.sessionManager,
		});
		harnesses.push(resumed);
		await resumed.session.bindExtensions({ uiContext: createTestUiContext(), mode: "tui" });

		expect(resumed.session.getActiveToolNames()).toEqual(toolsWhilePlanning);
	});

	it("restores the execution progress of a resumed session", async () => {
		const first = await setup({ ui: createUi(emptyLog(), { selects: ["批准并执行"] }) });
		await first.session.prompt("/plan");
		first.setResponses([
			fauxAssistantMessage("Plan:\n1. Step one\n2. Step two"),
			fauxAssistantMessage("[DONE:1] Step one done"),
		]);
		const settles = nextSettles(first, 2);
		await first.session.prompt("plan it");
		await settles;

		const resumed = await createHarness({
			extensionFactories: [autonomy],
			sessionManager: first.sessionManager,
		});
		harnesses.push(resumed);
		const log = emptyLog();
		await resumed.session.bindExtensions({ uiContext: createUi(log), mode: "tui" });

		expect(resumed.session.getActiveToolNames()).toContain("edit");
		await resumed.session.prompt("/status");
		expect(log.notices.at(-1)).toContain("执行中，1/2 步");
	});
});

describe("autonomy extension: goal", () => {
	it("continues after each run until goal_complete, then stops", async () => {
		const log = emptyLog();
		const harness = await setup({ ui: createUi(log) });
		const prompts: string[] = [];
		harness.setResponses([
			recordingReply(prompts, "still working"),
			(context) => {
				const prompt = getCurrentSystemPrompt(context.messages);
				prompts.push(prompt);
				return prompt.includes("A goal is active")
					? toolCall("goal_complete", { summary: "fixed everything" })
					: fauxAssistantMessage("missing goal section");
			},
			fauxAssistantMessage("finished"),
		]);
		const settled = nextSettle(harness);

		await harness.session.prompt("/goal fix all lint errors");
		await settled;

		expect(getUserTexts(harness)).toHaveLength(2);
		expect(getUserTexts(harness)[0]).toContain("目标：fix all lint errors");
		expect(getUserTexts(harness)[1]).toContain("[goal] 第 1/10 轮结束");
		expect(getAssistantTexts(harness)).toContain("finished");
		expect(prompts[1]).toContain("A goal is active");
		expect(log.notices.at(-1)).toContain("goal 已完成");
		expect(log.widgets.at(-1)).toBeUndefined();

		// A finished goal leaves the prompt again.
		harness.setResponses([recordingReply(prompts, "ok")]);
		await harness.session.prompt("thanks");
		expect(prompts.at(-1)).not.toContain("A goal is active");
	});

	it("sends nothing after agent_end when no goal is active", async () => {
		const harness = await setup();
		harness.setResponses([fauxAssistantMessage("hello")]);

		await harness.session.prompt("hello?");

		expect(getUserTexts(harness)).toEqual(["hello?"]);
	});

	it("stops at the turn limit and reports the progress", async () => {
		const log = emptyLog();
		const harness = await setup({ ui: createUi(log) });
		harness.setResponses([fauxAssistantMessage("wip one"), fauxAssistantMessage("wip two")]);
		const settled = nextSettle(harness);

		await harness.session.prompt("/goal --max-turns 2 fix all lint errors");
		await settled;

		expect(getUserTexts(harness)).toHaveLength(2);
		expect(log.notices.at(-1)).toContain("goal 达到轮次上限");
		expect(log.notices.at(-1)).toContain("最近进展：wip two");
	});

	it("stops when the spend reaches the cost budget", async () => {
		const log = emptyLog();
		const harness = await setup({ ui: createUi(log) });
		// The faux provider prices its tokens at zero, so a zero budget is the deterministic way in.
		harness.setResponses([fauxAssistantMessage("wip one")]);
		const settled = nextSettle(harness);

		await harness.session.prompt("/goal --max-cost 0 fix all lint errors");
		await settled;

		expect(getUserTexts(harness)).toHaveLength(1);
		expect(log.notices.at(-1)).toContain("goal 超出费用预算");
	});

	it("stops without a continuation when the run is aborted", async () => {
		const log = emptyLog();
		const harness = await setup({ ui: createUi(log) });
		const gate = deferred();
		harness.setResponses([() => gate.promise.then(() => fauxAssistantMessage("too late"))]);
		const settled = nextSettle(harness);

		await harness.session.prompt("/goal fix all lint errors");
		await waitForRuns(harness, 1);
		const aborted = harness.session.abort();
		gate.resolve();
		await aborted;
		await settled;

		expect(getUserTexts(harness)).toHaveLength(1);
		expect(log.notices.at(-1)).toContain("goal 被中断");
	});

	it("/goal off stops a running goal", async () => {
		const log = emptyLog();
		const harness = await setup({ ui: createUi(log) });
		const gate = deferred();
		harness.setResponses([
			fauxAssistantMessage("wip one"),
			() => gate.promise.then(() => fauxAssistantMessage("too late")),
		]);
		const settled = nextSettle(harness);

		await harness.session.prompt("/goal --max-turns 5 fix all lint errors");
		await waitForRuns(harness, 2);
		await harness.session.prompt("/goal off");
		gate.resolve();
		await settled;

		expect(getUserTexts(harness)).toHaveLength(2);
		expect(log.notices.at(-1)).toContain("goal 已手动停止");
	});

	it("keeps going when the judge rejects the completion and the user agrees", async () => {
		const log = emptyLog();
		const harness = await setup({ ui: createUi(log, { confirm: true }) });
		harness.setResponses([
			toolCall("goal_complete", { summary: "looked at the errors" }),
			fauxAssistantMessage("FAIL\nThe claim only says the errors were inspected."),
			fauxAssistantMessage("fixing them now"),
			toolCall("goal_complete", { summary: "all errors are fixed" }),
			fauxAssistantMessage("PASS\nThe claim covers the whole goal."),
			fauxAssistantMessage("finished"),
		]);
		const settled = nextSettle(harness);

		await harness.session.prompt("/goal --verify fix all lint errors");
		await settled;

		expect(log.confirmations).toEqual(["判卷未通过"]);
		expect(getUserTexts(harness)).toHaveLength(2);
		expect(getAssistantTexts(harness)).toContain("finished");
		expect(log.notices.at(-1)).toContain("goal 已完成");
	});

	it("accepts the completion when the user overrules the judge", async () => {
		const log = emptyLog();
		const harness = await setup({ ui: createUi(log, { confirm: false }) });
		harness.setResponses([
			toolCall("goal_complete", { summary: "looked at the errors" }),
			fauxAssistantMessage("FAIL\nThe claim only says the errors were inspected."),
			fauxAssistantMessage("wrapping up"),
		]);
		const settled = nextSettle(harness);

		await harness.session.prompt("/goal --verify fix all lint errors");
		await settled;

		expect(getUserTexts(harness)).toHaveLength(1);
		expect(log.notices.at(-1)).toContain("goal 已完成");
	});

	it("takes the claim as it is when the judge model cannot be found", async () => {
		const log = emptyLog();
		const harness = await setup({ ui: createUi(log) });
		harness.setResponses([toolCall("goal_complete", { summary: "done" }), fauxAssistantMessage("wrapping up")]);
		const settled = nextSettle(harness);

		await harness.session.prompt("/goal --verify --judge-model nobody/model fix all lint errors");
		await settled;

		expect(getUserTexts(harness)).toHaveLength(1);
		expect(log.notices.at(-1)).toContain("goal 已完成");
	});

	it("refuses to start from a command in print mode, where the run would be cut off", async () => {
		const harness = await setup({ mode: "print" });
		harness.setResponses([fauxAssistantMessage("never sent")]);

		await harness.session.prompt("/goal fix all lint errors");

		expect(harness.session.messages).toEqual([]);
	});
});

describe("autonomy extension: status", () => {
	it("reports the idle state and the goal, and switches the widget without touching the goal", async () => {
		const log = emptyLog();
		const harness = await setup({ ui: createUi(log) });

		await harness.session.prompt("/status");
		expect(log.notices.at(-1)).toBe("无活动计划/目标");

		harness.setResponses([fauxAssistantMessage("wip one"), fauxAssistantMessage("wip two")]);
		const settled = nextSettle(harness);
		await harness.session.prompt("/goal --max-turns 2 fix all lint errors");
		await waitForRuns(harness, 1);
		expect(log.widgets.at(-1)?.join("\n")).toContain("goal：第 1/2 轮");

		const hiddenFrom = log.widgets.length;
		await harness.session.prompt("/status off");
		await harness.session.prompt("/status");
		expect(log.notices.at(-1)).toContain("goal：");
		expect(log.notices.at(-1)).toContain("fix all lint errors");
		await settled;
		expect(getUserTexts(harness)).toHaveLength(2);
		expect(log.notices.at(-1)).toContain("goal 达到轮次上限");
		// The widget stayed hidden while the goal ran to its limit.
		expect(log.widgets.slice(hiddenFrom).every((lines) => lines === undefined)).toBe(true);

		await harness.session.prompt("/status on");
		const shownFrom = log.widgets.length;
		harness.setResponses([fauxAssistantMessage("wip")]);
		const again = nextSettle(harness);
		await harness.session.prompt("/goal --max-turns 1 fix all lint errors");
		await again;
		expect(log.widgets.slice(shownFrom).some((lines) => lines?.some((line) => line.includes("goal：")))).toBe(true);
		expect(log.widgets.at(-1)).toBeUndefined();
	});
});

describe("autonomy extension: goal arguments", () => {
	it("defaults to ten rounds without a budget or judge", () => {
		expect(parseGoalArgs("fix all lint errors")).toEqual({
			options: { maxTurns: 10, maxCost: undefined, verify: false, judgeModel: undefined },
			text: "fix all lint errors",
		});
	});

	it("reads the options before the goal text", () => {
		expect(
			parseGoalArgs("--max-turns 3 --max-cost 0.5 --verify --judge-model deepseek/deepseek-chat fix lint errors"),
		).toEqual({
			options: { maxTurns: 3, maxCost: 0.5, verify: true, judgeModel: "deepseek/deepseek-chat" },
			text: "fix lint errors",
		});
	});

	it("rejects bad options and a missing goal", () => {
		expect(parseGoalArgs("--max-turns 0 x")).toMatchObject({ error: expect.stringContaining("--max-turns") });
		expect(parseGoalArgs("--max-cost abc x")).toMatchObject({ error: expect.stringContaining("--max-cost") });
		expect(parseGoalArgs("--judge-model nodefault x")).toMatchObject({
			error: expect.stringContaining("--judge-model"),
		});
		expect(parseGoalArgs("--nope x")).toMatchObject({ error: expect.stringContaining("未知选项：--nope") });
		expect(parseGoalArgs("--verify")).toMatchObject({ error: expect.stringContaining("缺少目标文本") });
	});
});

describe("autonomy extension: plan files", () => {
	let directory: string | undefined;

	afterEach(() => {
		if (directory) rmSync(directory, { recursive: true, force: true });
	});

	it("round-trips a plan and skips files that are not plans", () => {
		const root = join(tmpdir(), `pi-autonomy-plans-${process.pid}-${Date.now()}`);
		directory = root;
		// reservePlanFilePath treats its argument as the project root and builds <root>/.pi/plans itself.
		const plansDirectory = join(root, ".pi", "plans");
		mkdirSync(plansDirectory, { recursive: true });
		const fileName = planFileName(new Date(2026, 11, 3), sanitizeTopic("add /login: tests"));

		const path = reservePlanFilePath(root, fileName);
		expect(path.endsWith("2026-12-03-add-login-tests.md")).toBe(true);
		writeFileSync(
			path,
			"# Plan: add login\n\n- Status: executing\n- Created: 2026-12-03 09:05\n- Progress: 1/2\n\n## Steps\n\n- [x] 1. Write it\n- [ ] 2. Test it\n",
		);
		writeFileSync(join(plansDirectory, "2026-12-04-notes.md"), "not a plan");

		// A second plan of the same day and topic gets its own file.
		expect(reservePlanFilePath(root, fileName).endsWith("2026-12-03-add-login-tests-2.md")).toBe(true);
		expect(readLatestPlanFile(root)).toMatchObject({
			status: "executing",
			topic: "add login",
			steps: [
				{ step: 1, text: "Write it", completed: true },
				{ step: 2, text: "Test it", completed: false },
			],
		});
		expect(readLatestPlanFile(join(root, "nowhere"))).toBeUndefined();
	});

	it("reads a plan file with Windows line endings", () => {
		expect(
			parsePlanFile("# Plan: a\r\n- Status: draft\r\n- Created: 2026-12-03 09:05\r\n- [ ] 1. Write it\r\n"),
		).toMatchObject({
			status: "draft",
			topic: "a",
			steps: [{ step: 1, text: "Write it" }],
		});
		expect(parsePlanFile("truncated file")).toBeUndefined();
	});

	it("parses steps and the read-only allowlist", () => {
		const draft = "Draft plan:\n1. ignored\nPlan:\n1. **Read** the code\n2. Write tests";
		const steps = extractTodoItems(draft);
		// The official helpers strip a leading verb and capitalize, so the texts come out normalized.
		expect(steps.map((step) => step.text)).toEqual(["Code", "Tests"]);
		expect(markCompletedSteps("[DONE: 2]", steps)).toBe(1);
		expect(steps.map((step) => step.completed)).toEqual([false, true]);

		expect(isSafeCommand("git log --oneline")).toBe(true);
		expect(isSafeCommand("git push origin main")).toBe(false);
		expect(isSafeCommand("rm -rf dist")).toBe(false);
	});
});
