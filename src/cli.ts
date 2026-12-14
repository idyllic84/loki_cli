/**
 * Main CLI entry point for `loki-cli`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fetchLokiCatalog, formatModelsTable, inferApiForModelId } from "./catalog.ts";
import {
	formatEndpointLabel,
	getConfigPath,
	loadCliConfig,
	parseModelSpec,
	resolveEndpointAlias,
	saveCliConfig,
} from "./config.ts";
import { callLokiLlm, type ThinkingEffort } from "./llm.ts";
import { fetchLokiQuota, formatLokiQuota } from "./quota.ts";
import { formatSearchResults, lokiWebBrowse, lokiWebSearch } from "./search.ts";
import {
	acquireWamToken,
	clearAuthCache,
	detectWindowsUpn,
	getValidToken,
	listCachedAccounts,
	type AuthPromptEvent,
	type WamMode,
} from "./wam.ts";

const VALID_THINKING_EFFORTS = new Set<string>(["off", "low", "medium", "high", "xhigh", "max"]);

export function printHelp(): void {
	console.log(`loki — Standalone Microsoft Entra (Loki LLM API) CLI

Usage:
  loki [options] [prompt...]              Send a prompt to the LLM (streaming by default)
  loki ask [options] [prompt...]          Explicit subcommand for sending a prompt

  loki login [options]                    Sign in with Microsoft Entra (WAM, browser PKCE, or device code)
    --account <upn>                       Hint a specific account UPN / email
    --picker                              Open the account selector
    --browser                             Sign in via system browser (PKCE, without WAM)
    --device-code                         Sign in via OAuth 2.0 device code flow
  loki logout                             Clear saved login token and refresh cache
  loki whoami                             Show current account, token status, endpoint, and model

  loki endpoint [prod|msit|df|<url>]      View or switch the default Loki endpoint
  loki model [model_id]                   View or set the default model
  loki models [-e <endpoint>] [--json]    Fetch and list live models from GET /models
  loki usage  [-e <endpoint>] [--json]    Query live cloud quota/usage from GET /quota
  loki search [options] <query...>        Search the web via Loki WebGrounding (/tools/web/mcp)
  loki browse [options] <url>             Fetch webpage text via Loki WebGrounding (/tools/web/mcp)

Options for prompt / ask:
  -m, --model <ep/id|id>   Model ID or <endpoint>/<model> (e.g. df/claude-opus-5.5, prod/claude-opus-5, gpt-61-sol)
  -e, --endpoint <ep>      Override endpoint for this call (prod | msit | df | https://...)
  -f, --file <path>        Read prompt or attach file context (can be specified multiple times)
  -s, --system <text>      System prompt text
      --system-file <path> Read system prompt from a file
  -t, --thinking <level>   Thinking effort: off | low | medium | high | xhigh | max (default: high)
      --show-thinking      Print reasoning / thinking blocks to stderr
      --max-tokens <n>     Maximum output tokens
      --no-stream          Disable streaming and print the complete response at once
  -j, --json               Output structured JSON response (includes text, thinking, usage)
  -o, --output <path>      Write output to a file instead of stdout (use "-" for stdout)
  -u, --usage              Print token usage summary to stderr after completion
  -h, --help               Show this help message

Options for search / browse:
  -n, --max-results <1-6>  Max search results for \`loki search\` (1-6, default: 6)
      --lang <code>        Two-letter language code for \`loki search\` (default: en)
      --region <code>      Two-letter region code for \`loki search\` (default: US)
      --max-length <n>     Max characters for \`loki browse\` (1-20000, default: 20000)
  -o, --output <path>      Write output to a file instead of stdout (use "-" for stdout)
`);
}

export interface ParsedCliArgs {
	command: "ask" | "login" | "logout" | "whoami" | "endpoint" | "model" | "models" | "usage" | "search" | "browse" | "help";
	positionals: string[];
	model?: string;
	endpoint?: string;
	files: string[];
	system?: string;
	systemFile?: string;
	thinking?: ThinkingEffort;
	showThinking: boolean;
	maxTokens?: number;
	stream: boolean;
	json: boolean;
	output?: string;
	showUsage: boolean;
	account?: string;
	picker: boolean;
	browser: boolean;
	deviceCode: boolean;
	maxResults?: number;
	language?: string;
	region?: string;
	maxLength?: number;
}

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
	const result: ParsedCliArgs = {
		command: "ask",
		positionals: [],
		files: [],
		showThinking: false,
		stream: true,
		json: false,
		showUsage: false,
		picker: false,
		browser: false,
		deviceCode: false,
	};

	const args = [...argv];
	const first = args[0];
	const subcommands = new Set([
		"ask",
		"login",
		"logout",
		"whoami",
		"endpoint",
		"model",
		"models",
		"usage",
		"quota",
		"search",
		"web",
		"browse",
		"help",
	]);

	if (first && subcommands.has(first.toLowerCase())) {
		const sub = args.shift()!.toLowerCase();
		result.command = (sub === "quota" ? "usage" : sub === "web" ? "search" : sub) as ParsedCliArgs["command"];
	}

	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "-h" || arg === "--help") {
			result.command = "help";
			continue;
		}
		if (arg === "-m" || arg === "--model") {
			result.model = args[++i];
			continue;
		}
		if (arg.startsWith("--model=")) {
			result.model = arg.slice("--model=".length);
			continue;
		}
		if (arg === "-e" || arg === "--endpoint") {
			result.endpoint = args[++i];
			continue;
		}
		if (arg.startsWith("--endpoint=")) {
			result.endpoint = arg.slice("--endpoint=".length);
			continue;
		}
		if (arg === "-f" || arg === "--file") {
			const f = args[++i];
			if (f) result.files.push(f);
			continue;
		}
		if (arg.startsWith("--file=")) {
			result.files.push(arg.slice("--file=".length));
			continue;
		}
		if (arg === "-s" || arg === "--system") {
			result.system = args[++i];
			continue;
		}
		if (arg.startsWith("--system=")) {
			result.system = arg.slice("--system=".length);
			continue;
		}
		if (arg === "--system-file") {
			result.systemFile = args[++i];
			continue;
		}
		if (arg.startsWith("--system-file=")) {
			result.systemFile = arg.slice("--system-file=".length);
			continue;
		}
		if (arg === "-t" || arg === "--thinking") {
			const lvl = (args[++i] || "").toLowerCase();
			if (!VALID_THINKING_EFFORTS.has(lvl)) {
				throw new Error(`Invalid --thinking level "${lvl}". Use off, low, medium, high, xhigh, or max.`);
			}
			result.thinking = lvl as ThinkingEffort;
			continue;
		}
		if (arg.startsWith("--thinking=")) {
			const lvl = arg.slice("--thinking=".length).toLowerCase();
			if (!VALID_THINKING_EFFORTS.has(lvl)) {
				throw new Error(`Invalid --thinking level "${lvl}". Use off, low, medium, high, xhigh, or max.`);
			}
			result.thinking = lvl as ThinkingEffort;
			continue;
		}
		if (arg === "--show-thinking") {
			result.showThinking = true;
			continue;
		}
		if (arg === "--max-tokens") {
			const n = Number.parseInt(args[++i] || "", 10);
			if (!Number.isFinite(n) || n <= 0) throw new Error("Invalid --max-tokens value");
			result.maxTokens = n;
			continue;
		}
		if (arg.startsWith("--max-tokens=")) {
			const n = Number.parseInt(arg.slice("--max-tokens=".length), 10);
			if (!Number.isFinite(n) || n <= 0) throw new Error("Invalid --max-tokens value");
			result.maxTokens = n;
			continue;
		}
		if (arg === "--no-stream") {
			result.stream = false;
			continue;
		}
		if (arg === "-j" || arg === "--json") {
			result.json = true;
			continue;
		}
		if (arg === "-o" || arg === "--output") {
			result.output = args[++i];
			continue;
		}
		if (arg.startsWith("--output=")) {
			result.output = arg.slice("--output=".length);
			continue;
		}
		if (arg === "-u" || arg === "--usage") {
			result.showUsage = true;
			continue;
		}
		if (arg === "--account") {
			result.account = args[++i];
			continue;
		}
		if (arg.startsWith("--account=")) {
			result.account = arg.slice("--account=".length);
			continue;
		}
		if (arg === "--picker") {
			result.picker = true;
			continue;
		}
		if (arg === "--browser") {
			result.browser = true;
			continue;
		}
		if (arg === "--device-code") {
			result.deviceCode = true;
			continue;
		}
		if (arg === "-n" || arg === "--max-results") {
			const n = Number.parseInt(args[++i] || "", 10);
			if (!Number.isFinite(n) || n < 1 || n > 6) throw new Error("--max-results must be between 1 and 6");
			result.maxResults = n;
			continue;
		}
		if (arg.startsWith("--max-results=")) {
			const n = Number.parseInt(arg.slice("--max-results=".length), 10);
			if (!Number.isFinite(n) || n < 1 || n > 6) throw new Error("--max-results must be between 1 and 6");
			result.maxResults = n;
			continue;
		}
		if (arg === "--lang" || arg === "--language") {
			result.language = args[++i];
			continue;
		}
		if (arg.startsWith("--lang=") || arg.startsWith("--language=")) {
			result.language = arg.slice(arg.indexOf("=") + 1);
			continue;
		}
		if (arg === "--region") {
			result.region = args[++i];
			continue;
		}
		if (arg.startsWith("--region=")) {
			result.region = arg.slice("--region=".length);
			continue;
		}
		if (arg === "--max-length") {
			const n = Number.parseInt(args[++i] || "", 10);
			if (!Number.isFinite(n) || n < 1 || n > 20_000) throw new Error("--max-length must be between 1 and 20000");
			result.maxLength = n;
			continue;
		}
		if (arg.startsWith("--max-length=")) {
			const n = Number.parseInt(arg.slice("--max-length=".length), 10);
			if (!Number.isFinite(n) || n < 1 || n > 20_000) throw new Error("--max-length must be between 1 and 20000");
			result.maxLength = n;
			continue;
		}
		if (arg === "--") {
			result.positionals.push(...args.slice(i + 1));
			break;
		}
		result.positionals.push(arg);
	}

	return result;
}

/**
 * Assemble the final user prompt from `--file`, `stdin`, and positional text arguments.
 */
