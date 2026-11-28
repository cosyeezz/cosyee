# 阶段 0：真机探测清单

所有探测都在**临时空目录**里做，比如 `mkdir -p /tmp/<id>probe && cd /tmp/<id>probe`。不要在仓库里跑，也不要改用户的 `~/.<cli>` 配置。

## 1. 安装形态

```bash
npm view <pkg> name version bin            # 包名、最新版本、bin 名
which <bin>; <bin> --version               # 本机是否已安装、装的是哪个版本
ls "$(dirname "$(which <bin>)")"/<bin>*    # Windows：看是 .cmd / .ps1 垫片，还是原生 .exe
```

Windows 上的 npm 垫片通常是 `<npm 前缀>/<bin>.cmd` → `node_modules/<pkg>/bin/...`。要确认最终跑的是 node 脚本还是 vendor 目录里的原生 exe，能穿透到真实入口就直接 spawn 真实入口（Codex 的做法见 `server/src/delegate/codex.ts` 的 `resolveNpmShim`）。

## 2. 帮助与参数

```bash
<bin> --help 2>&1 | head -150
<bin> <可能的子命令> --help              # 如 acp / app-server / serve / mcp
```

逐项记录下列参数。如果没有对应参数，也要记一笔「无」：

| 能力 | 参数 | 备注 |
|---|---|---|
| 非交互 | `-p/--print` | |
| 流式输出 | `--output-format stream-json`（是否需要 `--verbose`） | |
| 流式输入 | `--input-format stream-json` | 可以在一个进程里多轮对话 |
| 增量 token | `--include-partial-messages` | 用来实时显示 thinking 和文本 |
| 跳过权限 | `--dangerously-skip-permissions` / `--permission-mode` | 有些 CLI 对高危命令即使加了也会再问 |
| 只读 | `--permission-mode plan` / sandbox / `--tools` 白名单 | 对应 `readOnly` |
| 模型 | `--model`（可选值从哪来） | |
| 思考强度 | `--effort` / 模型后缀 | 映射 `DelegateEffort` |
| 系统提示词 | `--append-system-prompt` / `--system-prompt` | 用来注入角色说明 |
| 续聊 | `--resume <id>` / `--session-id <uuid>` | 确认 id 是否由调用方指定 |
| MCP | `--mcp-config` / `--strict-mcp-config` | |
| 禁用工具 | `--disallowedTools` / `--tools` | 禁掉它自带的子代理、计划模式、交互提问 |
| 配置目录隔离 | 环境变量或参数（如 `CODEX_HOME`、`--gemini-dir`） | 决定能不能做多账号 |
| 常驻协议 | `--acp` / `app-server` / `--serve` | |

## 3. 跑一次最小请求，抓输出帧

```bash
timeout 120 <bin> -p "只回复 OK" --output-format stream-json --verbose <跳过权限参数> --max-turns 1 \
  > out.jsonl 2> err.txt; echo "exit=$?"
jq -c '{type,subtype}' out.jsonl | sort | uniq -c
```

重点核对下面几项：
- 帧类型的顺序，以及和 Claude Code 的差异（是否多了 `usage_update`、`status`、`_meta` 等）。
- `session_id` 出现在哪一帧、是什么格式。
- `assistant.message.usage` 与 `result.usage`/`result.modelUsage` 的字段，以及有没有 `contextWindow`。
- **是增量还是累计**：发一个需要 2 次以上模型请求的任务（例如「读一下 a.txt 再回答」），对比每一帧的 usage。
- 认证失败时的表现：stdout 里出现了什么文字、`result.subtype`/`is_error`、退出码。这些将来用于判断「需要登录」。
- 拿到 `result` 后进程多久退出（用 `time` 测）。

然后再做三项测试：工具调用（读文件、写文件、跑 Bash）、续聊（`--resume <session_id>` 问「我上一句说了什么」）、取消（运行中 kill，看会话能不能续上）。

## 4. 常驻协议（如果有）

ACP 的最小握手是 `initialize` → `session/new` → `session/prompt`。用 node 写一个 30 行的脚本，按行发 JSON-RPC 并打印收到的每一行，脚本放在 `/tmp` 下，不要放进仓库。要记录：
- `session/new` 是否返回 `models.availableModels`、`modes`；
- `session/update` 的种类和 usage 字段；
- `session/request_permission` 是否会出现、要怎么应答；
- 系统提示词能不能通过 `_meta` 注入。

## 5. 认证与凭据位置

- 配置目录，例如 `~/.codebuddy`、`~/.codex`、`~/.gemini`，里面放了哪些文件；凭据是文件还是系统钥匙串。
- 能否通过环境变量把配置目录换成 `<cosyee>/<id>-accounts/<acct>/`，并且**强制把凭据存成文件**。
- 登录方式：CLI 子命令（`login`、`auth`）、OAuth 回调端口、设备码、API Key 环境变量。
- 额度或套餐查询接口（Codex 用 `account/rateLimits/read`，agy 用 language server 的 `GetUserStatus`）。

## 6. 记录模板（填进 backends.md）

```markdown
### <名称>（`<id>`）— 状态：已接入 / 探测中
- 包：`<pkg>`，bin：`<bin>`，测试版本：x.y.z（YYYY-MM-DD）
- Windows 形态：
- 无头协议：
- 关键参数：跳过权限 / 只读 / 模型 / 强度 / 系统提示词 / 续聊 / 禁子代理
- 帧与 Claude Code 的差异：
- 用量口径：增量还是累计；input 是否含 cache；output 是否含 reasoning；窗口来源
- 认证：方式、凭据位置、能否隔离
- 取消与退出：
- 推荐模板 + 档位：
- 已知坑：
```
