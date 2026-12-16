/**
 * Standalone Anthropic `/v1/messages` + OpenAI `/responses` LLM client for `loki-cli`.
 *
 * Implements SSE and non-streaming requests directly against Loki with zero Pi dependencies.
 */

import { createHash, randomUUID } from "node:crypto";
import { inferApiForModelId } from "./catalog.ts";
import { DEFAULT_UPSTREAM, LOKI_HEADERS, type LokiApi } from "./config.ts";
import { extractLokiTrace, formatLokiTrace, recordLokiError } from "./trace.ts";

export type ThinkingEffort = "off" | "low" | "medium" | "high" | "xhigh" | "max";

export interface LlmCallOptions {
	token: string;
	endpoint?: string;
	model: string;
	api?: LokiApi;
	prompt: string;
	systemPrompt?: string;
	thinking?: ThinkingEffort;
	maxTokens?: number;
	stream?: boolean;
	signal?: AbortSignal;
	onTextDelta?: (delta: string) => void;
	onThinkingDelta?: (delta: string) => void;
}

export interface LlmUsage {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
}

export interface LlmCallResult {
	model: string;
	endpoint: string;
	api: LokiApi;
	text: string;
	thinking: string;
	usage: LlmUsage;
}

function deriveConversationId(systemPrompt: string | undefined, userPrompt: string): string {
	try {
		const hash = createHash("sha256");
		hash.update((systemPrompt || "").slice(0, 4096), "utf8");
		hash.update(userPrompt.slice(0, 4096), "utf8");
		const hex = hash.digest().subarray(0, 16).toString("hex");
		return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
	} catch {
		return randomUUID();
	}
}

function isAlwaysThinkingModel(modelId: string): boolean {
	return modelId.includes("5.5") || modelId.includes("5-5");
}

function isNonReasoningModel(modelId: string): boolean {
	return modelId.toLowerCase().includes("haiku-4.5") || modelId.toLowerCase().includes("haiku-4-5");
}

/**
 * Build an Anthropic `/v1/messages` request body compliant with Loki's strict validator:
 *   - Uses `thinking: { type: "adaptive", display: "summarized" }` + `output_config: { effort }`
 *   - For 5.5 models (`claude-opus-5.5`, `claude-sonnet-5.5`), `off` is clamped to `low` because
 *     Loki rejects `thinking: { type: "disabled" }` on 5.5 models.
 */
export function buildAnthropicPayload(opts: LlmCallOptions): Record<string, unknown> {
	const model = opts.model.trim();
	const stream = opts.stream ?? true;
	const maxTokens = opts.maxTokens ?? (isAlwaysThinkingModel(model) || model === "claude-opus-5" ? 128_000 : 64_000);

	const payload: Record<string, unknown> = {
		model,
		max_tokens: maxTokens,
		stream,
		messages: [{ role: "user", content: opts.prompt }],
	};

	if (opts.systemPrompt?.trim()) {
		payload.system = opts.systemPrompt.trim();
	}

	if (!isNonReasoningModel(model)) {
		const requestedEffort = opts.thinking ?? "high";
		if (requestedEffort === "off") {
			if (isAlwaysThinkingModel(model)) {
				payload.thinking = { type: "adaptive", display: "summarized" };
				payload.output_config = { effort: "low" };
			} else {
				payload.thinking = { type: "disabled" };
			}
		} else {
			// Opus 4.6 / Sonnet 4.6 don't advertise xhigh; map xhigh -> high for them
			const is46 = model.includes("4.6") || model.includes("4-6");
			const effort = is46 && requestedEffort === "xhigh" ? "high" : requestedEffort;
			payload.thinking = { type: "adaptive", display: "summarized" };
			payload.output_config = { effort };
		}
	}

	return payload;
}

/**
 * Build an OpenAI `/responses` request body for Loki GPT models (`gpt-5.6-sol`, `gpt-6-sol`, `gpt-61-sol`, etc.).
 */
export function buildOpenAIResponsesPayload(opts: LlmCallOptions): Record<string, unknown> {
	const model = opts.model.trim();
	const stream = opts.stream ?? true;
	const requestedEffort = opts.thinking ?? "high";
	const effort = requestedEffort === "off" ? "none" : requestedEffort;

	const payload: Record<string, unknown> = {
		model,
		input: opts.prompt,
		stream,
		reasoning: {
			effort,
			summary: "auto",
		},
	};

	if (opts.systemPrompt?.trim()) {
		payload.instructions = opts.systemPrompt.trim();
	}
	if (opts.maxTokens) {
		payload.max_output_tokens = opts.maxTokens;
	}

	return payload;
}

interface SseEvent {
	event: string | null;
	data: string;
}