export function buildUserPrompt(files: readonly string[], stdinText: string, positionals: readonly string[]): string {
	const fileContents: { path: string; content: string }[] = [];
	for (const f of files) {
		const abs = resolve(f);
		if (!existsSync(abs)) {
			throw new Error(`File not found: ${f}`);
		}
		fileContents.push({
			path: f,
			content: readFileSync(abs, "utf8"),
		});
	}

	const textPrompt = positionals.join(" ").trim();
	const trimmedStdin = stdinText.trim();

	// Case 1: Only a single file and no extra stdin or text -> use raw file content directly as prompt
	if (fileContents.length === 1 && !trimmedStdin && !textPrompt) {
		return fileContents[0]!.content.trim();
	}

	const blocks: string[] = [];
	for (const fc of fileContents) {
		blocks.push(`<file path="${fc.path}">\n${fc.content}\n</file>`);
	}
	if (trimmedStdin) {
		if (textPrompt || fileContents.length > 0) {
			blocks.push(`<stdin>\n${trimmedStdin}\n</stdin>`);
		} else {
			blocks.push(trimmedStdin);
		}
	}
	if (textPrompt) {
		blocks.push(textPrompt);
	}

	return blocks.join("\n\n").trim();
}

async function readStdinIfPiped(): Promise<string> {
	if (process.stdin.isTTY) return "";
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
	}
	return Buffer.concat(chunks).toString("utf8");
}

