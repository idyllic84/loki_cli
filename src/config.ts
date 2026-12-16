/**
 * Static configuration, endpoints, headers, and local state persistence for `loki-cli`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const PROD_UPSTREAM = "https://loki.delve.office.com/api/v1/llmapi";
export const MSIT_UPSTREAM = "https://msit.loki.delve.office.com/api/v1/llmapi";
export const DF_UPSTREAM = "https://df.loki.delve.office.com/api/v1/llmapi";

export const DEFAULT_UPSTREAM = PROD_UPSTREAM;
export const DEFAULT_MODEL = "claude-opus-5";

export type LokiApi = "anthropic-messages" | "openai-responses" | "openai-completions";

// ---------------------------------------------------------------- Entra / MSAL

/** MSAL public client id. Defaults to the M365 Copilot desktop app (`0ec893e0-...`). */
export const CLIENT_ID = process.env.LOKI_CLIENT_ID || "0ec893e0-5785-4de6-99da-4ed124e5296c";
/** Target resource app id; the requested scope is `<resource>/.default`. */
export const LOKI_RESOURCE = process.env.LOKI_RESOURCE || "42c8f7bd-c7a8-4ba9-bc1c-91edfb716247";
export const AUTHORITY = "https://login.microsoftonline.com/organizations";

// ---------------------------------------------------------------- Requests

/** Default Loki API version header (`YYYY-MM-DD`). Override via `LOKI_API_VERSION`. */
export const LOKI_API_VERSION = process.env.LOKI_API_VERSION || "2026-10-21";

/** Headers Loki requires on every call (aligned with M365 Copilot desktop Code tab). */
export const LOKI_HEADERS: Record<string, string> = {
	"X-ClientType": "Copilot",
	"X-ClientFeature": "LlmApiProxy",
	"X-ClientScenario": "Code",
	"X-HostPlatform": "Windows",
	"X-Llm-Api-Version": LOKI_API_VERSION,
};

/** 1 CopilotCredit in USD, used to convert Loki billing into USD cost estimates. */
export const CREDIT_TO_USD = Number.parseFloat(process.env.LOKI_CREDIT_USD || "0.01");

// ---------------------------------------------------------------- Endpoint Resolution

export const ENDPOINT_ALIASES: Readonly<Record<string, string>> = {
	prod: PROD_UPSTREAM,
	production: PROD_UPSTREAM,
	default: PROD_UPSTREAM,
	msit: MSIT_UPSTREAM,
	df: DF_UPSTREAM,
	dogfood: DF_UPSTREAM,
	sdf: DF_UPSTREAM,
};

export function resolveEndpointAlias(input: string): string {
	const trimmed = input.trim();
	if (!trimmed) return DEFAULT_UPSTREAM;
	const low = trimmed.toLowerCase();
	if (ENDPOINT_ALIASES[low]) return ENDPOINT_ALIASES[low]!;
	if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
		return trimmed.replace(/\/+$/, "");
	}
	throw new Error(
		`Invalid endpoint "${input}". Use prod, msit, df, or an https://... URL.`,
	);
}

export function formatEndpointLabel(baseUrl: string): string {
	const norm = baseUrl.replace(/\/+$/, "");
	if (norm === PROD_UPSTREAM) return `prod (${norm})`;
	if (norm === MSIT_UPSTREAM) return `msit (${norm})`;
	if (norm === DF_UPSTREAM) return `df (${norm})`;
	return norm;
}

/**
 * Parse a `<endpoint>/<model>` or `<model>` specification.
 *
 * Examples:
 *   - `"df/claude-opus-5.5"` -> `{ endpoint: DF_UPSTREAM, model: "claude-opus-5.5" }`
 *   - `"prod/gpt-61-sol"`    -> `{ endpoint: PROD_UPSTREAM, model: "gpt-61-sol" }`
 *   - `"msit/claude-opus-5"` -> `{ endpoint: MSIT_UPSTREAM, model: "claude-opus-5" }`
 *   - `"claude-opus-5"`      -> `{ endpoint: undefined, model: "claude-opus-5" }`
 */
export function parseModelSpec(spec: string): { endpoint?: string; model: string } {
	const trimmed = spec.trim();
	if (!trimmed) return { model: DEFAULT_MODEL };
	const slashIdx = trimmed.indexOf("/");
	if (slashIdx > 0) {
		const prefix = trimmed.slice(0, slashIdx).trim().toLowerCase();
		const rest = trimmed.slice(slashIdx + 1).trim();
		if (ENDPOINT_ALIASES[prefix] && rest) {
			return { endpoint: ENDPOINT_ALIASES[prefix], model: rest };
		}
	}
	return { model: trimmed };
}

// ---------------------------------------------------------------- Local State Persistence

export type AuthMethod = "wam" | "browser" | "device_code";

export interface LokiCliConfig {
	endpoint: string;
	defaultModel: string;
	account?: string;
	authMethod?: AuthMethod;
	accessToken?: string;
	expiresAt?: number; // Unix seconds
}

export function getConfigPath(): string {
	if (process.env.LOKI_CLI_CONFIG) return process.env.LOKI_CLI_CONFIG;
	return join(homedir(), ".loki-cli", "config.json");
}

export function getMsalCachePath(): string {
	return join(dirname(getConfigPath()), "msal-cache.json");
}

export function getErrorLogPath(): string {
	return join(dirname(getConfigPath()), "errors.log");
}

export function loadCliConfig(): LokiCliConfig {
	const path = getConfigPath();
	const defaults: LokiCliConfig = {
		endpoint: DEFAULT_UPSTREAM,
		defaultModel: DEFAULT_MODEL,
	};
	if (!existsSync(path)) return defaults;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<LokiCliConfig>;
		return {
			endpoint: typeof parsed.endpoint === "string" && parsed.endpoint.trim()
				? parsed.endpoint.trim().replace(/\/+$/, "")
				: DEFAULT_UPSTREAM,
			defaultModel: typeof parsed.defaultModel === "string" && parsed.defaultModel.trim()
				? parsed.defaultModel.trim()
				: DEFAULT_MODEL,
			account: typeof parsed.account === "string" ? parsed.account : undefined,
			accessToken: typeof parsed.accessToken === "string" ? parsed.accessToken : undefined,
			expiresAt: typeof parsed.expiresAt === "number" ? parsed.expiresAt : undefined,
		};
	} catch {
		return defaults;
	}
}

export function saveCliConfig(patch: Partial<LokiCliConfig>): LokiCliConfig {
	const current = loadCliConfig();
	const next: LokiCliConfig = {
		...current,
		...patch,
	};
	const path = getConfigPath();
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
	return next;
}
