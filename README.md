# loki_cli

在 Windows 终端中直接使用企业 Microsoft 365 身份访问 Loki 上的 Claude、GPT 等模型，同时支持模型列表查询、云端用量查询、网页搜索和网页正文抓取。无需单独启动代理服务。

## 使用前准备

- Windows 电脑，已登录企业 Microsoft 365 账号。
- 账号具备 Loki 服务访问权限。
- 已安装 Git，以及 **Node.js 22.6.0 或更高版本**。

> 本工具不是微软的官方产品。安装不会授予 Loki 访问权限；所有调用以你的企业身份发送，用量和数据处理受上游服务及组织政策约束。

## 第一步：安装

在 PowerShell 中执行：

```powershell
git clone https://github.com/idyllic84/loki_cli.git
cd loki_cli
npm install
npm run install:global
```

`npm run install:global` 会将独立运行副本安装到 `~/.loki-cli/app`，并注册全局 `loki` 命令，不会把全局命令直接指向下载的源码目录。

## 第二步：先登录 Loki

**首次使用前先执行：**

```powershell
loki login
loki whoami
```

本机已登录企业账号时，通常可静默完成登录。需要指定账号或打开 Windows 账号选择器时，可执行：

```powershell
loki login --account user@example.com
loki login --picker
```

`loki whoami` 会显示当前账号、令牌剩余有效期、默认服务环境和默认模型。

## 第三步：查看和选择模型

查看当前可用模型：

```powershell
loki models
```

列表来自当前环境的实时查询，包含模型 ID、上下文窗口、最大输出长度、参考单价和支持的推理档位。

可以设置默认模型：

```powershell
loki model claude-opus-5
loki model df/claude-opus-5.5
```

也可以在单次提问时用 `-m` 指定模型，不必先改默认配置：

```powershell
loki -m claude-opus-5 "用三句话总结 Raft 协议"
loki -m gpt-61-sol "写一个快速排序"
loki -m df/claude-opus-5.5 "解释 TypeScript 的协变与逆变"
```

模型 ID 会随服务更新，以 `loki models` 的实时结果为准。

## 第四步：提问与处理文件

### 直接提问

```powershell
loki "解释这段错误日志的常见原因"
```

### 调整推理强度

```powershell
loki -m claude-opus-5.5 -t xhigh "分析这个并发问题"
loki -t low "给这段文字改写得更简洁"
```

可选档位：`off`、`low`、`medium`、`high`、`xhigh`、`max`，默认为 `high`。如需在终端查看思考过程，可加 `--show-thinking`。

### 读取文件或管道输入

```powershell
# 单个文件直接作为提示词
loki -f .\prompt.md

# 附带一个或多个文件并提问
loki -f .\src\cli.ts -f .\src\llm.ts "检查这两个文件的错误处理"

# 从管道输入内容
git diff | loki "根据 diff 写一条简洁的 commit message"
```

### 保存输出到文件

默认输出到终端标准输出；加上 `-o` 可写入文件：

```powershell
loki -f .\prompt.md -o .\answer.md
loki --json -o .\answer.json "列出三个测试场景"
```

## 其他常用命令

### 查看云端用量

```powershell
loki usage
loki usage -e df
```

显示当前计费周期已消耗的 `ai_credits`、估算美元金额、额度状态和重置时间。

### 切换服务环境

默认使用 **prod（生产环境）**，一般无需修改。

```powershell
loki endpoint
loki endpoint prod
loki endpoint msit
loki endpoint df
```

单次命令也可以用 `-e prod`、`-e msit` 或 `-e df` 临时指定环境。

### 网页搜索与网页正文阅读

`search` 和 `browse` 是两个独立命令，不会自动组合：

```powershell
# 搜索网页标题、链接和日期
loki search "TypeScript release notes"
loki search -n 4 --lang zh --region CN "微软开发者大会"

# 抓取单个网页正文（最多 20000 字符）
loki browse https://www.typescriptlang.org/
loki browse --max-length 8000 -o .\page.md https://example.com
```

## 常用参数速查

| 参数 | 简写 | 默认值 | 说明 |
|---|---|---|---|
| `--model <ep/id\|id>` | `-m` | `claude-opus-5` | 指定本次使用的模型或 `环境/模型` |
| `--endpoint <ep>` | `-e` | `prod` | 临时指定 `prod`、`msit`、`df` 或可信 `https://...` 地址 |
| `--file <path>` | `-f` | 无，可重复 | 读取文件作为提示词或上下文 |
| `--system <text>` | `-s` | 无 | 设置系统提示词 |
| `--system-file <path>` | | 无 | 从文件读取系统提示词 |
| `--thinking <level>` | `-t` | `high` | 推理强度：`off` \| `low` \| `medium` \| `high` \| `xhigh` \| `max` |
| `--show-thinking` | | 关闭 | 将思考过程输出到 `stderr` |
| `--max-tokens <n>` | | 模型上限 | 限制最大输出 token 数 |
| `--no-stream` | | 关闭 | 等待完整回复后一次性输出 |
| `--json` | `-j` | 关闭 | 输出 JSON 结果 |
| `--output <path>` | `-o` | 标准输出 | 将结果写入文件；`-o -` 表示标准输出 |
| `--usage` | `-u` | 关闭 | 完成后在 `stderr` 显示本次 token 用量 |
| `--help` | `-h` | | 查看帮助 |

## 更新

在之前下载的 `loki_cli` 目录中执行：

```powershell
git pull --ff-only
npm install
npm run install:global
```

只执行 `git pull` 不会更新 `~/.loki-cli/app` 中的全局运行副本。

## 常见问题

### 提示未登录或 401

重新执行 `loki login`。多账号环境可使用 `loki login --picker` 选择有权限的企业账号。

### 找不到某个模型

先运行 `loki models` 查看当前环境的实时模型列表，或用 `loki models -e df` 检查其他环境。

### `loki` 命令找不到

确认已执行 `npm run install:global`，并重新打开终端窗口。

## 隐私与卸载

- 本地配置、账号和令牌缓存在 `~/.loki-cli/config.json`，不要公开或提交该文件。
- 不要在提示词、附加文件、搜索词或网页 URL 中发送未获授权的数据。
- 不要将自定义 endpoint 指向不可信地址，否则对方会收到你的令牌和请求内容。
- 清除本地保存的令牌可执行 `loki logout`。

完全卸载时可执行 `npm uninstall -g loki_cli`，并删除 `~/.loki-cli`。