function isFileOutput(outputPath: string | undefined): outputPath is string {
	return Boolean(outputPath && outputPath.trim() && outputPath.trim() !== "-");
}

export function emitOutput(text: string, outputPath?: string): void {
	const out = text.endsWith("\n") ? text : `${text}\n`;
	if (isFileOutput(outputPath)) {
		const abs = resolve(outputPath);
		mkdirSync(dirname(abs), { recursive: true });
		writeFileSync(abs, out, "utf8");
		return;
	}
	process.stdout.write(out);
}

function formatAuthMethod(method?: string): string {
	if (method === "browser") return "Browser PKCE";
	if (method === "device_code") return "Device Code";
	if (method === "wam") return "Windows WAM";
	return process.platform === "win32" ? "Windows WAM (auto-fallback)" : "Browser PKCE / Device Code";
}

function logAuthPrompt(event: AuthPromptEvent): void {
	if (event.type === "fallback") {
		console.error(`[loki] ${event.from} sign-in unavailable (${event.reason}); falling back to ${event.to}...`);
	} else if (event.type === "browser_url") {
		console.error(`[loki] Opened browser for Microsoft Entra sign-in.`);
		console.error(`[loki] If needed, copy this URL into your corporate browser profile:\n${event.url}`);
	} else if (event.type === "device_code") {
		console.error(`\n[loki] ${event.message}\n`);
	}
}

