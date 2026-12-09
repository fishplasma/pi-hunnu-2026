/**
 * 从 OpenAI 兼容端点拉取模型列表（GET {baseUrl}/models），带超时与结构化错误。
 * apiKey 是 models.json 风格的引用（$ENV / 明文 / $$ 转义），请求前解析。
 */

const FETCH_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 2_000_000;

/** 解析 models.json 风格的 apiKey 引用：$$ → $，$NAME → 环境变量，其余为明文。 */
export function resolveApiKeyRef(apiKey: string): string {
	if (apiKey.startsWith("$$")) return apiKey.slice(1);
	if (!apiKey.startsWith("$")) return apiKey;
	const name = apiKey.slice(1);
	return process.env[name] ?? "";
}

export interface FetchedModels {
	ids: string[];
}

/** 拉取模型 id 列表；失败抛出带原因的 Error。 */
export async function fetchModelList(baseUrl: string, apiKey: string, signal?: AbortSignal): Promise<FetchedModels> {
	const url = `${baseUrl.replace(/\/+$/, "")}/models`;
	const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
	let response: Response;
	try {
		response = await fetch(url, {
			headers: {
				authorization: `Bearer ${resolveApiKeyRef(apiKey)}`,
				accept: "application/json",
			},
			redirect: "follow",
			signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
		});
	} catch (error) {
		if (signal?.aborted) throw new Error("已取消");
		if (error instanceof Error && error.name === "TimeoutError") {
			throw new Error(`请求在 ${FETCH_TIMEOUT_MS / 1000}s 内未完成`);
		}
		const cause = error instanceof Error && error.cause instanceof Error ? `（${error.cause.message}）` : "";
		throw new Error(`无法访问 ${url}：${error instanceof Error ? error.message : String(error)}${cause}`);
	}
	if (!response.ok) {
		await response.body?.cancel();
		throw new Error(`HTTP ${response.status} ${response.statusText}，来自 ${url}`);
	}
	const text = await response.text();
	if (text.length > MAX_RESPONSE_BYTES) throw new Error(`响应超过 ${MAX_RESPONSE_BYTES} 字节上限：${url}`);
	let payload: unknown;
	try {
		// Trust boundary: payload from the user-configured endpoint.
		payload = JSON.parse(text);
	} catch {
		throw new Error(`${url} 返回了无法解析的 JSON（该端点可能不是 OpenAI 兼容 API）`);
	}
	const data = typeof payload === "object" && payload !== null && Array.isArray((payload as { data?: unknown }).data)
		? (payload as { data: unknown[] }).data
		: Array.isArray(payload)
			? payload
			: [];
	const ids = data.flatMap((entry) => {
		if (typeof entry === "string") return [entry];
		if (typeof entry === "object" && entry !== null && typeof (entry as { id?: unknown }).id === "string") {
			return [(entry as { id: string }).id];
		}
		return [];
	});
	const unique = [...new Set(ids)].sort((a, b) => a.localeCompare(b));
	if (unique.length === 0) throw new Error(`${url} 未返回任何模型 id`);
	return { ids: unique };
}
