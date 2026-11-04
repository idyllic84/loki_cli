/**
 * Windows WAM (Web Account Manager) token acquisition for `loki-cli`.
 */

import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { AUTHORITY, CLIENT_ID, LOKI_RESOURCE, loadCliConfig, saveCliConfig } from "./config.ts";

const execFileAsync = promisify(execFile);
const HELPER = join(dirname(fileURLToPath(import.meta.url)), "wam-helper.mjs");

export type WamMode = "silent" | "interactive" | "interactive_only";

export interface WamToken {
	accessToken: string;
	/** Unix seconds. */
	expiresAt: number;
	account: string;
}

const REFRESH_SKEW_SEC = 5 * 60;

async function runHelper(
	args: readonly string[],
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	if (process.platform !== "win32") throw new Error("Microsoft Entra sign-in requires Windows (WAM broker).");

	let stdout: string;
	let stderr: string;
	try {
		({ stdout, stderr } = await execFileAsync(process.execPath, [HELPER, ...args], {
			windowsHide: true,
			timeout: timeoutMs,
			signal,
			env: {
				...process.env,
				LOKI_CLIENT_ID: CLIENT_ID,
				LOKI_RESOURCE: LOKI_RESOURCE,
				LOKI_AUTHORITY: AUTHORITY,
			},
		}));
	} catch (error) {
		const out = (error as { stdout?: string }).stdout;
		if (!out?.trim()) throw error;
		stdout = out;
		stderr = (error as { stderr?: string }).stderr ?? "";
	}

	const lastLine = stdout.trim().split(/\r?\n/).pop()?.trim();
	if (!lastLine) throw new Error(`Empty output from the WAM helper. stderr: ${stderr}`);
	return JSON.parse(lastLine) as Record<string, unknown>;
}

let inMemoryToken: WamToken | null = null;

export async function acquireWamToken(mode: WamMode, loginHint?: string, signal?: AbortSignal): Promise<WamToken> {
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
	const effectiveHint = loginHint || cfg.account || (await detectWindowsUpn(signal));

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
		};
		return inMemoryToken;
	}

	const parsed = await runHelper([mode, effectiveHint || ""], mode === "silent" ? 25_000 : 120_000, signal);
	const accessToken = parsed.access_token;
	const expiresAt = parsed.exp;
	if (typeof parsed.error === "string" || typeof accessToken !== "string" || typeof expiresAt !== "number") {
		throw new Error(typeof parsed.error === "string" ? parsed.error : "Invalid response from the WAM helper");
	}

	const account = typeof parsed.account === "string" ? parsed.account : effectiveHint || "m365-user";
	inMemoryToken = { accessToken, expiresAt, account };
	saveCliConfig({ account, accessToken, expiresAt });
	return inMemoryToken;
}

/** Resolve a valid bearer token (silent WAM refresh if expired). */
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

export async function listCachedAccounts(signal?: AbortSignal): Promise<string[]> {
	try {
		const parsed = await runHelper(["accounts", ""], 15_000, signal);
		return Array.isArray(parsed.accounts) ? (parsed.accounts as string[]) : [];
	} catch {
		return [];
	}
}

export async function detectWindowsUpn(signal?: AbortSignal): Promise<string | undefined> {
	if (process.env.LOKI_LOGIN_HINT) return process.env.LOKI_LOGIN_HINT.trim();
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
