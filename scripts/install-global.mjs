#!/usr/bin/env node
/**
 * Install a standalone copy of `loki-cli` into `~/.loki-cli/app` and link that
 * isolated installation globally via `npm link`, so the global `loki` command
 * does not point at the development working tree.
 */

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const targetDir = process.env.LOKI_CLI_INSTALL_DIR || join(homedir(), ".loki-cli", "app");

console.log(`Installing standalone loki-cli to: ${targetDir}`);

if (existsSync(targetDir)) {
	rmSync(targetDir, { recursive: true, force: true });
}
mkdirSync(targetDir, { recursive: true });

for (const item of ["bin", "src", "package.json", "README.md"]) {
	const srcPath = join(repoRoot, item);
	if (existsSync(srcPath)) {
		cpSync(srcPath, join(targetDir, item), { recursive: true });
	}
}

const nmSrc = join(repoRoot, "node_modules");
if (existsSync(nmSrc)) {
	cpSync(nmSrc, join(targetDir, "node_modules"), { recursive: true });
}

const res = spawnSync(
	process.execPath,
	[
		join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
		"link",
		"--force",
		"--ignore-scripts",
		"--no-audit",
		"--no-fund",
	],
	{
		cwd: targetDir,
		stdio: "inherit",
		windowsHide: true,
	},
);

if (res.status !== 0) {
	process.exit(res.status || 1);
}

console.log(`Global 'loki' command is now linked to standalone directory: ${targetDir}`);
