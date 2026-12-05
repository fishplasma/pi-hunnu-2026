/**
 * Autonomy extension: `/plan` with approval and tracked execution, `/goal` auto-continue, and a status widget.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerAskQuestion } from "./ask-question.ts";
import { registerGoal } from "./goal.ts";
import { registerNoticeCards } from "./notice.ts";
import { registerPlanMode } from "./plan-mode.ts";
import { registerStatus } from "./status-command.ts";
import { createStatusView } from "./status-view.ts";

export default function autonomy(pi: ExtensionAPI): void {
	const view = createStatusView();
	registerNoticeCards(pi);
	registerAskQuestion(pi);
	const plan = registerPlanMode(pi, view);
	const goal = registerGoal(pi, view);
	registerStatus(pi, view, [plan.lines, goal.lines]);
}
