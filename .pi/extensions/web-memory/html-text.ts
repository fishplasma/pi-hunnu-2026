/**
 * Lightweight HTML to text extraction for web_fetch.
 *
 * Regex based on purpose: the tool needs the readable body of a page (title plus block-structured
 * text), not DOM fidelity, and the extension must run without extra dependencies. Blocks become
 * newlines, `li` becomes a dash bullet, entities are decoded, and whitespace is collapsed.
 */

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	ensp: " ",
	emsp: " ",
	thinsp: " ",
	zwnj: "",
	zwj: "",
	lrm: "",
	rlm: "",
	copy: "\u00a9",
	reg: "\u00ae",
	trade: "\u2122",
	hellip: "\u2026",
	mdash: "\u2014",
	ndash: "\u2013",
	lsquo: "\u2018",
	rsquo: "\u2019",
	ldquo: "\u201c",
	rdquo: "\u201d",
	laquo: "\u00ab",
	raquo: "\u00bb",
	times: "\u00d7",
	divide: "\u00f7",
	cent: "\u00a2",
	pound: "\u00a3",
	yen: "\u00a5",
	euro: "\u20ac",
	sect: "\u00a7",
	middot: "\u00b7",
	bull: "\u2022",
};

const ENTITY_RE = /&(?:#x([0-9a-f]+)|#([0-9]+)|([a-z]+));/gi;
const TAG_RE = /<[^>]*>/g;
const COMMENT_RE = /<!--[\s\S]*?-->/g;
// Blocks that only carry behavior or metadata; their content is noise for a reader.
const DROPPED_BLOCK_RE =
	/<(script|style|noscript|svg|template|iframe|object|embed|canvas|select|button|textarea|head)\b[^>]*>[\s\S]*?<\/\1>/gi;
const LIST_ITEM_OPEN_RE = /<li\b[^>]*>/gi;
const TABLE_CELL_RE = /<\/(td|th)>|<(td|th)\b[^>]*>/gi;
// Any remaining structural tag becomes a line break; text-level tags are simply stripped.
const BREAK_TAG_RE = /<\/?(p|div|section|article|header|footer|nav|main|aside|ul|ol|dl|table|thead|tbody|tfoot|tr|li|dd|dt|h[1-6]|blockquote|pre|figure|figcaption|form|fieldset|address|details|summary|br|hr|option)[^>]*>/gi;
const INLINE_WHITESPACE_RE = /[ \t\u00a0]+/g;

export interface ExtractedPage {
	title: string;
	text: string;
}

/** Decode HTML entities (named, decimal, hex); unknown names are left as written. */
export function decodeHtmlEntities(text: string): string {
	return text.replace(ENTITY_RE, (match, hex: string | undefined, decimal: string | undefined, name: string | undefined) => {
		const codePoint = hex !== undefined ? Number.parseInt(hex, 16) : decimal !== undefined ? Number.parseInt(decimal, 10) : 0;
		if (codePoint > 0 && codePoint <= 0x10ffff) return String.fromCodePoint(codePoint);
		const named = name !== undefined ? NAMED_ENTITIES[name.toLowerCase()] : undefined;
		return named ?? match;
	});
}

/** Text of an HTML fragment: tags stripped, entities decoded, whitespace collapsed to single spaces. */
export function htmlFragmentToText(fragment: string): string {
	return decodeHtmlEntities(fragment.replace(TAG_RE, ""))
		.replace(INLINE_WHITESPACE_RE, " ")
		.trim();
}

/** Extract the title and readable text of a full HTML document. */
export function htmlToText(html: string): ExtractedPage {
	const withoutComments = html.replace(COMMENT_RE, "");
	const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(withoutComments);
	const title = htmlFragmentToText(titleMatch?.[1] ?? "");
	const body = withoutComments
		.replace(DROPPED_BLOCK_RE, "")
		.replace(LIST_ITEM_OPEN_RE, "\n- ")
		.replace(TABLE_CELL_RE, " ")
		.replace(BREAK_TAG_RE, "\n");
	return { title, text: normalizeWhitespace(decodeHtmlEntities(body.replace(TAG_RE, ""))) };
}

function normalizeWhitespace(text: string): string {
	return text
		.replace(/\r/g, "")
		.split("\n")
		.map((line) => line.replace(INLINE_WHITESPACE_RE, " ").trim())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}
