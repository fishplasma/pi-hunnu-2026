/**
 * web-memory extension: two tools that let the model research the open web on its own and
 * answer with sources.
 *
 * - web_search: keyword query to DeepSeek's official Search API (title, URL, summary). The API is
 *   billed per successful request, so the tool is disabled by default; the /websearch panel opts
 *   in. The key is the same DeepSeek platform key as the AI Provider settings (auth.json
 *   `deepseek` entry), with the DEEPSEEK_API_KEY environment variable as a fallback.
 * - web_fetch: fetch a URL and return extracted readable text, never raw HTML, with a download
 *   cap, a timeout, an output cap, and an explicit truncation mark.
 *
 * Both are ordinary registered tools, so --tools / --exclude-tools control them and they work in
 * every mode including -p. The extension registers no CLI flags, so --help stays at baseline when
 * it is not loaded.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerWebSearchCommand } from "./search-toggle.ts";
import { createWebFetchTool } from "./web-fetch-tool.ts";
import { createWebSearchTool } from "./web-search-tool.ts";

export default function (pi: ExtensionAPI): void {
	pi.registerTool(createWebSearchTool());
	pi.registerTool(createWebFetchTool());
	registerWebSearchCommand(pi);
}
