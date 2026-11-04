#!/usr/bin/env node
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const entry = join(root, "src", "cli.ts");

const child = spawn(
	process.execPath,
	["--no-warnings", "--experimental-strip-types", entry, ...process.argv.slice(2)],
	{
		stdio: "inherit",
		windowsHide: true,
	},
);

child.on("exit", (code) => {
	process.exit(code ?? 0);
});