async function handleLogin(parsed: ParsedCliArgs): Promise<void> {
	let mode: WamMode = "interactive";
	if (parsed.deviceCode) mode = "device_code";
	else if (parsed.browser) mode = "browser";
	else if (parsed.picker) mode = "interactive_only";

	const hint =
		parsed.account ||
		(mode === "interactive_only" || mode === "device_code"
			? undefined
			: (await listCachedAccounts())[0] || (await detectWindowsUpn()));
	const modeDesc =
		mode === "browser"
			? "system browser (PKCE)"
			: mode === "device_code"
				? "device code flow"
				: process.platform === "win32"
					? "Microsoft Entra (WAM with automatic fallback)"
					: "Microsoft Entra (browser PKCE / device code)";
	console.error(`Acquiring Microsoft Entra token via ${modeDesc}${hint ? ` (${hint})` : ""}...`);
	const tok = await acquireWamToken(mode, hint, { onPrompt: logAuthPrompt });
	const validMin = Math.max(1, Math.round((tok.expiresAt - Date.now() / 1000) / 60));
	console.log(`Logged in as: ${tok.account} via ${formatAuthMethod(tok.authMethod)} (valid ~${validMin}m)`);
	console.log(`Config saved: ${getConfigPath()}`);
}

async function handleLogout(): Promise<void> {
	clearAuthCache();
	console.log("Cleared saved access token and MSAL refresh cache.");
}

async function handleWhoami(): Promise<void> {
	const cfg = loadCliConfig();
	const nowSec = Math.floor(Date.now() / 1000);
	let tokenStatus = "no cached token (will refresh on next request)";
	if (cfg.accessToken && cfg.expiresAt) {
		const remMin = Math.round((cfg.expiresAt - nowSec) / 60);
		tokenStatus = remMin > 0 ? `valid (~${remMin}m remaining)` : "expired (will refresh automatically)";
	}
	const accounts = await listCachedAccounts();
	console.log(`Config file  : ${getConfigPath()}`);
	console.log(`Account      : ${cfg.account || accounts[0] || (await detectWindowsUpn()) || "not logged in"}`);
	console.log(`Auth method  : ${formatAuthMethod(cfg.authMethod)}`);
	console.log(`Token status : ${tokenStatus}`);
	console.log(`Endpoint     : ${formatEndpointLabel(cfg.endpoint)}`);
	console.log(`Default model: ${cfg.defaultModel}`);
}

