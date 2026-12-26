# Codex 版本确认：接线说明

> 现状：历史接线记录；旧主会话引擎与旧 `delegate/codexAppServer.ts` 进程池已删除，版本确认逻辑现统一位于新引擎 `server/src/engine/adapters/codex/pool.ts`。

## 规则

| 探测版本 | 握手版本 | 结果 |
|---|---|---|
| 低于 0.145.0 | 不启动 | 创建进程前拒绝，提示升级 |
| 有 | 所需禁用参数相同，或回应没有版本 | 启动一次 |
| 有 | 所需禁用参数不同 | 用握手版本的参数重开一次 |
| 无 | 0.145.0 至 0.162.x | 启动一次，共用三项参数 |
| 无 | 0.163.0 及以上 | 重开一次，补上 `disable_native_tools` |
| 任意 | 低于 0.145.0 | 拒绝，提示升级 |
| 无 | 无 | 拒绝，提示无法确认版本 |

- 参数确认合适后才发 `initialized`，之前不建线程、不发消息。
- 启动失败、登录失败、网络错误和超时都不重试，也不按错误文本降级。
- 探测不到版本且进程在握手前退出时，诊断里附原错误。
- 文本模式另有 0.175.0 的下限，不变。

## 实现位置

| 路径 | 入口 |
|---|---|
| 判定与文案 | `server/src/engine/adapters/codex/protocol.ts`：`codexHandshakeVersion`、`CODEX_VERSION_UNKNOWN`、`codexVersionTooOldMessage` |
| 新引擎 | `server/src/engine/adapters/codex/pool.ts`：`nativeSubagentConfig`、`CodexPool.open` |
| 旧委派池与旧主会话 | `server/src/delegate/codexAppServer.ts`：`codexNativeSubagentArgs`、`CodexProc`。`server/src/engine/codex/index.ts` 只传 `version` |

## 宿主不需要改动

- `server/src/server.ts` 的 `codexReason`：探测到过低版本时标为不可用，版本未知时保持可用。未知版本要到启动时才能判定，提前标为不可用会挡住能正常工作的安装。
- `server/src/claude/manager.ts` 与 `server/src/engine/host/`：`DriverContext.cli.version` 继续传探测结果，没有就不传。不要填默认版本，否则会先用错误的参数启动。
- 拒绝时新引擎抛 `ENGINE_UNAVAILABLE`，旧路径抛普通错误，沿用现有的启动失败展示。

## 调用方要知道的变化

- `codexDelegateFeatureArgs()` 和 `DELEGATE_FEATURE_ARGS` 不再包含原生子代理禁用项，也不再接收版本。直接拼启动参数的代码要另加 `codexNativeSubagentArgs(version)`，并放在最后。
- `CodexProc` 自己在末尾追加禁用项，调用方只传 `ctx.version`，不要重复拼接。
- 假 Codex 要在 `initialize` 回应里带 `userAgent`（如 `codex/0.179.0`），或给夹具填探测版本，否则会被拒绝。`fake-app-server.mjs` 用 `COSYEE_FAKE_CODEX_VERSION` 控制探测输出，用 `COSYEE_FAKE_CODEX_HANDSHAKE` 控制实际版本。

## 未验证

- 只用合成 CLI 验证，没有启动真实 Codex。userAgent 的版本等于 CLI 版本，依据是现有代码和夹具。
- 自编译版如果报告 0.0.0，会被当作过低版本拒绝。

## 撤销

单独撤销本提交即可恢复原行为，没有持久数据变化。
