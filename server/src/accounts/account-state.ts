import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { MAIN_ENGINE_IDS, supportsVm } from '@cosyee/shared';
import type { PersistedState, StoredAccount } from '../workspaces.js';
import {
  accountsRoot, agyAccountsRoot, baseClaudeHome, codebuddyAccountsRoot, codexAccountsRoot,
  codexDefaultAccountHome, dshAccountsRoot, kirocliHomeRoot, pathKey, piAccountsRoot, subagentAccountsRoot,
} from '../paths.js';
import { API_FILE, API_GROUPS_FILE } from './api-config.js';
import { check, listField, stored } from './account-migration.js';
import { canHideLocal } from './sources/index.js';
import { isolatedAccountsRoot } from './isolated.js';
import {
  AccountDatabase, accountFields, type AccountCommit, type AccountFields, type AccountKey,
  type AccountLegacy, type AccountSnapshot,
} from './database.js';

export interface AccountStateOptions {
  file?: string;
  groupsFile?: string | null;
  defaultDirs?: AccountLegacy['defaultDirs'];
}

const migrated = [
  'agyAccounts', 'codexAccounts', 'codebuddyAccounts', 'dshAccounts', 'piAccounts',
  'delegateDefaultAccounts', 'disabledAccounts', 'quotaPanelAccounts', 'accountMaxRuns', 'hiddenLocalAccounts',
] as const;
const legacyKeys = ['list', 'active', 'pins', 'mode', 'subagent'];

function object(value: unknown): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

/** 首次切换从原文对象剔除已导入字段，日常保存从内存剔除投影；均不遍历账号列表。 */
export function stateForDisk(input: object, migrationId: string, sessions: Record<string, unknown>) {
  const output: Record<string, unknown> = { ...input };
  for (const field of migrated) delete output[field];
  const accounts = { ...object(output.accounts ?? {}) };
  for (const key of legacyKeys) delete accounts[key];
  output.migrationId = migrationId;
  output.accounts = { ...accounts, sessions };
  return output;
}

function present(file: string) {
  return fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

function emptyDirectory(dir: string) {
  if (!present(dir)) return true;
  const handle = fs.opendirSync(dir, { bufferSize: 1 });
  try { return handle.readSync() === null; } finally { handle.closeSync(); }
}

// 仅在 state 缺失时判断新装。调度、恢复等模块可先落盘，不能把它们当作账号迁移证据。
function checkNewInstall(stateFile: string, database: string, groupsFile: string | null) {
  check(groupsFile === null || !present(groupsFile));
  const isolatedTypes = MAIN_ENGINE_IDS.filter(supportsVm);
  const roots = new Set([
    accountsRoot(), ...isolatedTypes.map(isolatedAccountsRoot), agyAccountsRoot(), codexAccountsRoot(), codebuddyAccountsRoot(),
    dshAccountsRoot(), piAccountsRoot(), subagentAccountsRoot(), kirocliHomeRoot(),
  ]);
  const dir = path.dirname(stateFile);
  if (present(dir)) {
    // 配置路径可能已改变，同时检查状态目录旁遗留的账号根目录。
    const localRoots = new Set([
      'accounts', '.claude-accounts', 'claude-accounts', '.claude-subagents', 'agy-accounts',
      'codex-accounts', 'codebuddy-accounts', 'dsh-accounts', 'pi-accounts', 'kirocli',
    ]);
    const names = [path.basename(stateFile), path.basename(database), 'accounts.json', API_FILE, API_GROUPS_FILE].map(pathKey);
    const handle = fs.opendirSync(dir);
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        const name = pathKey(entry.name);
        check(!names.some(base => name === base || name.startsWith(base + '.') || name.startsWith(base + '-') || name === base + '~'));
        if (localRoots.has(name)) roots.add(path.join(dir, entry.name));
        else if (name === 'engine-isolated') for (const type of isolatedTypes) roots.add(path.join(dir, entry.name, 'accounts', type));
      }
    } finally {
      handle.closeSync();
    }
  }
  // 只看专用根目录是否有首项，不读取凭据。权限错误、路径类型不符等均向上抛出并停写。
  for (const root of roots) check(emptyDirectory(root));
}

