# loki_cli

独立的 **Microsoft Entra (Loki LLM API) 命令行工具**。

通过 Windows WAM Broker (`@azure/msal-node` + `@azure/msal-node-extensions`) 直接获取 M365 Entra 令牌并请求 Loki LLM API，零守护进程、无外部框架依赖。同时支持 **Claude (`/v1/messages`)** 与 **OpenAI (`/responses`)** 两大模型家族，以及实时模型目录、云端配额查询、基础网页搜索与网页正文抓取。

---

## 一、主要功能

- **Windows WAM SSO 静默/交互登录**：本机已登录公司 M365 账号时直接静默获取并自动刷新 Token，全程无控制台弹窗（`windowsHide: true`）。
- **多环境切换与复合模型语法**：支持 `prod`、`msit`、`df` 三个环境别名及自定义 HTTPS 地址；支持 `-m df/claude-opus-5.5`、`-m prod/gpt-61-sol` 等 `<endpoint>/<model>` 复合调用语法。
- **实时模型目录（`loki models`）**：从 `<endpoint>/models` 实时拉取可用模型、上下文窗口、最大输出 Token、推理档位与计费单价。
- **实时云端配额（`loki usage`）**：从 `<endpoint>/quota` 实时查询当前计费周期已消耗的 `ai_credits`、折算金额与重置时间。
- **基础网页搜索与正文抓取（`loki search` / `loki browse`）**：直接调用 `<endpoint>/tools/web/mcp` 的 `web`（搜索标题、链接、日期）与 `browse`（抓取指定 URL 的 Markdown 正文）基础能力。
- **灵活的输入与输出**：支持命令行文本、单文件/多文件输入（`-f`）、标准输入管道（`stdin`），输出默认到 `stdout` 并支持通过 `-o <path>` 重定向到文件。

---

## 二、安装与初始化

### 1. 环境要求

- **操作系统**：Windows（依赖 Windows WAM Broker 进行 Entra SSO 认证）
- **Node.js**：`>= 22.6.0`（支持原生 `--experimental-strip-types`）
- **M365 登录态**：本机已登录企业 M365 账号

### 2. 下载与安装

```powershell
git clone https://github.com/idyllic84/loki_cli.git
cd loki_cli
npm install
npm run install:global   # 将独立运行副本安装到 ~/.loki-cli/app 并注册全局 `loki` 命令（与开发目录隔离）
```

### 3. 登录与验证

```powershell
loki login               # 默认使用 WAM 静默 SSO 登录
loki whoami              # 查看当前账号、Token 状态、默认环境与默认模型
```

---

## 三、使用指南

### 1. 命令总览

```text
loki [options] [prompt...]              # 默认主命令：向 LLM 发送请求（默认流式输出到 stdout）
loki ask [options] [prompt...]          # 显式子命令形式

loki login [--account <upn> | --picker] # M365 Entra WAM 登录（默认静默 SSO）
loki logout                             # 清除本地缓存的访问令牌
loki whoami                             # 查看当前账号、令牌剩余有效期、默认 Endpoint 与模型

loki endpoint [prod|msit|df|<url>]      # 查看或切换默认 Endpoint
loki model [ep/model_id | model_id]     # 查看或设置默认模型（可带 endpoint 前缀）
loki models [-e <endpoint>] [--json]    # 实时从 GET /models 获取并展示可用模型列表
loki usage  [-e <endpoint>] [--json]    # 实时从 GET /quota 查询云端配额与消费详情
loki search [options] <query...>        # 调用 Loki WebGrounding (web) 搜索网页标题与链接
loki browse [options] <url>             # 调用 Loki WebGrounding (browse) 抓取指定 URL 的网页正文
```

### 2. 调用 LLM

```powershell
# 直接使用 <endpoint>/<model> 复合语法调用
loki -m df/claude-opus-5.5 "用三句话总结 Raft 协议"
loki -m prod/claude-opus-5 "解释一下 TypeScript 的协变与逆变"
loki -m prod/gpt-61-sol "写一个快速排序"

# 单文件直接作为 Prompt
loki -m claude-opus-5 -f .\prompt.md

# 多个文件作为上下文 + 提问文本
loki -m df/claude-opus-5.5 -f .\src\cli.ts -f .\src\llm.ts "检查这两个文件是否有异常处理遗漏"

# 管道输入 (stdin) + 输出保存到文件 (-o)
git diff | loki -m claude-sonnet-5.5 -o commit-msg.txt "根据 diff 编写一条简洁的 commit message"
```

#### Prompt / Ask 常用参数

| 参数 | 简写 | 默认值 | 说明 |
|---|---|---|---|
| `--model <ep/id\|id>` | `-m` | `claude-opus-5` | 模型名，或 `<prod\|msit\|df>/<model_id>` |
| `--endpoint <ep>` | `-e` | `prod` | 临时覆盖本次请求的 Endpoint (`prod` \| `msit` \| `df` \| `https://...`) |
| `--file <path>` | `-f` | 无（可多次） | 读取文件作为 Prompt 或附加文件上下文 |
| `--system <text>` | `-s` | 无 | 指定 System Prompt |
| `--system-file <path>` | | 无 | 从文件读取 System Prompt |
| `--thinking <level>` | `-t` | `high` | 推理强度：`off` \| `low` \| `medium` \| `high` \| `xhigh` \| `max` |
| `--show-thinking` | | `false` | 在 `stderr` 打印模型的思维链过程 |
| `--max-tokens <n>` | | 模型上限 | 最大输出 Token 数 |
| `--no-stream` | | `false` | 禁用流式输出，等待完整结果一次性返回 |
| `--json` | `-j` | `false` | 输出结构化 JSON（含 `text`、`thinking`、`usage`） |
| `--output <path>` | `-o` | `stdout` | 默认输出到 `stdout`；指定文件路径则写入文件（`-o -` 表示 `stdout`） |
| `--usage` | `-u` | `false` | 完成后在 `stderr` 打印本次调用的 Token 消耗统计 |

### 3. 模型列表、配额查询与网页搜索/抓取

```powershell
# 查看实时模型列表与云端配额
loki models
loki models -e df
loki usage
loki usage -e df --json

# 基础网页搜索（返回标题、URL、日期）
loki search "TypeScript 5.8 release notes"
loki search -n 4 --lang zh --region CN -o search.json --json "微软 Build 大会"

# 基础网页正文抓取（返回指定 URL 的完整 Markdown 文本，最高 20000 字符）
loki browse https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-8.html
loki browse --max-length 8000 -o page.md https://example.com
```

---

## 四、测试

```powershell
npm test
```
