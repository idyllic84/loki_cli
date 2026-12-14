/**
 * Microsoft Entra token acquisition for `loki-cli`.
 *
 * Authentication order: Windows WAM Broker -> Browser Loopback PKCE -> Device Code Flow.
 */

import { execFile, spawn } from "node:child_process";
import { existsSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
	AUTHORITY,
	CLIENT_ID,
	LOKI_RESOURCE,
	type AuthMethod,
	getMsalCachePath,
	loadCliConfig,
	saveCliConfig,
} from "./config.ts";

const execFileAsync = promisify(execFile);
const HELPER = join(dirname(fileURLToPath(import.meta.url)), "wam-helper.mjs");
const EVENT_PREFIX = "__LOKI_AUTH_EVENT__";

export type WamMode = "silent" | "interactive" | "interactive_only" | "browser" | "device_code";

export type AuthPromptEvent =
	| { type: "browser_url"; url: string }
	| { type: "device_code"; verificationUri: string; userCode: string; message: string }
	| { type: "fallback"; from: string; to: string; reason: string };

export interface WamToken {
	accessToken: string;
	/** Unix seconds. */
	expiresAt: number;
	account: string;
	authMethod?: AuthMethod;
}

export interface AcquireTokenOptions {
	signal?: AbortSignal;
	onPrompt?: (event: AuthPromptEvent) => void;
}

const REFRESH_SKEW_SEC = 5 * 60;

function runHelper(
	args: readonly string[],
	timeoutMs: number,
	preferredMethod: AuthMethod | undefined,
	options?: AcquireTokenOptions,
): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, [HELPER, ...args], {
			windowsHide: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				...process.env,
				LOKI_CLIENT_ID: CLIENT_ID,
				LOKI_RESOURCE: LOKI_RESOURCE,
				LOKI_AUTHORITY: AUTHORITY,
				LOKI_MSAL_CACHE_PATH: getMsalCachePath(),
				...(preferredMethod ? { LOKI_PREFERRED_METHOD: preferredMethod } : {}),
			},
		});

		let stdout = "";
		let stderr = "";
		let stderrBuf = "";
		let settled = false;

		const done = (err: Error | null, value?: Record<string, unknown>) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			options?.signal?.removeEventListener("abort", onAbort);
			if (err) reject(err);
			else resolve(value!);
		};

		const onAbort = () => {
			child.kill();
			done(new Error("Authentication aborted."));
		};
		if (options?.signal?.aborted) {
			child.kill();
			done(new Error("Authentication aborted."));
			return;
		}
		options?.signal?.addEventListener("abort", onAbort, { once: true });

		const timer = setTimeout(() => {
			child.kill();
			done(new Error("Authentication timed out."));
		}, timeoutMs);
		timer.unref?.();

		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			stderrBuf += text;
			const lines = stderrBuf.split(/\r?\n/);
			stderrBuf = lines.pop() ?? "";
			for (const line of lines) {
				if (line.startsWith(EVENT_PREFIX)) {
					try {
						const ev = JSON.parse(line.slice(EVENT_PREFIX.length)) as AuthPromptEvent;
						options?.onPrompt?.(ev);
					} catch {}
				} else if (line) {
					stderr += `${line}\n`;
				}
			}
		});
		child.on("error", (err) => done(err));
		child.on("close", () => {
			if (stderrBuf.startsWith(EVENT_PREFIX)) {
				try {
					options?.onPrompt?.(JSON.parse(stderrBuf.slice(EVENT_PREFIX.length)) as AuthPromptEvent);
				} catch {}
			} else if (stderrBuf) {
				stderr += stderrBuf;
			}
			const lastLine = stdout.trim().split(/\r?\n/).pop()?.trim();
			if (!lastLine) {
				done(new Error(`Empty output from the auth helper. ${stderr}`.trim()));
				return;
			}
			try {
				done(null, JSON.parse(lastLine) as Record<string, unknown>);
			} catch {
				done(new Error(`Invalid JSON output from the auth helper. ${stderr}`.trim()));
			}
		});
	});
}

let inMemoryToken: WamToken | null = null;

function parseAuthMethod(value: unknown): AuthMethod | undefined {
	if (value === "wam" || value === "browser" || value === "device_code") return value;
	return undefined;
}

