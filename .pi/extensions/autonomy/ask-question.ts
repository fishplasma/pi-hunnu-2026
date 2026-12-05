/**
 * `ask_question`: lets the model ask the user one or more questions, each with choices or free text.
 */

import type { AgentToolResult, ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

/** The last choice of every question with options; it switches to free text. */
const OTHER = "其他（手动输入）";

const NO_USER_TEXT =
	"No user can answer here (non-interactive mode). Pick the most reasonable choice, state the assumption, and continue.";

const CANCELLED_TEXT = "The user dismissed the questions. Proceed on your own judgement and state the assumptions.";

interface AskedQuestion {
	question: string;
	options?: string[];
}

interface AnsweredQuestion extends AskedQuestion {
	/** null when the user dismissed the question. */
	answer: string | null;
}

interface AskQuestionDetails {
	questions: AnsweredQuestion[];
}

const askQuestionParameters = Type.Object({
	questions: Type.Array(
		Type.Object({
			question: Type.String({ description: "The question to ask the user" }),
			options: Type.Optional(
				Type.Array(Type.String(), {
					minItems: 2,
					maxItems: 8,
					description: "Choices to offer. Leave out when any free-text answer is fine",
				}),
			),
		}),
		{ minItems: 1, maxItems: 5, description: "Questions to ask now, most important first" },
	),
});

async function chooseAnswer(
	ctx: ExtensionToolContext,
	question: string,
	options: string[],
): Promise<string | undefined> {
	const choice = await ctx.ui.select(question, [...options, OTHER]);
	return choice === OTHER ? ctx.ui.input(question, "输入回答") : choice;
}

export function registerAskQuestion(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "ask_question",
		label: "Ask Question",
		description:
			"Ask the user one or more questions and get their answers. Use this when a requirement is ambiguous and the answer would change what you do.",
		promptSnippet: "Ask the user questions with choices or free text",
		promptGuidelines: [
			"Use ask_question when a requirement is ambiguous in a way that changes the work; offer concrete choices and keep it to a few questions.",
		],
		exposure: "model-only",
		executionMode: "sequential",
		parameters: askQuestionParameters,

		async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<AgentToolResult<AskQuestionDetails>> {
			if (!ctx.hasUI) {
				const details: AskQuestionDetails = {
					questions: params.questions.map((question) => ({ ...question, answer: null })),
				};
				return { content: [{ type: "text", text: NO_USER_TEXT }], details };
			}

			const questions: AnsweredQuestion[] = [];
			for (const question of params.questions) {
				if (signal?.aborted) break;
				const answer = question.options
					? await chooseAnswer(ctx, question.question, question.options)
					: await ctx.ui.input(question.question, "输入回答");
				questions.push({ ...question, answer: answer ?? null });
				// Escape dismisses the whole set, so the model proceeds on its own judgement instead of guessing per question.
				if (answer === undefined) break;
			}

			const answered = questions.filter(
				(question): question is AnsweredQuestion & { answer: string } => question.answer !== null,
			);
			const text =
				answered.length === 0
					? CANCELLED_TEXT
					: answered.map((question) => `Q: ${question.question}\nA: ${question.answer}`).join("\n\n");
			const details: AskQuestionDetails = { questions };
			return { content: [{ type: "text", text }], details };
		},

		renderCall(args, theme) {
			const questions = args.questions.map((question) => `"${question.question}"`).join(", ");
			return new Text(
				`${theme.fg("toolTitle", theme.bold("ask_question "))}${theme.fg("muted", questions)}`,
				0,
				0,
			);
		},

		renderResult(result, _options, theme) {
			const lines = result.details.questions.flatMap((question) => [
				`${theme.fg("muted", "Q: ")}${theme.fg("text", question.question)}`,
				`${theme.fg("muted", "A: ")}${
					question.answer === null ? theme.fg("warning", "已取消") : theme.fg("success", question.answer)
				}`,
			]);
			return new Text(lines.join("\n"), 0, 0);
		},
	});
}
