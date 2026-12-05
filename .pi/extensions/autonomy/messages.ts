/**
 * Readers for the assistant messages of a run: their text, and what the run spent.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";

export function lastAssistantMessage(messages: AgentMessage[]): AssistantMessage | undefined {
	return messages.findLast((message): message is AssistantMessage => message.role === "assistant");
}

/** Text and thinking blocks joined. With reasoning models the [DONE:n] markers often land in thinking. */
export function textWithThinking(message: AssistantMessage): string {
	return message.content
		.map((block) => (block.type === "text" ? block.text : block.type === "thinking" ? block.thinking : ""))
		.join("\n");
}

/** The text blocks only, as the transcript shows them. */
export function visibleText(message: AssistantMessage): string {
	return message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

export interface Spend {
	/** Cost in USD. */
	cost: number;
	tokens: number;
}

/** What the assistant messages among `messages` cost. */
export function spent(messages: AgentMessage[]): Spend {
	let cost = 0;
	let tokens = 0;
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		cost += message.usage.cost.total;
		tokens += message.usage.totalTokens;
	}
	return { cost, tokens };
}
