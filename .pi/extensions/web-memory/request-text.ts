/**
 * Bounded HTTP text requests shared by the web-memory tools.
 *
 * Every request carries a hard timeout and a response byte cap, and failures are classified into
 * a fixed kind set (timeout / network / http_status / too_large / aborted / parse / invalid_input).
 * web_search and web_fetch report these kinds as structured error text, so neither tool can hang a
 * session on a slow or hostile server and every failure stays explainable to the user.
 */

const USER_AGENT =
	"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const ACCEPT = "text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5";

export type WebRequestErrorKind =
	| "timeout"
	| "network"
	| "http_status"
	| "too_large"
	| "aborted"
	| "parse"
	| "invalid_input"
	| "disabled";

/** A request failure with a kind the web tools turn into structured error text. */
export class WebRequestError extends Error {
	readonly kind: WebRequestErrorKind;

	constructor(kind: WebRequestErrorKind, message: string) {
		super(message);
		this.name = "WebRequestError";
		this.kind = kind;
	}
}

export interface TextResponse {
	/** URL after redirects, for reporting the real source the text came from. */
	finalUrl: string;
	status: number;
	contentType: string;
	body: string;
}

export interface RequestTextOptions {
	timeoutMs: number;
	maxBytes: number;
	headers?: Record<string, string>;
	signal?: AbortSignal | undefined;
	/** Request method and body for JSON APIs; default is a GET. */
	method?: string;
	body?: string;
}

/** Fetch a URL and return its text body, enforcing the timeout and byte cap. */
export async function requestText(url: string, options: RequestTextOptions): Promise<TextResponse> {
	const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
	const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
	let response: Response;
	try {
		response = await fetch(url, {
			method: options.method ?? "GET",
			body: options.body,
			headers: { "user-agent": USER_AGENT, accept: ACCEPT, "accept-language": "zh-CN,zh;q=0.9,en;q=0.8", ...options.headers },
			redirect: "follow",
			signal,
		} as RequestInit);
	} catch (error) {
		throw classifyRequestError(error, options);
	}
	if (!response.ok) {
		throw new WebRequestError("http_status", `HTTP ${response.status} ${response.statusText}，来自 ${url}`);
	}
	const declaredLength = Number(response.headers.get("content-length"));
	if (Number.isInteger(declaredLength) && declaredLength > options.maxBytes) {
		throw new WebRequestError("too_large", `响应声明 ${declaredLength} 字节，超过 ${options.maxBytes} 字节上限：${url}`);
	}
	const buffer = await readBody(response, url, options);
	return {
		finalUrl: response.url || url,
		status: response.status,
		contentType: response.headers.get("content-type") ?? "",
		body: decodeBody(buffer, response.headers.get("content-type")),
	};
}

async function readBody(response: Response, url: string, options: RequestTextOptions): Promise<Uint8Array> {
	const reader = response.body?.getReader();
	if (!reader) return new Uint8Array(0);
	const chunks: Uint8Array[] = [];
	let received = 0;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		received += value.byteLength;
		if (received > options.maxBytes) {
			await reader.cancel();
			throw new WebRequestError("too_large", `响应超过 ${options.maxBytes} 字节下载上限：${url}`);
		}
		chunks.push(value);
	}
	const buffer = new Uint8Array(received);
	let offset = 0;
	for (const chunk of chunks) {
		buffer.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return buffer;
}

function classifyRequestError(error: unknown, options: RequestTextOptions): WebRequestError {
	if (error instanceof Error) {
		// AbortSignal.timeout aborts with "TimeoutError"; the caller's signal aborts with "AbortError".
		if (error.name === "AbortError" && options.signal?.aborted) {
			return new WebRequestError("aborted", "请求已被用户中断");
		}
		// undici aborts its own connect phase with a `code` the base Error type does not declare,
		// which can fire before our request timeout.
		const code = typeof (error as { code?: unknown }).code === "string" ? (error as { code?: string }).code : undefined;
		if (error.name === "TimeoutError" || error.name === "AbortError" || error.name === "ConnectTimeoutError" || code === "UND_ERR_CONNECT_TIMEOUT") {
			return new WebRequestError("timeout", `请求在 ${options.timeoutMs}ms 内未完成`);
		}
	}
	return new WebRequestError("network", describeNetworkError(error));
}

function describeNetworkError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	// undici reports DNS/socket failures through `cause`; the outer message alone is just "fetch failed".
	const cause = error instanceof Error ? error.cause : undefined;
	const causeText = cause instanceof Error ? cause.message : cause !== undefined ? String(cause) : "";
	return causeText ? `${message} (${causeText})` : message;
}

/** Decode the body, honoring a charset header or meta tag when the page is not UTF-8. */
function decodeBody(buffer: Uint8Array, contentType: string | null): string {
	const declared = /charset=("?)([\w-]+)\1/i.exec(contentType ?? "")?.[2];
	const sniffed = /<meta[^>]+charset=("?)([\w-]+)\1/i.exec(new TextDecoder().decode(buffer.subarray(0, 2048)))?.[2];
	const charset = (declared ?? sniffed ?? "").toLowerCase();
	if (charset && charset !== "utf-8" && charset !== "utf8") {
		try {
			// Node ships full ICU, so legacy Chinese pages (gbk/gb18030/big5) decode correctly.
			return new TextDecoder(charset).decode(buffer);
		} catch {
			// Unknown charset label: fall through to UTF-8.
		}
	}
	return new TextDecoder().decode(buffer);
}
