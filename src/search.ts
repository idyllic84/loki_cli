/**
 * Loki WebGrounding client (`POST <baseUrl>/tools/web/mcp`) for `loki-cli`.
 *
 * Exposes:
 *   - `lokiWebSearch(token, query, options)` -> calls MCP tool `web`
 *   - `lokiWebBrowse(token, url, options)`   -> calls MCP tool `browse`
 */

import { DEFAULT_UPSTREAM, LOKI_HEADERS } from "./config.ts";
import { extractLokiTrace, formatLokiTrace, recordLokiError } from "./trace.ts";

export interface LokiSearchResultItem {
	url: string;
	title?: string;
	snippet?: string;
	date?: string;
	answerType?: string;
}

export interface LokiWebSearchOptions {
	baseUrl?: string;
	maxResults?: number;
	language?: string;
	region?: string;
	signal?: AbortSignal;
}

export interface LokiWebBrowseOptions {
	baseUrl?: string;
	maxLength?: number;
	signal?: AbortSignal;
}

function buildMcpUrl(baseUrl: string): string {
	const url = new URL(baseUrl || DEFAULT_UPSTREAM);
	const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (
		(url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
		url.username ||
		url.password ||
		url.search ||
		url.hash
	) {
		throw new Error(
			"Loki WebGrounding requires an HTTPS base URL (or HTTP loopback) without credentials, query or fragment.",
		);
	}
	url.pathname = `${url.pathname.replace(/\/+$/, "")}/tools/web/mcp`;
	return url.href;
}

async function callWebGroundingMcp(
	token: string,
	baseUrl: string,
	toolName: "web" | "browse",
	args: Record<string, unknown>,
	signal: AbortSignal = AbortSignal.timeout(30_000),
): Promise<string> {
	if (!token) {
		throw new Error("Loki is not authenticated. Run `loki login` before using web search/browse.");
	}
	const mcpUrl = buildMcpUrl(baseUrl);
	const response = await fetch(mcpUrl, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			...LOKI_HEADERS,
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: {
				name: toolName,
				arguments: args,
			},
		}),
		signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
	});

	if (!response.ok) {
		const errText = await response.text().catch(() => "");
		const trace = extractLokiTrace(response.headers);
		const suffix = formatLokiTrace(trace);
		const baseMsg = `Loki WebGrounding (${toolName}) failed: HTTP ${response.status} ${errText.slice(0, 200)}`;
		recordLokiError({ operation: `POST /tools/web/mcp (${toolName})`, endpoint: baseUrl, status: response.status, trace, message: baseMsg });
		throw new Error(`${baseMsg}${suffix ? ` ${suffix}` : ""}`);
	}

	const payload = (await response.json()) as {
		error?: { code?: number; message?: string };
		result?: {
			isError?: boolean;
			content?: Array<{ type?: string; text?: string }>;
		};
	};

	if (payload.error) {
		throw new Error(`Loki WebGrounding (${toolName}) RPC error: ${payload.error.message || JSON.stringify(payload.error)}`);
	}
	const text = (payload.result?.content ?? [])
		.filter((c) => c.type === "text" && typeof c.text === "string")
		.map((c) => c.text!)
		.join("\n");

	if (payload.result?.isError) {
		throw new Error(`Loki WebGrounding (${toolName}) tool error: ${text}`);
	}
	return text;
}

/** Search the web using Loki WebGrounding (`web` MCP tool). */
export async function lokiWebSearch(
	token: string,
	query: string,
	opts: LokiWebSearchOptions = {},
): Promise<LokiSearchResultItem[]> {
	const trimmed = query.trim();
	if (!trimmed) throw new Error("Search query must not be empty.");

	const maxResults = Math.min(6, Math.max(1, opts.maxResults ?? 6));
	const language = opts.language?.trim() || "en";
	const region = opts.region?.trim() || "US";

	const rawText = await callWebGroundingMcp(
		token,
		opts.baseUrl || DEFAULT_UPSTREAM,
		"web",
		{
			query: trimmed,
			maxResults,
			language,
			region,
		},
		opts.signal,
	);

	if (!rawText.trim()) return [];
	try {
		const parsed = JSON.parse(rawText);
		if (Array.isArray(parsed)) {
			return parsed.filter((item): item is LokiSearchResultItem => Boolean(item && typeof item.url === "string"));
		}
	} catch {
		// If non-JSON text is returned, wrap it
	}
	return [{ url: "", title: rawText.trim() }];
}

/** Fetch a single web page's text content using Loki WebGrounding (`browse` MCP tool). */
export async function lokiWebBrowse(
	token: string,
	pageUrl: string,
	opts: LokiWebBrowseOptions = {},
): Promise<string> {
	const trimmed = pageUrl.trim();
	if (!trimmed) throw new Error("URL to browse must not be empty.");
	const maxLength = Math.min(20_000, Math.max(1, opts.maxLength ?? 20_000));

	return callWebGroundingMcp(
		token,
		opts.baseUrl || DEFAULT_UPSTREAM,
		"browse",
		{
			url: trimmed,
			maxLength,
		},
		opts.signal,
	);
}

export function formatSearchResults(
	query: string,
	items: readonly LokiSearchResultItem[],
): string {
	if (items.length === 0) {
		return `No web search results found for "${query}".`;
	}
	const lines: string[] = [`Web Search Results for "${query}" (${items.length}):`, ""];
	items.forEach((item, index) => {
		const datePart = item.date ? ` (${item.date.slice(0, 10)})` : "";
		lines.push(`${index + 1}. ${item.title || "(untitled)"}${datePart}`);
		if (item.url) lines.push(`   ${item.url}`);
		if (item.snippet) lines.push(`   ${item.snippet}`);
		lines.push("");
	});
	return lines.join("\n").trimEnd();
}

