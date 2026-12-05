/**
 * The single widget the autonomy extension keeps above the editor, with one section per feature.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export const WIDGET_KEY = "autonomy";

/** The lines of one feature, read again on every refresh. */
export type WidgetSection = () => string[];

/** `text` cut to at most `max` characters, ending in an ellipsis when something was cut. */
export function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export interface StatusView {
	addSection(section: WidgetSection): void;
	isVisible(): boolean;
	setVisible(visible: boolean): void;
	/** Redraw the widget from every section. Call it after any state change. */
	refresh(ctx: ExtensionContext): void;
}

export function createStatusView(): StatusView {
	const sections: WidgetSection[] = [];
	let visible = true;
	return {
		addSection(section) {
			sections.push(section);
		},
		isVisible: () => visible,
		setVisible(value) {
			visible = value;
		},
		refresh(ctx) {
			// Plain text on purpose: ctx.ui.theme is not initialized in every mode this runs in.
			const lines = visible ? sections.flatMap((section) => section()) : [];
			ctx.ui.setWidget(WIDGET_KEY, lines.length > 0 ? lines : undefined);
		},
	};
}
