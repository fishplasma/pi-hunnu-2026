/**
 * Judge for `/goal --verify`: a second model call checks the agent's claim that the goal is complete.
 */

import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import { visibleText } from "./messages.ts";

export interface JudgeVerdict {
	outcome: "pass" | "fail" | "skipped";
	/** The judge's reason, or why the judge could not run. */
	reason: string;
	/** undefined when the judge model was not called. */
	usage: Usage | undefined;
}

const JUDGE_SYSTEM_PROMPT = `You verify whether a coding agent achieved a user's goal.
You get the goal and the agent's own completion claim. Judge only whether the claim says the work is finished and covers the whole goal. Do not assume work that the claim does not mention.
Answer with PASS or FAIL on the first line, followed by one short reason.`;

/** The `provider/model-id` named for the judge, else the session model. A malformed or unknown name gives undefined. */
function judgeModel(ctx: ExtensionToolContext, name: string | undefined) {
	if (name === undefined) return ctx.model;
	const separator = name.indexOf("/");
	if (separator <= 0 || separator === name.length - 1) return undefined;
	return ctx.modelRegistry.find(name.slice(0, separator), name.slice(separator + 1));
}

/** The verdict in the judge's reply, or undefined when the reply does not start with PASS or FAIL. */
function parseVerdict(text: string): Omit<JudgeVerdict, "usage"> | undefined {
	const match = text.match(/^(PASS|FAIL)\b/i);
	if (!match) return undefined;
	return {
		outcome: match[1].toUpperCase() === "PASS" ? "pass" : "fail",
		reason: text.slice(match[0].length).trim(),
	};
}

export async function judgeGoal(
	ctx: ExtensionToolContext,
	goalText: string,
	claim: string,
	judgeModelName: string | undefined,
	signal: AbortSignal | undefined,
): Promise<JudgeVerdict> {
	const model = judgeModel(ctx, judgeModelName);
	if (!model) {
		return {
			outcome: "skipped",
			reason: judgeModelName === undefined ? "当前没有可用模型" : `找不到判卷模型 ${judgeModelName}`,
			usage: undefined,
		};
	}
	try {
		const response = await ctx.modelRegistry.complete(
			model,
			{
				systemPrompt: JUDGE_SYSTEM_PROMPT,
				messages: [
					{ role: "user", content: `Goal: ${goalText}\n\nAgent's completion claim: ${claim}`, timestamp: Date.now() },
				],
			},
			{ signal, maxTokens: 400, reasoning: "off" },
		);
		const failed = response.stopReason === "error" || response.stopReason === "aborted";
		if (failed) {
			return {
				outcome: "skipped",
				reason: `判卷模型没有正常返回（${response.stopReason}）`,
				usage: response.usage,
			};
		}
		const verdict = parseVerdict(visibleText(response));
		return verdict
			? { ...verdict, usage: response.usage }
			: { outcome: "skipped", reason: "判卷回复不以 PASS 或 FAIL 开头", usage: response.usage };
	} catch (error) {
		return { outcome: "skipped", reason: `判卷调用失败：${error instanceof Error ? error.message : String(error)}`, usage: undefined };
	}
}
