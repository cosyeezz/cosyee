/**
 * 架构边界与依赖方向规则定义（仅供架构检查测试与缩减命令使用）。
 * 依据：`docs/architecture/README.md`。
 */

/** R1 允许 `engine/adapters`、`engine/runtime` 引用的公共基础模块（纯工具或旁路，无业务判断） */
export const R1_ALLOWED_COMMON: Readonly<Record<string, string>> = {
  'server/src/observability/host.ts': '可观测性旁路，任何层可写且不参与业务判断',
};

/** R3 禁止 HTTP / WS / 路由入口直接引用的存储模块清单及判定依据 */
export const R3_FORBIDDEN_TARGETS: Readonly<Record<string, string>> = {
  'server/src/sessions.ts': '直接扫描与解析会话转录文件，入口层应经会话查询/编排层访问',
  'server/src/engine/runtime/store.ts': '引擎 SQLite 数据库存储实现，入口层不得直接读写引擎库',
  'server/src/engine/runtime/deliveryReceipts.ts': '直接操作引擎 SQLite 库 inputs/delivery_receipts 表的回执存储',
  'server/src/engine/runtime/operations.ts': '引擎运行操作日志存储，属于引擎持久化内部实现',
  'server/src/engine/sessionEngines.ts': 'session-engines.json 会话引擎绑定文件存储，入口层不得直接读写',
  'server/src/claude/queueStore.ts': 'queues/<id>.json 消息队列文件存储，入口层不得直接操作',
};

/** R4 需要统计字面量分支判断的七个主引擎名 */
export const R4_ENGINE_NAMES = [
  'claude',
  'agy',
  'codex',
  'pi',
  'codebuddy',
  'dsh',
  'kirocli',
] as const;

export type R5FactId = 'session-binding' | 'session-state' | 'message-queue' | 'account-placement';

export interface R5FactSpec {
  id: R5FactId;
  /** 目标结构中独占允许写入的文件（相对仓库根，正斜杠） */
  allowedWriters: readonly string[];
}

export interface R5StateSessionFieldSpec {
  /** state.json 中的实际字段路径（如 `accounts.sessions`、`sessionConfigs`） */
  path: string;
  /** TypeScript 声明所在的接口名（`PersistedState` 或 `AccountsState`） */
  ownerType: 'PersistedState' | 'AccountsState';
  /** 接口上的属性名 */
  property: string;
  /** 归属的 R5 事实编号 */
  fact: 'session-binding' | 'session-state';
  /** 允许写入该字段的负责模块（相对仓库根，正斜杠）；单写者字段包含其唯一业务写者与 state.json 持久化层 */
  allowedWriters: readonly string[];
}

/**
 * state.json（`PersistedState` 及 `AccountsState`）中全部按会话编号索引的字段清单。
 * - 绑定、Claude 账号绑定、sessionConfigs、unknownSessionConfigs、forks、三种 origins、sessionPeers、sessionCreatedBy
 *   归将来的 `server/src/session/store.ts`（fact: `session-binding`），现状写入点均登记为例外。
 * - plans、replies、inflight、skillOptSessions、unread、pinned、autoPinned、deleted、sessionProfiles、stops
 *   目前各只有一个业务写入模块（加 workspaces.ts 的 state.json 反序列化/清理），按现有负责模块登记（fact: `session-state`），
 *   其他模块若新增写入会立刻报错。
 */