async function* iterateSseStream(
	body: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
): AsyncGenerator<SseEvent> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let eventName: string | null = null;
	let dataLines: string[] = [];

	const flush = (): SseEvent | null => {
		if (!eventName && dataLines.length === 0) return null;
		const ev: SseEvent = { event: eventName, data: dataLines.join("\n") };
		eventName = null;
		dataLines = [];
		return ev;
	};

	const processLine = (rawLine: string): SseEvent | null => {
		const line = rawLine.replace(/\r$/, "");
		if (line === "") return flush();
		if (line.startsWith(":")) return null;
		const colon = line.indexOf(":");
		const field = colon < 0 ? line : line.slice(0, colon);
		let value = colon < 0 ? "" : line.slice(colon + 1);
		if (value.startsWith(" ")) value = value.slice(1);
		if (field === "event") eventName = value;
		else if (field === "data") dataLines.push(value);
		return null;
	};

	try {
		while (true) {
			if (signal?.aborted) throw new Error("Request was aborted");
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let nl = buffer.indexOf("\n");
			while (nl >= 0) {
				const line = buffer.slice(0, nl);
				buffer = buffer.slice(nl + 1);
				const ev = processLine(line);
				if (ev) yield ev;
				nl = buffer.indexOf("\n");
			}
		}
		buffer += decoder.decode();
		if (buffer.length > 0) {
			for (const line of buffer.split("\n")) {
				const ev = processLine(line);
				if (ev) yield ev;
			}
		}
		const trailing = flush();
		if (trailing) yield trailing;
	} finally {
		reader.releaseLock();
	}
}

async function formatHttpError(response: Response): Promise<string> {
	const text = await response.text().catch(() => "");
	try {
		const parsed = JSON.parse(text) as { error?: { message?: string; code?: string; type?: string } };
		if (parsed?.error) {
			const parts = [parsed.error.code, parsed.error.type, parsed.error.message].filter(Boolean);
			if (parts.length > 0) return `HTTP ${response.status} (${parts.join(": ")})`;
		}
	} catch {}
	return `HTTP ${response.status}: ${text.slice(0, 300)}`;
}