export async function acquireWamToken(
	mode: WamMode,
	loginHint?: string,
	signalOrOptions?: AbortSignal | AcquireTokenOptions,
): Promise<WamToken> {
	const options: AcquireTokenOptions =
		signalOrOptions && "aborted" in signalOrOptions ? { signal: signalOrOptions } : signalOrOptions || {};

	const nowSec = Math.floor(Date.now() / 1000);
	if (
		mode === "silent" &&
		inMemoryToken &&
		nowSec + REFRESH_SKEW_SEC < inMemoryToken.expiresAt &&
		(!loginHint || inMemoryToken.account.toLowerCase() === loginHint.toLowerCase())
	) {
		return inMemoryToken;
	}

	const cfg = loadCliConfig();
	const effectiveHint =
		mode === "interactive_only" ? undefined : loginHint || cfg.account || (await detectWindowsUpn(options.signal));

	if (
		mode === "silent" &&
		cfg.accessToken &&
		cfg.expiresAt &&
		nowSec + REFRESH_SKEW_SEC < cfg.expiresAt &&
		(!effectiveHint || (cfg.account && cfg.account.toLowerCase() === effectiveHint.toLowerCase()))
	) {
		inMemoryToken = {
			accessToken: cfg.accessToken,
			expiresAt: cfg.expiresAt,
			account: cfg.account || effectiveHint || "m365-user",
			authMethod: cfg.authMethod,
		};
		return inMemoryToken;
	}

	const timeoutMs = mode === "silent" ? 25_000 : mode === "device_code" ? 300_000 : 180_000;
	const parsed = await runHelper([mode, effectiveHint || ""], timeoutMs, cfg.authMethod, options);
	const accessToken = parsed.access_token;
	const expiresAt = parsed.exp;
	if (typeof parsed.error === "string" || typeof accessToken !== "string" || typeof expiresAt !== "number") {
		throw new Error(typeof parsed.error === "string" ? parsed.error : "Invalid response from the auth helper");
	}

	const account = typeof parsed.account === "string" ? parsed.account : effectiveHint || "m365-user";
	const authMethod = parseAuthMethod(parsed.auth_method) || cfg.authMethod;
	inMemoryToken = { accessToken, expiresAt, account, authMethod };
	saveCliConfig({ account, authMethod, accessToken, expiresAt });
	return inMemoryToken;
}

/** Resolve a valid bearer token (silent refresh if expired). */
export async function getValidToken(signal?: AbortSignal): Promise<WamToken> {
	if (process.env.LOKI_TOKEN?.trim()) {
		return {
			accessToken: process.env.LOKI_TOKEN.trim(),
			expiresAt: Math.floor(Date.now() / 1000) + 3600,
			account: "env:LOKI_TOKEN",
		};
	}
	return acquireWamToken("silent", undefined, signal);
}

export function clearAuthCache(): void {
	inMemoryToken = null;
	saveCliConfig({ accessToken: undefined, expiresAt: undefined, authMethod: undefined });
	const cachePath = getMsalCachePath();
	if (existsSync(cachePath)) {
		try {
			unlinkSync(cachePath);
		} catch {}
	}
}

export async function listCachedAccounts(signal?: AbortSignal): Promise<string[]> {
	try {
		const parsed = await runHelper(["accounts", ""], 15_000, undefined, { signal });
		return Array.isArray(parsed.accounts) ? (parsed.accounts as string[]) : [];
	} catch {
		return [];
	}
}

export async function detectWindowsUpn(signal?: AbortSignal): Promise<string | undefined> {
	if (process.env.LOKI_LOGIN_HINT) return process.env.LOKI_LOGIN_HINT.trim();
	if (process.platform !== "win32") return undefined;
	const whoami = join(process.env.SystemRoot || "C:\\Windows", "System32", "whoami.exe");
	try {
		const { stdout } = await execFileAsync(whoami, ["/upn"], { windowsHide: true, timeout: 5_000, signal });
		const upn = stdout.trim();
		if (upn.includes("@")) return upn;
	} catch {
		// Not domain-joined, or whoami unavailable.
	}
	return undefined;
}
