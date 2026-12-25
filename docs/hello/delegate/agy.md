---
paths:
  - server/src/delegate/acpPool.ts
  - server/src/delegate/agyAcp.ts
  - server/src/accounts/agy-env.ts
  - server/src/accounts/agy-tool-guard-script.ts
  - server/src/server.ts
  - server/src/engine/adapters/agy/driver.test.ts
---

## 概要

以下路径相对 server/src。

- agyModelNotReady 逐行识别 MODEL_PLACEHOLDER_M 数字枚举报错和 plan model not specified。委派未调用工具时允许 close + load 一次，重载后即使模型相同也强制 set_model。仍失败则标记 replyIsError，由 failure.ts 优先判为 transient，按同账号 5/20/60 秒退避。
- [Agy 主会话](../engine/agy.md)由 `engine/adapters/agy/` 启动 ACP 进程，模型发现复用委派侧 AcpPool（`server.ts`）。缓存键包含可执行文件路径和账号 id。cachedModels() 只读委派列表，models() 在需要时通过临时会话查询，cachedRawModels() 读 flavor 解析后未分组的原始列表（delegate/acpPool.ts:1158、delegate/acpPool.ts:1163、delegate/acpPool.ts:1168）。
- 主会话先查 cachedModels()，缺失或 refresh 时调用 models()，把进程启动计入 10 秒等待上限。最后从 cachedRawModels() 取完整 id，另附 low、medium、high、xhigh（server.ts:887）。[账号模型缓存](../accounts/engine.md)还会保留最近非空表。
- ensureAgyToolGuard 将委派白名单和主会话 hook 合入同一份 config/hooks.json。先合并 cosyee-delegate-tools，再删除并重新插入 cosyeeMain，确保旧配置升级后守卫仍排在前面（accounts/agy-env.ts:175、accounts/agy-env.ts:312）。
- 两个脚本先检查环境变量 `COSYEE_SESSION_ID` / `COSYEE_AGY_MAIN_HOOK`，再用 stdin 的 `conversationId` 查 `cosyee-main-hooks/<UUID>.json`。命中主会话登记（含 `sessionId` 和 `url`）时，守卫显式返回 `allow`，交由主 hook 转发。无登记时守卫执行 `decide`，白名单内（默认 `read_file, write_file, edit_file, run_command, search_web` 或 `--allow=`）返回 `allow`，缺工具名、名单外或输入解析失败均返回 `deny` 并附 `reason`（accounts/agy-env.ts:266-292、accounts/agy-tool-guard-script.ts:4-22）。
- agy 1.5.30 协议下，hook 返回缺省 `decision`（如 `{}`）视为默认放行，仅显式 `decision === 'deny'` 拦截（`engine/adapters/agy/fake.mjs`）。主 hook（`cosyee-main.mjs`）对受管主会话（含 `COSYEE_SESSION_ID` 或命中登记文件）的 `PreToolUse` 采取 fail-closed：未达网关、转发失败或响应缺 `decision` 时均返回 `deny`（`Cosyee permission gateway unavailable.`）；非受管场景或非 `PreToolUse` 事件未命中时返回 `{}` 默认放行（`accounts/agy-env.ts`、`engine/adapters/agy/hooks.test.ts`）。

## 踩坑

- 受管主会话在网关失联或返回缺 `decision` 时绕过门控 → agy 1.5.30 缺省 `decision`（`{}`）默认放行而非拒绝 → 主 hook 在受管 `PreToolUse` 改为 fail-closed 显式返回 `deny`，非受管会话与非 `PreToolUse` 事件仍回 `{}`（`accounts/agy-env.ts`、`engine/adapters/agy/fake.mjs`）。

## 关键变更

- 11ddcdb5 用原生会话登记区分共用账号目录下的两类请求，避免委派白名单误拦主会话的桥工具（accounts/agy-env.ts:246、accounts/agy-env.ts:284）。