function publish(file: string, original: Buffer | undefined, next: object) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(next, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (original) {
      check(fs.lstatSync(file).isFile() && fs.readFileSync(file).equals(original));
      fs.renameSync(tmp, file);
    } else {
      // 全新安装也不能覆盖检查后才出现的状态文件。
      fs.linkSync(tmp, file);
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function openAccountState(
  stateFile: string, original: Buffer | undefined, parsed: unknown,
  sanitize: (raw: unknown, fields?: AccountFields, routes?: Map<string, PersistedState['subagents']>) => PersistedState,
  options: AccountStateOptions,
) {
  const raw = object(parsed);
  const accounts = object(raw.accounts === undefined ? {} : raw.accounts);
  if (accounts.sessions !== undefined) object(accounts.sessions);
  const file = options.file ?? path.resolve(path.dirname(stateFile), 'accounts.sqlite');
  check(path.isAbsolute(file) && path.relative(stateFile, file) !== '');
  if (original) check(fs.lstatSync(stateFile).isFile());
  const groupsFile = options.groupsFile === undefined ? path.resolve(accountsRoot(), API_GROUPS_FILE) : options.groupsFile;
  let db: AccountDatabase | undefined;
  try {
    let state: PersistedState;
    let snapshot: AccountSnapshot;
    if (raw.migrationId !== undefined) {
      check(typeof raw.migrationId === 'string' && accounts.sessions !== undefined);
      check(!migrated.some(k => k in raw) && !legacyKeys.some(k => k in accounts));
      db = new AccountDatabase({ file, requireMigrated: true, expectedMigrationId: raw.migrationId });
      snapshot = db.snapshot();
      state = sanitize(raw, accountFields(snapshot));
    } else {
      // 即使库本身能打开，也不能认领没有独立切换标志的旧库或半套迁移现场。
      check(!['', '.legacy-v1.json', '.migrated', '-wal', '-shm', '-journal'].some(s => present(file + s)));
      if (!original) {
        checkNewInstall(stateFile, file, groupsFile);
      } else {
        // 只剩 sessions 的形状也可能是切库后又丢了整套标志，不能再导入空列表。
        check(accounts.sessions === undefined || legacyKeys.some(k => k in accounts) || migrated.some(k => k in raw));
      }
      const defaultDirs = options.defaultDirs ?? { claude: baseClaudeHome(), codex: codexDefaultAccountHome() };
      // 已有库会忽略 legacy。只在实际走导入分支时取得清洗结果，防止检查后出现的库被认领。
      let imported: PersistedState | undefined;
      const routes = new Map<string, PersistedState['subagents']>();
      db = new AccountDatabase({ file, legacy: {
        raw, groupsFile, defaultDirs,
        get sanitized() { return imported ??= sanitize(raw, undefined, routes); },
      } });
      check(imported);
      state = imported;
      snapshot = db.snapshot();
      check(snapshot.revision === 1);
      installFields(state, accountFields(snapshot));
      // sanitize 已保留合法历史绑定并迁移 pins；合回原文会让离线回退拒绝非法绑定。
      const next = stateForDisk(raw, db.migrationId, state.accounts.sessions);
      // 只有使用旧账号指针的路线需要改写；其余业务字段按原文保留。
      if (routes.has('')) next.subagents = routes.get('');
      routes.delete('');
      if (routes.size) {
        const profiles = { ...object(raw.toolProfiles) };
        for (const [id, subagents] of routes) profiles[id] = { ...object(profiles[id]), subagents };
        next.toolProfiles = profiles;
      }
      publish(stateFile, original, next);
    }
    return { db, state, snapshot };
  } catch (error) {
    db?.close();
    throw error;
  }
}

export function installFields(state: PersistedState, fields: AccountFields) {
  const sessions = state.accounts.sessions;
  for (const field of migrated) delete state[field];
  Object.assign(state, fields, { accounts: { ...fields.accounts, sessions } });
}

function keyOf({ family, id }: AccountKey) { return `${family}:${id}`; }

// 与 SQL 的 position,id 及名单的字符串排序一致，常规单条更新只定位对应项。
function lowerBound<T>(list: T[], before: (item: T) => boolean) {
  let lo = 0, hi = list.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (before(list[mid])) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function membership(list: string[], key: string, included: boolean) {
  const i = lowerBound(list, item => item < key);
  if (list[i] === key) {
    if (!included) list.splice(i, 1);
  } else if (included) list.splice(i, 0, key);
}

/** 只订阅已提交版本。投影不携带 API 私有字段，也不参与 state.json 保存。 */
export function subscribeAccounts(
  db: AccountDatabase, state: PersistedState, initial: AccountSnapshot, onError: () => void,
  onRemoval?: () => void,
) {
  const positions = new Map<string, number>();
  let revision: number;
  let overrides: number;
  function index(snapshot: AccountSnapshot) {
    revision = snapshot.revision;
    overrides = Object.keys(state.accountMaxRuns ?? {}).length;
    positions.clear();
    for (const row of snapshot.accounts) if (!row.guest) positions.set(keyOf(row), row.position);
  }
  index(initial);

  function update(event: AccountCommit, delta: AccountSnapshot) {
    let removed = false;
    const rows = new Map(delta.accounts.map(a => [keyOf(a), a]));
    if (event.panelInitialized) state.quotaPanelAccounts = delta.quotaPanelAccounts;
    for (const { family, id } of event.keys) {
      const key = keyOf({ family, id });
      const found = rows.get(key);
      const row = found?.removedAt === null ? found : undefined;
      if (id !== 'default') {
        const list: StoredAccount[] = state[listField[family]].list;
        const locate = (position: number) => lowerBound(list, item => {
          const order = positions.get(keyOf({ family, id: item.id }))!;
          return order < position || (order === position && item.id < id);
        });
        const old = positions.get(key);
        // Guest references never enter legacy directory lists, including on migration.
        const item = row && !row.guest && stored(family, row);
        if (old !== undefined) {
          const i = locate(old);
          check(list[i]?.id === id);
          if (!row) removed = true;
          if (!item || old !== row.position) list.splice(i, 1);
          else if (item && !isDeepStrictEqual(list[i], item)) list[i] = item;
        }
        if (row && item) {
          if (old !== row.position) list.splice(locate(row.position), 0, item);
          positions.set(key, row.position);
        } else positions.delete(key);
      } else if (canHideLocal(family)) {
        if (row?.hiddenIdentity) (state.hiddenLocalAccounts ??= {})[family] = row.hiddenIdentity;
        else if (state.hiddenLocalAccounts) {
          delete state.hiddenLocalAccounts[family];
          if (!Object.keys(state.hiddenLocalAccounts).length) delete state.hiddenLocalAccounts;
        }
      }
      if (row?.disabled || state.disabledAccounts[family]) {
        const ids = state.disabledAccounts[family] ??= [];
        membership(ids, id, !!row?.disabled);
        if (!ids.length) delete state.disabledAccounts[family];
      }
      if (row?.maxRuns !== undefined) {
        if (state.accountMaxRuns?.[key] === undefined) overrides++;
        (state.accountMaxRuns ??= {})[key] = row.maxRuns;
      } else if (state.accountMaxRuns?.[key] !== undefined) {
        delete state.accountMaxRuns[key];
        overrides--;
        if (!overrides) delete state.accountMaxRuns;
      }
      if (state.quotaPanelAccounts && !event.panelInitialized) membership(state.quotaPanelAccounts, key, !!row?.shown);
    }
    for (const family of event.active) state[listField[family]].active = delta.active[family];
    for (const group of event.delegates) {
      const id = delta.delegateDefaults[group];
      if (id) state.delegateDefaultAccounts[group] = id;
      else delete state.delegateDefaultAccounts[group];
    }
    revision = delta.revision;
    if (removed) onRemoval?.();
  }

  return db.subscribe(event => {
    try {
      if (event.revision <= revision) return;
      const delta = event.revision === revision + 1 ? db.readCommit(event) : undefined;
      if (delta?.revision === event.revision) update(event, delta);
      else {
        const snapshot = db.snapshot();
        installFields(state, accountFields(snapshot));
        index(snapshot);
        // 跳版可能漏过了移除提交。
        onRemoval?.();
      }
    } catch {
      // 数据库已提交，不能把同步失败伪装成可重试事务。
      onError();
    }
  });
}