async function handleEndpoint(parsed: ParsedCliArgs): Promise<void> {
	const cfg = loadCliConfig();
	const arg = parsed.positionals[0] || parsed.endpoint;
	if (!arg) {
		console.log(`Current endpoint: ${formatEndpointLabel(cfg.endpoint)}`);
		console.log(`Available aliases: prod, msit, df, or <https://...>`);
		return;
	}
	const nextUrl = resolveEndpointAlias(arg);
	saveCliConfig({ endpoint: nextUrl });
	console.log(`Switched default endpoint to: ${formatEndpointLabel(nextUrl)}`);
}

async function handleModel(parsed: ParsedCliArgs): Promise<void> {
	const cfg = loadCliConfig();
	const arg = parsed.positionals[0] || parsed.model;
	if (!arg) {
		console.log(`Current default model: ${cfg.defaultModel}`);
		return;
	}
	const spec = parseModelSpec(arg);
	const patch: Partial<typeof cfg> = { defaultModel: spec.model };
	if (spec.endpoint) patch.endpoint = spec.endpoint;
	const updated = saveCliConfig(patch);
	console.log(`Default model set to: ${updated.defaultModel}`);
	if (spec.endpoint) {
		console.log(`Default endpoint set to: ${formatEndpointLabel(updated.endpoint)}`);
	}
}

async function handleModels(parsed: ParsedCliArgs): Promise<void> {
	const cfg = loadCliConfig();
	const endpoint = parsed.endpoint ? resolveEndpointAlias(parsed.endpoint) : cfg.endpoint;
	const tok = await getValidToken();
	const models = await fetchLokiCatalog(tok.accessToken, endpoint);
	const body = parsed.json ? JSON.stringify({ endpoint, models }, null, 2) : formatModelsTable(models, endpoint);
	emitOutput(body, parsed.output);
}

async function handleUsage(parsed: ParsedCliArgs): Promise<void> {
	const cfg = loadCliConfig();
	const endpoint = parsed.endpoint ? resolveEndpointAlias(parsed.endpoint) : cfg.endpoint;
	const tok = await getValidToken();
	const snapshots = await fetchLokiQuota(tok.accessToken, endpoint);
	const body = parsed.json
		? JSON.stringify({ endpoint, quotaSnapshots: snapshots }, null, 2)
		: formatLokiQuota(snapshots, endpoint);
	emitOutput(body, parsed.output);
}

async function handleSearch(parsed: ParsedCliArgs): Promise<void> {
	const cfg = loadCliConfig();
	const endpoint = parsed.endpoint ? resolveEndpointAlias(parsed.endpoint) : cfg.endpoint;
	const query = parsed.positionals.join(" ").trim();
	if (!query) {
		throw new Error("Usage: loki search [-n <1-6>] [--lang <code>] [--region <code>] [-o <file>] <query...>");
	}
	const tok = await getValidToken();
	const items = await lokiWebSearch(tok.accessToken, query, {
		baseUrl: endpoint,
		maxResults: parsed.maxResults,
		language: parsed.language,
		region: parsed.region,
	});

	if (parsed.json) {
		emitOutput(JSON.stringify({ endpoint, query, results: items }, null, 2), parsed.output);
		return;
	}

	emitOutput(formatSearchResults(query, items), parsed.output);
}

async function handleBrowse(parsed: ParsedCliArgs): Promise<void> {
	const cfg = loadCliConfig();
	const endpoint = parsed.endpoint ? resolveEndpointAlias(parsed.endpoint) : cfg.endpoint;
	const pageUrl = (parsed.positionals[0] || "").trim();
	if (!pageUrl) {
		throw new Error("Usage: loki browse [--max-length <1-20000>] [-o <file>] <url>");
	}
	const tok = await getValidToken();
	const content = await lokiWebBrowse(tok.accessToken, pageUrl, {
		baseUrl: endpoint,
		maxLength: parsed.maxLength,
	});
	const body = parsed.json ? JSON.stringify({ endpoint, url: pageUrl, content }, null, 2) : content;
	emitOutput(body, parsed.output);
}

