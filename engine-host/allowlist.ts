/**
 * 虚拟机引擎宿主打包白名单。
 *
 * 默认允许范围（无需在此登记）：
 * - `engine-host/`（宿主自身）
 * - `server/src/engine/{adapters,shared,transport,resources}/`（驱动、共享协议/工具、传输与资源）
 * - `shared/src/`（前后端共享纯数据/类型）
 *
 * 刻意排除（不得进入宿主包）：
 * - `server/src/engine/host/`、`server/src/engine/consumers/`
 * - `server/src/engine/runtime/` 下的存储与宿主运行时模块（如 `store.ts`、`deliveryReceipts.ts` 等）
 * - `server/src/engine/sessionEngines.ts` 等持久化绑定文件
 *
 * 下列条目为默认允许范围以外、目前仍需打进宿主包的单文件和外部模块。
 * 只允许减少，不允许未经评审随意新增；已不再使用的条目会在 `engine-host.test.ts` 中报错。
 */

/** 默认允许打进宿主包的 `server/src/engine/` 子目录前缀 */
export const HOST_BUNDLE_ALLOWED_ENGINE_DIRS = [
  'server/src/engine/adapters/',
  'server/src/engine/shared/',
  'server/src/engine/transport/',
  'server/src/engine/resources/',
] as const;

/** `server/src/engine/` 中上述子目录以外、允许打进宿主包的单文件（相对仓库根，正斜杠） */
export const HOST_BUNDLE_ALLOWED_ENGINE_FILES = [
  'server/src/engine/contract.ts',
  'server/src/engine/delegateSource.ts',
  'server/src/engine/runtime/nodeBin.ts',
  'server/src/engine/runtime/startAttempt.ts',
  'server/src/engine/tools/registry.ts',
] as const;

/** `server/src/` 下、且位于 `server/src/engine/` 以外允许打进宿主包的文件（相对仓库根，正斜杠） */
export const HOST_BUNDLE_ALLOWED_SERVER_FILES = [
  'server/src/accounts/agy-prompt.ts',
  'server/src/browser/caller.ts',
  'server/src/browser/vm/guest.ts',
  'server/src/browser/vm/pipe.ts',
  'server/src/browser/vm/protocol.ts',
  'server/src/browser/vm/window.ts',
  'server/src/capabilities/access.ts',
  'server/src/capabilities/files.ts',
  'server/src/capabilities/frontmatter.ts',
  'server/src/capabilities/skills.ts',
  'server/src/claude/control.ts',
  'server/src/claude/notices.ts',
  'server/src/claude/promptStore.ts',
  'server/src/codebuddy/native/codebuddy/models.ts',
  'server/src/delegate/agents.ts',
  'server/src/delegate/codexProtocol.ts',
  'server/src/delegate/compact.ts',
  'server/src/delegate/mcp.ts',
  'server/src/delegate/piLevels.ts',
  'server/src/delegate/schemaOverride.ts',
  'server/src/delegate/texts.ts',
  'server/src/egress/entry/protocol.ts',
  'server/src/evolve/userAssets.ts',
  'server/src/hello/global.ts',
  'server/src/paths.ts',
  'server/src/skillAssets.ts',
  'server/src/skillsDisk.ts',
  'server/src/state.ts',
  'server/src/systemPrompt/assemble.ts',
  'server/src/toolkit/caveman.ts',
] as const;

/** 允许的 Node 内置模块（不含 `node:` 前缀；刻意排除 `sqlite`） */
export const HOST_BUNDLE_ALLOWED_BUILTINS = [
  'async_hooks',
  'buffer',
  'child_process',
  'crypto',
  'events',
  'fs',
  'fs/promises',
  'http',
  'https',
  'module',
  'net',
  'os',
  'path',
  'querystring',
  'readline',
  'stream',
  'stream/promises',
  'timers/promises',
  'tls',
  'url',
  'util',
  'zlib',
] as const;

/**
 * 允许的第三方包（单一定义处）：
 * - `bundled`：会直接打进 `host.mjs` 的包（例如 `ws`）
 * - `optionalExternal`：传给 esbuild `external` 的可选原生扩展依赖（不打进包、运行时缺省容忍）
 */
export const HOST_BUNDLE_ALLOWED_PACKAGES = {
  bundled: ['ws'],
  optionalExternal: ['bufferutil', 'utf-8-validate'],
} as const;