async function callAnthropicMessages(
	endpoint: string,
	cid: string,
	opts: LlmCallOptions,
): Promise<LlmCallResult> {
	const stream = opts.stream ?? true;
	const payload = buildAnthropicPayload({ ...opts, stream });

	const response = await fetch(`${endpoint}/v1/messages`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${opts.token}`,
			"Content-Type": "application/json",
			Accept: stream ? "text/event-stream" : "application/json",
			"anthropic-version": "2023-06-01",
			"X-ConversationId": cid,
			...LOKI_HEADERS,
		},
		body: JSON.stringify(payload),
		signal: opts.signal,
	});

	if (!response.ok) {
		const detail = await formatHttpError(response);
		const trace = extractLokiTrace(response.headers, cid);
		const suffix = formatLokiTrace(trace);
		const msg = `Loki /v1/messages failed: ${detail}${suffix ? ` ${suffix}` : ""}`;
		recordLokiError({ operation: "POST /v1/messages", endpoint, model: opts.model, status: response.status, trace, message: detail });
		throw new Error(msg);
	}

	const usage: LlmUsage = {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
	};
	let text = "";
	let thinking = "";

	if (!stream) {
		const data = (await response.json()) as {
			content?: Array<{ type?: string; text?: string; thinking?: string }>;
			usage?: Record<string, number>;
		};
		for (const block of data.content ?? []) {
			if (block.type === "thinking" && block.thinking) {
				thinking += block.thinking;
				opts.onThinkingDelta?.(block.thinking);
			} else if (block.type === "text" && block.text) {
				text += block.text;
				opts.onTextDelta?.(block.text);
			}
		}
		if (data.usage) {
			usage.inputTokens = data.usage.input_tokens ?? 0;
			usage.outputTokens = data.usage.output_tokens ?? 0;
			usage.cacheReadTokens = data.usage.cache_read_input_tokens ?? 0;
			usage.cacheWriteTokens = data.usage.cache_creation_input_tokens ?? 0;
		}
		return { model: opts.model, endpoint, api: "anthropic-messages", text, thinking, usage };
	}

	if (!response.body) throw new Error("Empty response stream from Loki /v1/messages");

	for await (const sse of iterateSseStream(response.body, opts.signal)) {
		if (!sse.data || sse.data === "[DONE]") continue;
		if (sse.event === "error") throw new Error(`Stream error: ${sse.data}`);
		let ev: Record<string, any>;
		try {
			ev = JSON.parse(sse.data);
		} catch {
			continue;
		}
		if (ev.type === "error") {
			throw new Error(`Anthropic stream error: ${JSON.stringify(ev.error || ev)}`);
		}
		if (ev.type === "message_start" && ev.message?.usage) {
			const u = ev.message.usage;
			usage.inputTokens = u.input_tokens ?? usage.inputTokens;
			usage.outputTokens = u.output_tokens ?? usage.outputTokens;
			usage.cacheReadTokens = u.cache_read_input_tokens ?? usage.cacheReadTokens;
			usage.cacheWriteTokens = u.cache_creation_input_tokens ?? usage.cacheWriteTokens;
		} else if (ev.type === "content_block_delta" && ev.delta) {
			if (ev.delta.type === "thinking_delta" && typeof ev.delta.thinking === "string") {
				thinking += ev.delta.thinking;
				opts.onThinkingDelta?.(ev.delta.thinking);
			} else if (ev.delta.type === "text_delta" && typeof ev.delta.text === "string") {
				text += ev.delta.text;
				opts.onTextDelta?.(ev.delta.text);
			}
		} else if (ev.type === "message_delta" && ev.usage) {
			if (typeof ev.usage.output_tokens === "number") {
				usage.outputTokens = ev.usage.output_tokens;
			}
		}
	}

	return { model: opts.model, endpoint, api: "anthropic-messages", text, thinking, usage };
}

async function callOpenAIResponses(
	endpoint: string,
	cid: string,
	opts: LlmCallOptions,
): Promise<LlmCallResult> {
	const stream = opts.stream ?? true;
	const payload = buildOpenAIResponsesPayload({ ...opts, stream });

	const response = await fetch(`${endpoint}/responses`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${opts.token}`,
			"Content-Type": "application/json",
			Accept: stream ? "text/event-stream" : "application/json",
			"X-ConversationId": cid,
			...LOKI_HEADERS,
		},
		body: JSON.stringify(payload),
		signal: opts.signal,
	});

	if (!response.ok) {
		const detail = await formatHttpError(response);
		const trace = extractLokiTrace(response.headers, cid);
		const suffix = formatLokiTrace(trace);
		const msg = `Loki /responses failed: ${detail}${suffix ? ` ${suffix}` : ""}`;
		recordLokiError({ operation: "POST /responses", endpoint, model: opts.model, status: response.status, trace, message: detail });
		throw new Error(msg);
	}

	const usage: LlmUsage = {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
	};
	let text = "";
	let thinking = "";

	if (!stream) {
		const data = (await response.json()) as {
			output?: Array<{
				type?: string;
				content?: Array<{ type?: string; text?: string }>;
				summary?: Array<{ type?: string; text?: string }>;
			}>;
			usage?: {
				input_tokens?: number;
				output_tokens?: number;
				input_tokens_details?: { cached_tokens?: number };
			};
		};
		for (const item of data.output ?? []) {
			if (item.type === "reasoning") {
				for (const s of item.summary ?? []) {
					if (s.text) {
						thinking += s.text;
						opts.onThinkingDelta?.(s.text);
					}
				}
			} else if (item.type === "message") {
				for (const c of item.content ?? []) {
					if ((c.type === "output_text" || c.type === "text") && c.text) {
						text += c.text;
						opts.onTextDelta?.(c.text);
					}
				}
			}
		}
		if (data.usage) {
			const cached = data.usage.input_tokens_details?.cached_tokens ?? 0;
			usage.inputTokens = Math.max(0, (data.usage.input_tokens ?? 0) - cached);
			usage.cacheReadTokens = cached;
			usage.outputTokens = data.usage.output_tokens ?? 0;
		}
		return { model: opts.model, endpoint, api: "openai-responses", text, thinking, usage };
	}

	if (!response.body) throw new Error("Empty response stream from Loki /responses");

	for await (const sse of iterateSseStream(response.body, opts.signal)) {
		if (!sse.data || sse.data === "[DONE]") continue;
		let ev: Record<string, any>;
		try {
			ev = JSON.parse(sse.data);
		} catch {
			continue;
		}
		const t = ev.type || sse.event;
		if (t === "error" || t === "response.failed") {
			const errObj = ev.error || ev.response?.error || ev;
			throw new Error(`OpenAI Responses stream error: ${JSON.stringify(errObj)}`);
		}
		if (t === "response.reasoning_summary_text.delta" && typeof ev.delta === "string") {
			thinking += ev.delta;
			opts.onThinkingDelta?.(ev.delta);
		} else if (t === "response.output_text.delta" && typeof ev.delta === "string") {
			text += ev.delta;
			opts.onTextDelta?.(ev.delta);
		} else if (t === "response.completed" && ev.response?.usage) {
			const u = ev.response.usage;
			const cached = u.input_tokens_details?.cached_tokens ?? 0;
			usage.inputTokens = Math.max(0, (u.input_tokens ?? 0) - cached);
			usage.cacheReadTokens = cached;
			usage.outputTokens = u.output_tokens ?? 0;
		}
	}

	return { model: opts.model, endpoint, api: "openai-responses", text, thinking, usage };
}

export async function callLokiLlm(opts: LlmCallOptions): Promise<LlmCallResult> {
	const endpoint = (opts.endpoint || DEFAULT_UPSTREAM).replace(/\/+$/, "");
	const api = opts.api || inferApiForModelId(opts.model);
	const cid = deriveConversationId(opts.systemPrompt, opts.prompt);

	if (api === "anthropic-messages") {
		return callAnthropicMessages(endpoint, cid, opts);
	}
	return callOpenAIResponses(endpoint, cid, opts);
}
