import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildUserPrompt, emitOutput, parseCliArgs } from "../src/cli.ts";
import { DF_UPSTREAM, MSIT_UPSTREAM, PROD_UPSTREAM, parseModelSpec, resolveEndpointAlias } from "../src/config.ts";
import { buildAnthropicPayload, buildOpenAIResponsesPayload, callLokiLlm } from "../src/llm.ts";
import { formatSearchResults, lokiWebBrowse, lokiWebSearch } from "../src/search.ts";

test("parseModelSpec supports <endpoint>/<model> and bare <model>", () => {
	assert.deepEqual(parseModelSpec("df/claude-opus-5.5"), {
		endpoint: DF_UPSTREAM,
		model: "claude-opus-5.5",
	});
	assert.deepEqual(parseModelSpec("prod/claude-opus-5"), {
		endpoint: PROD_UPSTREAM,
		model: "claude-opus-5",
	});
	assert.deepEqual(parseModelSpec("msit/gpt-61-sol"), {
		endpoint: MSIT_UPSTREAM,
		model: "gpt-61-sol",
	});
	assert.deepEqual(parseModelSpec("claude-sonnet-5.5"), {
		model: "claude-sonnet-5.5",
	});
});

test("resolveEndpointAlias resolves prod, msit, df, and custom URLs", () => {
	assert.equal(resolveEndpointAlias("prod"), PROD_UPSTREAM);
	assert.equal(resolveEndpointAlias("msit"), MSIT_UPSTREAM);
	assert.equal(resolveEndpointAlias("df"), DF_UPSTREAM);
	assert.equal(resolveEndpointAlias("https://custom.example.com/llmapi/"), "https://custom.example.com/llmapi");
	assert.throws(() => resolveEndpointAlias("unknown-env"), /Invalid endpoint/);
});

test("parseCliArgs parses subcommands, flags, files, and positionals", () => {
	const ask = parseCliArgs(["-m", "df/claude-opus-5.5", "-f", "a.txt", "-t", "xhigh", "--show-thinking", "hello", "world"]);
	assert.equal(ask.command, "ask");
	assert.equal(ask.model, "df/claude-opus-5.5");
	assert.deepEqual(ask.files, ["a.txt"]);
	assert.equal(ask.thinking, "xhigh");
	assert.equal(ask.showThinking, true);
	assert.deepEqual(ask.positionals, ["hello", "world"]);

	const usage = parseCliArgs(["usage", "-e", "df", "--json"]);
	assert.equal(usage.command, "usage");
	assert.equal(usage.endpoint, "df");
	assert.equal(usage.json, true);

	const search = parseCliArgs(["search", "-n", "4", "--lang", "zh", "--region", "CN", "TypeScript", "5.8"]);
	assert.equal(search.command, "search");
	assert.equal(search.maxResults, 4);
	assert.equal(search.language, "zh");
	assert.equal(search.region, "CN");
	assert.deepEqual(search.positionals, ["TypeScript", "5.8"]);

	const browse = parseCliArgs(["browse", "--max-length", "5000", "https://example.com"]);
	assert.equal(browse.command, "browse");
	assert.equal(browse.maxLength, 5000);
	assert.deepEqual(browse.positionals, ["https://example.com"]);
});

