/**
 * Live model discovery from Loki `GET /models` for `loki-cli` (no external Pi dependencies).
 */

import { CREDIT_TO_USD, DEFAULT_UPSTREAM, LOKI_HEADERS, type LokiApi } from "./config.ts";
import { extractLokiTrace, formatLokiTrace, recordLokiError } from "./trace.ts";

export interface LokiModelCost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export interface LokiModelInfo {
	id: string;
	name: string;
	api: LokiApi;
	baseUrl: string;
	contextWindow: number;
	maxTokens: number;
	reasoning: boolean;
	reasoningEfforts: string[];
	cost: LokiModelCost;
	supportedEndpoints: string[];
}

interface LokiUpstreamModel {
	id: string;
	name?: string;
	display_name?: string | null;
	publisher?: string | null;
	supported_endpoints?: string[];
	capabilities?: {
		limits?: { max_context_window_tokens?: number; max_output_tokens?: number };
		supports?: { reasoning_effort?: string[]; vision?: boolean } | null;
	} | null;
	billing?: {
		price_unit?: string;
		cost_per_input_token?: number;
		cost_per_output_token?: number;
		cache_write_cost_per_token?: number;
		cache_read_cost_per_token?: number;
	} | null;
}

function isAlwaysThinking(modelId: string): boolean {
	return modelId.includes("5.5") || modelId.includes("5-5");
}

function toUsdPerMillion(billing: LokiUpstreamModel["billing"]): LokiModelCost {
	if (!billing) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const factor = CREDIT_TO_USD * 1_000_000;
	const round = (n: number) => Math.round(n * 10_000) / 10_000;
	return {
		input: round((billing.cost_per_input_token ?? 0) * factor),
		output: round((billing.cost_per_output_token ?? 0) * factor),
		cacheRead: round((billing.cache_read_cost_per_token ?? 0) * factor),
		cacheWrite: round((billing.cache_write_cost_per_token ?? 0) * factor),
	};
}

function toLokiModelInfo(entry: LokiUpstreamModel, baseUrl: string): LokiModelInfo | null {
	const endpoints = entry.supported_endpoints ?? [];
	const limits = entry.capabilities?.limits;
	const efforts = entry.capabilities?.supports?.reasoning_effort ?? [];
	const reasoning = Array.isArray(efforts) && efforts.length > 0;
	const contextWindow = limits?.max_context_window_tokens ?? 200_000;
	const cost = toUsdPerMillion(entry.billing);
	const displayName = entry.display_name || entry.name || entry.id;

	if (endpoints.includes("/v1/messages")) {
		return {
			id: entry.id,
			name: displayName,
			api: "anthropic-messages",
			baseUrl,
			contextWindow,
			maxTokens: limits?.max_output_tokens ?? (isAlwaysThinking(entry.id) || entry.id === "claude-opus-5" ? 128_000 : 64_000),
			reasoning,
			reasoningEfforts: efforts,
			cost,
			supportedEndpoints: endpoints,
		};
	}

	if (endpoints.includes("/responses")) {
		return {
			id: entry.id,
			name: displayName,
			api: "openai-responses",
			baseUrl,
			contextWindow,
			maxTokens: limits?.max_output_tokens ?? 128_000,
			reasoning,
			reasoningEfforts: efforts,
			cost,
			supportedEndpoints: endpoints,
		};
	}

	if (endpoints.includes("/chat/completions")) {
		return {
			id: entry.id,
			name: displayName,
			api: "openai-completions",
			baseUrl,
			contextWindow,
			maxTokens: limits?.max_output_tokens ?? 64_000,
			reasoning,
			reasoningEfforts: efforts,
			cost,
			supportedEndpoints: endpoints,
		};
	}

	return null;
}

/** Fetch the live catalog from `<baseUrl>/models`. */
export async function fetchLokiCatalog(
	token: string,
	baseUrl: string = DEFAULT_UPSTREAM,
	signal: AbortSignal = AbortSignal.timeout(20_000),
): Promise<LokiModelInfo[]> {
	if (!token) throw new Error("Loki is not authenticated. Run `loki login` before fetching /models.");
	const normalized = (baseUrl || DEFAULT_UPSTREAM).replace(/\/+$/, "");

	const response = await fetch(`${normalized}/models`, {
		headers: {
			Accept: "application/json",
			Authorization: `Bearer ${token}`,
			...LOKI_HEADERS,
		},
		signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
	});

	if (!response.ok) {
		let detail = "";
		try {
			const errBody = (await response.json()) as { error?: { message?: unknown; code?: unknown } } | null;
			const msg = typeof errBody?.error?.message === "string" ? errBody.error.message.trim() : "";
			const code = typeof errBody?.error?.code === "string" ? errBody.error.code.trim() : "";
			if (msg || code) {
				detail = ` (${[code, msg].filter(Boolean).join(": ")})`;
			}
		} catch {
			// Ignore non-JSON error responses
		}
		const trace = extractLokiTrace(response.headers);
		const suffix = formatLokiTrace(trace);
		const baseMsg = `Loki GET /models failed: HTTP ${response.status}${detail}.`;
		recordLokiError({ operation: "GET /models", endpoint: baseUrl, status: response.status, trace, message: baseMsg });
		throw new Error(`${baseMsg}${suffix ? ` ${suffix}` : ""}`);
	}

	let body: { data?: LokiUpstreamModel[] } | null;
	try {
		body = (await response.json()) as { data?: LokiUpstreamModel[] } | null;
	} catch {
		throw new Error("Invalid Loki /models JSON response");
	}
	if (!body || !Array.isArray(body.data)) {
		throw new Error("Invalid Loki /models response format");
	}

	return body.data
		.filter((entry): entry is LokiUpstreamModel => Boolean(entry) && typeof entry.id === "string")
		.map((entry) => toLokiModelInfo(entry, normalized))
		.filter((m): m is LokiModelInfo => m !== null);
}

/** Infer the protocol for a model ID when we want to skip an extra `/models` call or fallback. */
export function inferApiForModelId(modelId: string): LokiApi {
	const low = modelId.trim().toLowerCase();
	if (low.startsWith("claude")) return "anthropic-messages";
	return "openai-responses";
}

export function formatModelsTable(models: readonly LokiModelInfo[], baseUrl: string): string {
	const lines: string[] = [`Endpoint: ${baseUrl} (${models.length} models)`, ""];
	if (models.length === 0) {
		lines.push("  (no models returned)");
		return lines.join("\n");
	}
	const header = `${"ID".padEnd(20)} ${"API".padEnd(19)} ${"CTX".padStart(7)} ${"MAX_OUT".padStart(8)}  ${"COST ($/1M in/out)".padEnd(20)} EFFORT`;
	lines.push(header);
	lines.push("-".repeat(header.length + 12));
	for (const m of models) {
		const ctx = `${Math.round(m.contextWindow / 1000)}K`;
		const maxOut = `${Math.round(m.maxTokens / 1000)}K`;
		const cost = `$${m.cost.input.toFixed(2)} / $${m.cost.output.toFixed(2)}`;
		const effort = m.reasoningEfforts.length > 0 ? m.reasoningEfforts.join(",") : "-";
		lines.push(
			`${m.id.padEnd(20)} ${m.api.padEnd(19)} ${ctx.padStart(7)} ${maxOut.padStart(8)}  ${cost.padEnd(20)} ${effort}`,
		);
	}
	return lines.join("\n");
}
