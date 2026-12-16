# loki_cli

Access Claude, GPT, and other models on Loki directly from your terminal using your corporate Microsoft 365 account. Supports live model discovery, cloud quota inspection, web search, and webpage content fetching—no local proxy server required.

## Prerequisites

- A corporate Microsoft 365 account with access to the Loki service.
- Git and **Node.js 22.6.0 or higher**.
- On Windows, sign-in uses Windows WAM SSO by default (required for tenants with Entra Token Protection). On macOS, Linux, or Windows environments where WAM is unavailable, sign-in automatically falls back to **Browser PKCE** or **Device Code Flow**.

> This tool is not an official Microsoft product. Installing it does not grant access to Loki; all requests are sent using your corporate identity and are subject to upstream service and organizational policies.

## Step 1: Install

Run in PowerShell:

```powershell
git clone https://github.com/idyllic84/loki_cli.git
cd loki_cli
npm install
npm run install:global
```

`npm run install:global` installs a standalone runtime copy to `~/.loki-cli/app` and registers the global `loki` command, keeping it decoupled from your cloned source directory.

## Step 2: Sign In to Loki

**Before first use, sign in:**

```powershell
loki login
loki whoami
```

If your Windows machine is already signed in to your corporate account, sign-in usually completes silently via WAM. To specify an account, open the account picker, or explicitly select a non-WAM flow:

```powershell
loki login --account user@example.com
loki login --picker
loki login --browser
loki login --device-code
```

`loki whoami` shows the active account, authentication method, remaining token lifetime, default endpoint, and default model.

## Step 3: Browse and Select Models

List currently available models:

```powershell
loki models
```

The list is fetched live from the active endpoint and includes model IDs, context windows, max output tokens, reference pricing, and supported reasoning levels.

Set a default model:

```powershell
loki model claude-opus-5
loki model df/claude-opus-5.5
```

Or pick a model for a single command with `-m` without changing your default:

```powershell
loki -m claude-opus-5 "Summarize the Raft consensus algorithm in three sentences"
loki -m gpt-61-sol "Write a quicksort implementation in TypeScript"
loki -m df/claude-opus-5.5 "Explain covariance and contravariance in TypeScript"
```

Model IDs evolve with the upstream service; check `loki models` for the current lineup.

## Step 4: Ask Questions and Process Files

### Direct Prompts

```powershell
loki "Explain the common causes of this error log"
```

### Adjust Reasoning Effort

```powershell
loki -m claude-opus-5.5 -t xhigh "Analyze this concurrency issue"
loki -t low "Rewrite this paragraph to be more concise"
```

Available levels: `off`, `low`, `medium`, `high`, `xhigh`, `max` (default: `high`). Pass `--show-thinking` to stream reasoning output to `stderr`.

### Read Files or Stdin

```powershell
# Use a single file directly as the prompt
loki -f .\prompt.md

# Attach one or more files alongside a question
loki -f .\src\cli.ts -f .\src\llm.ts "Review error handling across these two files"

# Pipe input from another command
git diff | loki "Write a concise commit message for this diff"
```

### Save Output to a File

Output goes to `stdout` by default; use `-o` to write to a file:

```powershell
loki -f .\prompt.md -o .\answer.md
loki --json -o .\answer.json "List three edge-case test scenarios"
```

## Other Common Commands

### Check Cloud Usage

```powershell
loki usage
loki usage -e df
```

Shows `ai_credits` consumed in the current billing period, estimated USD value, quota status, and reset time.

### Switch Endpoints

The default endpoint is **prod** (production) and typically does not need to be changed.

```powershell
loki endpoint
loki endpoint prod
loki endpoint msit
loki endpoint df
```

You can also override the endpoint for a single command with `-e prod`, `-e msit`, or `-e df`.

### Web Search and Webpage Reading

`search` and `browse` are separate commands and are never chained automatically:

```powershell
# Search for webpage titles, URLs, and dates
loki search "TypeScript release notes"
loki search -n 4 --lang en --region US "Microsoft Build announcements"

# Fetch readable text from a single URL (up to 20,000 characters)
loki browse https://www.typescriptlang.org/
loki browse --max-length 8000 -o .\page.md https://example.com
```

## Option Reference

| Option | Short | Default | Description |
|---|---|---|---|
| `--model <ep/id\|id>` | `-m` | `claude-opus-5` | Model or `<endpoint>/<model>` for this request |
| `--endpoint <ep>` | `-e` | `prod` | Override endpoint (`prod`, `msit`, `df`, or trusted `https://...` URL) |
| `--file <path>` | `-f` | None (repeatable) | Read a file as prompt or context |
| `--system <text>` | `-s` | None | Set a system prompt |
| `--system-file <path>` | | None | Read the system prompt from a file |
| `--thinking <level>` | `-t` | `high` | Reasoning effort: `off` \| `low` \| `medium` \| `high` \| `xhigh` \| `max` |
| `--show-thinking` | | Off | Print reasoning output to `stderr` |
| `--max-tokens <n>` | | Model limit | Cap maximum output tokens |
| `--no-stream` | | Off | Wait for the full response before printing |
| `--json` | `-j` | Off | Output structured JSON |
| `--output <path>` | `-o` | `stdout` | Write output to a file (`-o -` forces `stdout`) |
| `--usage` | `-u` | Off | Print token usage summary to `stderr` on completion |
| `--help` | `-h` | | Show help |

## Updating

From your cloned `loki_cli` directory:

```powershell
git pull --ff-only
npm install
npm run install:global
```

Running `git pull` alone does not update the standalone runtime copy in `~/.loki-cli/app`.

## Troubleshooting

### Not signed in or HTTP 401

Run `loki login` again. If multiple accounts are signed in on the machine, run `loki login --picker` and pick an account with Loki access.

### Model not found

Run `loki models` to check live model IDs on the current endpoint, or `loki models -e df` to inspect another endpoint.

### `loki` command not found

Confirm `npm run install:global` completed without errors, then open a new terminal window.

## Privacy & Uninstall

- Local settings, account info, and cached tokens are stored in `~/.loki-cli/config.json` (and `~/.loki-cli/msal-cache.json` for non-WAM refresh tokens). Do not share or commit these files.
- Failed requests record non-sensitive trace metadata (`request-id`, `x-correlationid`, `ms-cv`, `conversation-id`) in `~/.loki-cli/errors.log` (in addition to printing them in the error output).
- Do not include unauthorized data in prompts, attached files, search queries, or URLs.
- Never point a custom endpoint to an untrusted host, as it would receive your bearer token and request payload.
- Run `loki logout` to clear locally stored tokens.

To uninstall completely, run `npm uninstall -g loki_cli` and delete `~/.loki-cli`.
