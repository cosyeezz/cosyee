---
paths:
  - server/src/delegate/parse/agy.ts
  - server/src/engine/host/delegateBackend.ts
  - server/src/accounts/agy-env.ts
  - server/src/engine/adapters/agy/hooks.ts
  - server/src/engine/adapters/agy/hooks.test.ts
  - server/src/engine/adapters/agy/driver.test.ts
  - server/src/server.ts
---

## 概要

以下路径相对 server/src。

- `agyModelNotReady`（`delegate/parse/agy.ts:9`、`engine/adapters/agy/protocol.ts:334`）逐行识别 `MODEL_PLACEHOLDER_M` 数字枚举报错和 `plan model not specified`。委派未调用工具时允许重载一次，重载后即使模型相同也强制 `set_model`。仍失败则由 `failure.ts` 优先判为 transient，按同账号 5/20/60 秒退避。
- [Agy 主会话](../engine/agy.md)与委派统一走 `engine/adapters/agy/` 启动 ACP 进程。模型发现经新引擎 `engineModels('agy', ...)`（`server.ts:1226`，虚拟机模式走 `vmAgyModels`），返回完整模型 id 并另附 `low`/`medium`/`high`/`xhigh`。[账号模型缓存](../accounts/engine.md)保留最近非空表。
- `prepare()` 将委派白名单（`cosyee-delegate-tools`）和主会话 hook（`cosyeeMain`）合入同一份 `config/hooks.json`，先删除再重新插入 `cosyeeMain`，确保旧配置升级后守卫仍排在前面，并保留用户已有顶层 hook（`engine/adapters/agy/hooks.ts:147-165`）。
- 首次 `prepare()` 某账号目录时，`cleanStaleHooks` 清理崩溃残留的 `cosyee-main-hooks/<UUID>.json`：内容损坏或端口明确拒绝连接才删，仍在监听或探测超时的保留（`engine/adapters/agy/hooks.ts:97-145`）。hook 用的 node 由 `engine/runtime/nodeBin.ts` 解析，桌面打包版不能直接用 `process.execPath`。
- 两个脚本先检查环境变量 `COSYEE_SESSION_ID` / `COSYEE_AGY_MAIN_HOOK`，再用 stdin 的 `conversationId` 查 `cosyee-main-hooks/<UUID>.json`。命中登记（含 `sessionId` 和 `url`）时，守卫显式返回 `allow`，交由主 hook 转发给宿主 `permit()` 判定；无登记时守卫执行 `decide`，白名单内（默认 `read_file, write_file, edit_file, run_command, search_web` 或 `--allow=`）返回 `allow`，缺工具名、名单外或输入解析失败均返回 `deny` 并附 `reason`（`engine/adapters/agy/hooks.ts:13-72`）。
- agy 1.5.30 协议下，hook 返回缺省 `decision`（如 `{}`）视为默认放行，仅显式 `decision === 'deny'` 拦截（`engine/adapters/agy/fake.mjs`）。主 hook（`cosyee-main.mjs`）对受管主会话（含 `COSYEE_SESSION_ID` 或命中登记文件）的 `PreToolUse` 采取 fail-closed：未达网关、转发失败或响应缺 `decision` 时均返回 `deny`（`Cosyee permission gateway unavailable.`）；非受管场景或非 `PreToolUse` 事件未命中时返回 `{}` 默认放行（`engine/adapters/agy/hooks.ts`、`engine/adapters/agy/hooks.test.ts`）。

## 踩坑

- 受管主会话在网关失联或返回缺 `decision` 时绕过门控 → agy 1.5.30 缺省 `decision`（`{}`）默认放行而非拒绝 → 主 hook 在受管 `PreToolUse` 改为 fail-closed 显式返回 `deny`，非受管会话与非 `PreToolUse` 事件仍回 `{}`（`engine/adapters/agy/hooks.ts`、`engine/adapters/agy/fake.mjs`）。

## 关键变更

- 11ddcdb5 用原生会话登记区分共用账号目录下的两类请求，避免委派白名单误拦主会话的桥工具（已迁入 `engine/adapters/agy/hooks.ts`）。