async function handleAsk(parsed: ParsedCliArgs): Promise<void> {
	const cfg = loadCliConfig();
	const stdinText = await readStdinIfPiped();
	let prompt = buildUserPrompt(parsed.files, stdinText, parsed.positionals);

	if (!prompt) {
		printHelp();
		process.exitCode = 1;
		return;
	}

	let systemPrompt = parsed.system;
	if (parsed.systemFile) {
		const sysPath = resolve(parsed.systemFile);
		if (!existsSync(sysPath)) throw new Error(`System prompt file not found: ${parsed.systemFile}`);
		const fileSys = readFileSync(sysPath, "utf8").trim();
		systemPrompt = systemPrompt ? `${fileSys}\n\n${systemPrompt}` : fileSys;
	}

	const spec = parseModelSpec(parsed.model || cfg.defaultModel);
	const endpoint = parsed.endpoint
		? resolveEndpointAlias(parsed.endpoint)
		: spec.endpoint || cfg.endpoint;
	const model = spec.model;
	const api = inferApiForModelId(model);

	const tok = await getValidToken();
	const toFile = isFileOutput(parsed.output);
	const streamToStdout = !toFile && !parsed.json && parsed.stream;
	const stream = parsed.json ? false : parsed.stream;

	let printedThinkingHeader = false;
	let printedThinkingEnd = false;

	const result = await callLokiLlm({
		token: tok.accessToken,
		endpoint,
		model,
		api,
		prompt,
		systemPrompt,
		thinking: parsed.thinking,
		maxTokens: parsed.maxTokens,
		stream,
		onThinkingDelta: (delta) => {
			if (!parsed.showThinking || parsed.json) return;
			if (!printedThinkingHeader) {
				printedThinkingHeader = true;
				process.stderr.write("\x1b[2m[Thinking]\n");
			}
			process.stderr.write(delta);
		},
		onTextDelta: (delta) => {
			if (parsed.json) return;
			if (printedThinkingHeader && !printedThinkingEnd) {
				printedThinkingEnd = true;
				process.stderr.write("\n[/Thinking]\x1b[0m\n\n");
			}
			if (streamToStdout) {
				process.stdout.write(delta);
			}
		},
	});

	if (printedThinkingHeader && !printedThinkingEnd) {
		process.stderr.write("\n[/Thinking]\x1b[0m\n\n");
	}

	if (parsed.json) {
		emitOutput(JSON.stringify(result, null, 2), parsed.output);
	} else if (toFile) {
		emitOutput(result.text, parsed.output);
	} else {
		if (!streamToStdout) {
			process.stdout.write(result.text);
		}
		if (!result.text.endsWith("\n")) {
			process.stdout.write("\n");
		}
	}

	if (parsed.showUsage) {
		const u = result.usage;
		process.stderr.write(
			`\n[usage] model=${result.model} (${result.api}) | in=${u.inputTokens} out=${u.outputTokens} cache_read=${u.cacheReadTokens} cache_write=${u.cacheWriteTokens}\n`,
		);
	}
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
	const parsed = parseCliArgs(argv);
	switch (parsed.command) {
		case "help":
			printHelp();
			return;
		case "login":
			await handleLogin(parsed);
			return;
		case "logout":
			await handleLogout();
			return;
		case "whoami":
			await handleWhoami();
			return;
		case "endpoint":
			await handleEndpoint(parsed);
			return;
		case "model":
			await handleModel(parsed);
			return;
		case "models":
			await handleModels(parsed);
			return;
		case "usage":
			await handleUsage(parsed);
			return;
		case "search":
			await handleSearch(parsed);
			return;
		case "browse":
			await handleBrowse(parsed);
			return;
		case "ask":
			await handleAsk(parsed);
			return;
	}
}

if (import.meta.main) {
	main().catch((err) => {
		console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	});
}