test("buildUserPrompt handles single file as direct prompt vs file context + question", () => {
	const dir = mkdtempSync(join(tmpdir(), "loki-cli-test-"));
	try {
		const f1 = join(dir, "prompt.txt");
		writeFileSync(f1, "Direct prompt from file\n", "utf8");
		assert.equal(buildUserPrompt([f1], "", []), "Direct prompt from file");

		const combined = buildUserPrompt([f1], "piped input", ["Explain this"]);
		assert.match(combined, /<file path="/);
		assert.match(combined, /Direct prompt from file/);
		assert.match(combined, /<stdin>\npiped input\n<\/stdin>/);
		assert.ok(combined.endsWith("Explain this"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("buildAnthropicPayload and buildOpenAIResponsesPayload normalize thinking and 5.5 models", () => {
	const opus55Off = buildAnthropicPayload({
		token: "t",
		model: "claude-opus-5.5",
		prompt: "hi",
		thinking: "off",
	});
	// 5.5 models clamp off -> adaptive low because Loki rejects disabled on 5.5
	assert.deepEqual(opus55Off.thinking, { type: "adaptive", display: "summarized" });
	assert.deepEqual(opus55Off.output_config, { effort: "low" });

	const opus5Off = buildAnthropicPayload({
		token: "t",
		model: "claude-opus-5",
		prompt: "hi",
		thinking: "off",
	});
	assert.deepEqual(opus5Off.thinking, { type: "disabled" });

	const gptPayload = buildOpenAIResponsesPayload({
		token: "t",
		model: "gpt-61-sol",
		prompt: "hi",
		systemPrompt: "sys",
		thinking: "high",
	});
	assert.equal(gptPayload.model, "gpt-61-sol");
	assert.equal(gptPayload.instructions, "sys");
	assert.deepEqual(gptPayload.reasoning, { effort: "high", summary: "auto" });
});

test("callLokiLlm streams Anthropic /v1/messages SSE and OpenAI /responses SSE", async (t) => {
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		const headers = init.headers as Record<string, string>;
		assert.equal(headers["X-ClientType"], "Copilot");
		assert.equal(headers["X-ClientFeature"], "LlmApiProxy");
		assert.ok(headers["X-ConversationId"]);

		if (String(url).endsWith("/v1/messages")) {
			const sse = [
				`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 12, output_tokens: 0 } } })}\n\n`,
				`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "thinking_delta", thinking: "step1" } })}\n\n`,
				`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "ANTHROPIC_OK" } })}\n\n`,
				`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 5 } })}\n\n`,
			].join("");
			return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
		}

		const sse = [
			`data: ${JSON.stringify({ type: "response.reasoning_summary_text.delta", delta: "gpt_think" })}\n\n`,
			`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "OPENAI_OK" })}\n\n`,
			`data: ${JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 20, output_tokens: 8 } } })}\n\n`,
		].join("");
		return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
	});

	const claudeRes = await callLokiLlm({
		token: "TEST_TOKEN",
		endpoint: DF_UPSTREAM,
		model: "claude-opus-5.5",
		prompt: "hello",
	});
	assert.equal(claudeRes.text, "ANTHROPIC_OK");
	assert.equal(claudeRes.thinking, "step1");
	assert.equal(claudeRes.usage.inputTokens, 12);
	assert.equal(claudeRes.usage.outputTokens, 5);

	const gptRes = await callLokiLlm({
		token: "TEST_TOKEN",
		endpoint: PROD_UPSTREAM,
		model: "gpt-61-sol",
		prompt: "hello",
	});
	assert.equal(gptRes.text, "OPENAI_OK");
	assert.equal(gptRes.thinking, "gpt_think");
	assert.equal(gptRes.usage.inputTokens, 20);
	assert.equal(gptRes.usage.outputTokens, 8);
});

test("lokiWebSearch and lokiWebBrowse call /tools/web/mcp JSON-RPC endpoint", async (t) => {
	const calls: Array<{ url: string; body: any }> = [];
	t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		const body = JSON.parse(String(init.body));
		calls.push({ url: String(url), body });
		if (body.params.name === "web") {
			return new Response(
				JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					result: {
						content: [
							{
								type: "text",
								text: JSON.stringify([
									{
										url: "https://example.com/ts",
										title: "TypeScript 5.8",
										date: "2026-11-01T00:00:00Z",
									},
								]),
							},
						],
					},
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
		}
		return new Response(
			JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				result: {
					content: [{ type: "text", text: "Example page body text" }],
				},
			}),
			{ status: 200, headers: { "Content-Type": "application/json" } },
		);
	});

	const results = await lokiWebSearch("TEST_TOKEN", "TypeScript 5.8", {
		baseUrl: PROD_UPSTREAM,
		maxResults: 3,
		language: "en",
		region: "US",
	});
	assert.equal(calls[0]?.url, `${PROD_UPSTREAM}/tools/web/mcp`);
	assert.equal(calls[0]?.body.params.name, "web");
	assert.equal(results.length, 1);
	assert.equal(results[0]?.title, "TypeScript 5.8");

	const page = await lokiWebBrowse("TEST_TOKEN", "https://example.com/ts", {
		baseUrl: PROD_UPSTREAM,
		maxLength: 4000,
	});
	assert.equal(calls[1]?.body.params.name, "browse");
	assert.equal(page, "Example page body text");

	const formatted = formatSearchResults("TypeScript 5.8", results);
	assert.match(formatted, /1\. TypeScript 5\.8 \(2026-11-01\)/);
	assert.match(formatted, /https:\/\/example\.com\/ts/);
});

test("emitOutput writes to stdout by default (or '-') and writes to file when -o <path> is given", () => {
	const dir = mkdtempSync(join(tmpdir(), "loki-cli-out-"));
	try {
		const outFile = join(dir, "nested", "result.txt");
		emitOutput("saved output", outFile);
		assert.equal(readFileSync(outFile, "utf8"), "saved output\n");

		const chunks: string[] = [];
		const origWrite = process.stdout.write;
		process.stdout.write = ((chunk: any) => {
			chunks.push(String(chunk));
			return true;
		}) as any;
		try {
			emitOutput("stdout default");
			emitOutput("stdout dash", "-");
		} finally {
			process.stdout.write = origWrite;
		}
		assert.deepEqual(chunks, ["stdout default\n", "stdout dash\n"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
