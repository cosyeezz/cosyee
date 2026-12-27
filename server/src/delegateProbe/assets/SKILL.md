---
name: {{SKILL_NAME}}
description: 仅在用户主动要求时触发。测量各委派后端（claude / codex / agy / codebuddy / dsh / kirocli / pi）发往模型的首请求构成（工具清单、系统提示、首条消息字符数），与基线对比变化，并按工具裁剪原则调整各后端的禁用/白名单覆盖与记录探测版本。不要在日常委派任务中自动触发。
---

# delegate-probe：委派后端首请求探测与工具名单调优

三个零依赖 Node 脚本（绝对路径，原样调用）：

```bash
# 1. 探测单个后端的首请求（不消耗真实模型额度，使用临时隔离目录）
{{PROBE_CMD}} <backend> [--out <dir>] [--timeout <sec>]

# 2. 与基线（~/.cosyee/delegate-probe/<backend>.json）对比；加 --save 写入新基线
{{DIFF_CMD}} <backend> <summary.json> [--save]

# 3. 读写服务端禁用/白名单覆盖，并记录探测版本
{{TUNING_CMD}} get
{{TUNING_CMD}} set '<json>'
{{TUNING_CMD}} probe <backend>
```

支持的后端：
- 6 个可调后端：`claude`、`codex`、`agy`、`codebuddy`、`dsh`、`kirocli`
- 1 个只测不调后端：`pi`

各后端生效名单规则：
- `deny` 类（`claude`、`codex`、`codebuddy`、`dsh`、`kirocli`）：`effective = (defaults ∪ extraDenied) − (allowed − locked)`
- `allow` 类（`agy` 白名单）：`effective = (defaults ∪ (allowed − locked)) − extraDenied`
- `locked` 里的项不能放开。

## 标准流程

1. **查看当前生效名单**：先执行 `{{TUNING_CMD}} get`，了解各后端当前的 `defaults`、`locked`、`tuning` 与 `effective`。
2. **逐个探测已安装后端**：
   - 准备一个临时输出目录（如 `tmp-probe`），对目标后端依次运行 `{{PROBE_CMD}} <backend> --out <dir>`。
   - 若返回 `{"ok": false, "reason": "..."}`（未安装或未登录），如实记录跳过原因，继续测下一个。
   - 汇总每个成功后端的：
     - 工具清单（工具名、总字符数、description 字符数、schema 字符数）
     - 系统提示字符数（含各段 `systemSegments`）
     - 首条消息构成（含各段 `firstMessageSegments`）
     - 合计字符数与估算 token 数
3. **对比基线**：
   - 运行 `{{DIFF_CMD}} <backend> <dir>/<backend>.summary.json`，列出相对 `~/.cosyee/delegate-probe/<backend>.json` 的新增工具、删除工具、描述/大小变化的工具，以及系统提示与首条消息的字符数增减。
   - 若尚无基线（`hasBaseline: false`），直接展示全量工具清单作为初始审计基线。
4. **提出调整建议并等待用户确认**：
   - 对照下方「工具裁剪原则」，给出每个后端建议加入 `extraDenied` 或 `allowed` 的条目及理由。
   - **必须先经用户明确确认**，不要未经确认直接修改名单。
5. **写入覆盖、复测、记录版本、更新基线**：
   - 用 `{{TUNING_CMD}} set '<完整 {extraDenied, allowed}>'` 整体写入确认后的覆盖（注意该接口是整体替换，必须保留其他后端已有的覆盖项）。
   - 若名单有变化，对改动过的后端重跑一次 `{{PROBE_CMD}} <backend> --out <dir>` 验证生效后的首请求。
   - 对本次实测成功的后端执行 `{{TUNING_CMD}} probe <backend>`，让服务端记录该后端本次探测时的 CLI 版本。
   - 执行 `{{DIFF_CMD}} <backend> <dir>/<backend>.summary.json --save` 更新基线文件。

## 工具裁剪原则

- 只删委派根本不会调用的噪声；
- 能力及重叠能力全保留，Bash + PowerShell 都留，ToolSearch 保留；
- 禁掉的典型是下级代理 / 团队 / 编排、定时、推送、计划模式进出、worktree、交互提问、生成类、CLI 自带 skill；
- 委派不加载 CLI 自带 skill，只用主代理传入的。

## 源码模式附加步骤

当当前工作目录所在仓库存在 `server/src/delegate/` 源码时，除通过 `tuning.mjs set` 写入覆盖外，还应把经用户确认的改动沉淀回各后端代码里的默认常量，并从服务端覆盖（`extraDenied` / `allowed`）中清掉对应条目（避免默认与覆盖重复）：

| 后端 | 常量名 | 源码位置 | 单位 / 语义 |
|---|---|---|---|
| `claude` | `CLAUDE_DELEGATE_DISALLOWED_TOOLS` | `server/src/engine/host/claudeDelegateProtocol.ts` | 工具名（deny） |
| `codex` | `CODEX_DELEGATE_DISABLED_FEATURES` | `server/src/engine/adapters/codex/pool.ts` | 功能开关名（deny） |
| `agy` | `AGY_DELEGATE_TOOLS` | `server/src/engine/adapters/agy/agents.ts` | 工具名（allow 白名单） |
| `codebuddy` | `CODEBUDDY_DENIED_TOOLS` | `server/src/engine/adapters/codebuddy/protocol.ts` | 工具名（deny） |
| `dsh` | `DSH_DISABLED_PLUGINS` | `server/src/engine/adapters/dsh/profile.ts` | 插件 id（deny） |
| `kirocli` | `KIROCLI_EXCLUDED_TOOLS` | `server/src/engine/adapters/kirocli/protocol.ts` | 工具名/通配（deny） |