export const R5_STATE_SESSION_FIELDS: readonly R5StateSessionFieldSpec[] = [
  // ---- 归将来的 server/src/session/store.ts（session-binding）----
  {
    path: 'accounts.sessions',
    ownerType: 'AccountsState',
    property: 'sessions',
    fact: 'session-binding',
    allowedWriters: ['server/src/session/store.ts'],
  },
  {
    path: 'sessionConfigs',
    ownerType: 'PersistedState',
    property: 'sessionConfigs',
    fact: 'session-binding',
    allowedWriters: ['server/src/session/store.ts'],
  },
  {
    path: 'unknownSessionConfigs',
    ownerType: 'PersistedState',
    property: 'unknownSessionConfigs',
    fact: 'session-binding',
    allowedWriters: ['server/src/session/store.ts'],
  },
  {
    path: 'forks',
    ownerType: 'PersistedState',
    property: 'forks',
    fact: 'session-binding',
    allowedWriters: ['server/src/session/store.ts'],
  },
  {
    path: 'planOrigins',
    ownerType: 'PersistedState',
    property: 'planOrigins',
    fact: 'session-binding',
    allowedWriters: ['server/src/session/store.ts'],
  },
  {
    path: 'handoffOrigins',
    ownerType: 'PersistedState',
    property: 'handoffOrigins',
    fact: 'session-binding',
    allowedWriters: ['server/src/session/store.ts'],
  },
  {
    path: 'sendOrigins',
    ownerType: 'PersistedState',
    property: 'sendOrigins',
    fact: 'session-binding',
    allowedWriters: ['server/src/session/store.ts'],
  },
  {
    path: 'sessionPeers',
    ownerType: 'PersistedState',
    property: 'sessionPeers',
    fact: 'session-binding',
    allowedWriters: ['server/src/session/store.ts'],
  },
  {
    path: 'sessionCreatedBy',
    ownerType: 'PersistedState',
    property: 'sessionCreatedBy',
    fact: 'session-binding',
    allowedWriters: ['server/src/session/store.ts'],
  },
  // ---- 现有单写者按会话字段（session-state）----
  {
    path: 'plans',
    ownerType: 'PersistedState',
    property: 'plans',
    fact: 'session-state',
    allowedWriters: ['server/src/server.ts', 'server/src/workspaces.ts'],
  },
  {
    path: 'replies',
    ownerType: 'PersistedState',
    property: 'replies',
    fact: 'session-state',
    allowedWriters: ['server/src/replies.ts', 'server/src/workspaces.ts'],
  },
  {
    path: 'inflight',
    ownerType: 'PersistedState',
    property: 'inflight',
    fact: 'session-state',
    allowedWriters: ['server/src/state.ts', 'server/src/workspaces.ts'],
  },
  {
    path: 'skillOptSessions',
    ownerType: 'PersistedState',
    property: 'skillOptSessions',
    fact: 'session-state',
    allowedWriters: ['server/src/workspaces.ts'],
  },
  {
    path: 'unread',
    ownerType: 'PersistedState',
    property: 'unread',
    fact: 'session-state',
    allowedWriters: ['server/src/state.ts', 'server/src/workspaces.ts'],
  },
  {
    path: 'pinned',
    ownerType: 'PersistedState',
    property: 'pinned',
    fact: 'session-state',
    allowedWriters: ['server/src/pins.ts', 'server/src/workspaces.ts'],
  },
  {
    path: 'autoPinned',
    ownerType: 'PersistedState',
    property: 'autoPinned',
    fact: 'session-state',
    allowedWriters: ['server/src/pins.ts', 'server/src/workspaces.ts'],
  },
  {
    path: 'deleted',
    ownerType: 'PersistedState',
    property: 'deleted',
    fact: 'session-state',
    allowedWriters: ['server/src/trash.ts', 'server/src/workspaces.ts'],
  },
  {
    path: 'sessionProfiles',
    ownerType: 'PersistedState',
    property: 'sessionProfiles',
    fact: 'session-state',
    allowedWriters: ['server/src/toolProfiles.ts', 'server/src/workspaces.ts'],
  },
  {
    path: 'stops',
    ownerType: 'PersistedState',
    property: 'stops',
    fact: 'session-state',
    allowedWriters: ['server/src/stops.ts', 'server/src/workspaces.ts'],
  },
];

/** R5 同一事实的写入口规范表：事实 -> 目标允许写入的文件 */
export const R5_FACTS: readonly R5FactSpec[] = [
  { id: 'session-binding', allowedWriters: ['server/src/session/store.ts'] },
  { id: 'session-state', allowedWriters: [] },
  { id: 'message-queue', allowedWriters: ['server/src/session/mailbox.ts'] },
  { id: 'account-placement', allowedWriters: ['server/src/accounts/facade.ts', 'server/src/accounts/database.ts'] },
];

/** `session-engines.json` 路径与落盘的属主模块（`sessionEngines.ts` 自身归为属主，不占例外） */
export const R5_SESSION_ENGINES_OWNERS: readonly string[] = [
  'server/src/session/store.ts',
  'server/src/engine/sessionEngines.ts',
];

/** R6 生产可达性分析的真实入口文件（相对仓库根，正斜杠） */
export const R6_PROD_ENTRIES: readonly string[] = [
  'server/src/index.ts',
  'server/src/desktop-entry.ts',
  'server/src/observability/worker.ts',
  'server/src/storage/v1/worker.ts',
  'server/src/toolResults/search.worker.ts',
  'engine-host/host.ts',
  'engine-host/drivers.ts',
  'engine-host/browser-guest.ts',
  'engine-host/build.ts',
  'engine-host/bundle.ts',
];

/** 判断文件是否为测试、夹具或测试工具（不参与生产代码越界统计） */
export function isTestOrFixtureFile(repoRelPath: string): boolean {
  const norm = repoRelPath.replaceAll('\\', '/');
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  if (/\.test\.(ts|tsx)$/.test(base)) return true;
  if (norm.startsWith('server/src/architecture/')) return true;
  if (/(^|\/)(fixtures?|testing|testkit|conformance|acceptance)\//i.test(norm)) return true;
  if (/(Fixture|TestKit|TestHarness|TestSupport|TestHelper|TestHelpers|testSupport|testHelper|testHelpers|fixture|fixtures|testkit|testing|fake|fakes|fake-adapter|fake-link|conformance)\.tsx?$/i.test(base)) {
    return true;
  }
  return false;
}

/** R3 需要检查的 HTTP / WS / 路由入口文件判定 */
export function isR3EntryFile(repoRelPath: string): boolean {
  const norm = repoRelPath.replaceAll('\\', '/');
  if (!norm.startsWith('server/src/')) return false;
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  if (/^http.*\.ts$/i.test(base)) return true;
  if (/^ws.*\.ts$/i.test(base)) return true;
  if (/Routes?\.ts$/i.test(base)) {
    // accounts/route.ts 是位置解析接口文件，不是 HTTP 路由
    if (norm === 'server/src/accounts/route.ts') return false;
    return true;
  }
  return false;
}

/** R3 禁止路由层直接引用的存储模块 */
export function isR3ForbiddenTarget(repoRelPath: string): boolean {
  const norm = repoRelPath.replaceAll('\\', '/');
  return norm in R3_FORBIDDEN_TARGETS || norm.startsWith('server/src/engine/runtime/store');
}
