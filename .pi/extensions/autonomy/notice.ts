/**
 * Notice cards: what the extension writes into the transcript for the user, such as an approved plan.
 * They are custom entries, so they stay visible in the session without entering the model's context.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

export const NOTICE_TYPE = "autonomy-notice";

/** A card: a title and the lines under it. */
export interface Notice {
	title: string;
	lines: string[];
}

export function registerNoticeCards(pi: ExtensionAPI): void {
	pi.registerEntryRenderer<Notice>(NOTICE_TYPE, (entry, _options, theme) => {
		const notice = entry.data;
		if (!notice) return undefined;
		return new Text(
			[theme.fg("accent", theme.bold(notice.title)), ...notice.lines.map((line) => theme.fg("muted", line))].join(
				"\n",
			),
			1,
			0,
		);
	});
}
