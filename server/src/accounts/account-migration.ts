import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  ACCOUNT_FAMILIES, DEFAULT_DELEGATE_MAX_RUNS, DELEGATE_MAX_RUNS_LIMIT, MODEL_ALIASES,
  isAccountFamily, isDelegateAccountGroup, type AccountFamily, type AccountPlace, type ApiModelMap, type ApiAuthType, type KiroLoginMethod,
} from '@cosyee/shared';
import type { PersistedState, PiStoredAccount, StoredAccount } from '../workspaces.js';
import { normalizeDir, pathKey } from '../paths.js';
import { isSafeId } from '../engine/shared/pathIds.js';
import { API_FILE, normalizeApiTag, normalizeModelMap, type ApiGroupMaps } from './api-config.js';

export type LocalFamily = 'claude' | 'agy' | 'codex';
export const localFamilies: LocalFamily[] = ['claude', 'agy', 'codex'];
export const listField = {
  claude: 'accounts', agy: 'agyAccounts', codex: 'codexAccounts', codebuddy: 'codebuddyAccounts',
  dsh: 'dshAccounts', pi: 'piAccounts',
} as const;

// 故意没有 accounts.sessions：旧 pins 的转换仍归 StateStore.sanitize。
export type AccountFields = Pick<PersistedState,
  'agyAccounts' | 'codexAccounts' | 'codebuddyAccounts' | 'dshAccounts' | 'piAccounts' |
  'delegateDefaultAccounts' | 'disabledAccounts' | 'quotaPanelAccounts' | 'accountMaxRuns' | 'hiddenLocalAccounts'
> & { accounts: Pick<PersistedState['accounts'], 'list' | 'active'> };
export interface AccountLegacy {
  raw: unknown;
  sanitized: AccountFields;
  /** 显式位置；null 仅用于确知没有旧组文件的新安装或测试。 */
  groupsFile: string | null;
  defaultDirs?: Partial<Record<LocalFamily, string>>;
  /** 可选运行位置快照（恢复含位置数据的备份时传入）；旧备份不含此项，按未填处理。 */
  places?: Record<string, AccountPlace>;
  vmIds?: Record<string, string>;
}
export interface AccountApi {
  kind: 'api' | 'kiro' | 'codebuddy';
  authType?: ApiAuthType;
  origin?: string;
  kiroMethod?: KiroLoginMethod;
  kiroEmail?: string;
  codebuddyAccountId?: string;
  tag?: string;
  models?: ApiModelMap;
  modelsCustom?: boolean;
}
export interface AccountRollback {
  version: 1;
  migrationId?: string;
  fields: AccountFields;
  api: Array<{ id: string; config: AccountApi }>;
  groups: ApiGroupMaps;
  places?: Record<string, AccountPlace>;
  vmIds?: Record<string, string>;
}

export function accountVmId(value: unknown): string {
  check(typeof value === 'string' && value.length > 0 && value.length <= 128 && value.trim() === value && !value.includes('\0'));
  return value;
}

export function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('账号元数据校验失败');
}
function object(value: unknown): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}
function optional(value: unknown) { return value === undefined ? {} : object(value); }

/** 与 workspaces 的首次导入一致：有效 delegate 优先，否则按 kind 迁移，忽略旧 mode。 */
export function usesLegacyKind(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('kind' in value) || value.kind === undefined) return false;
  const delegate = 'delegate' in value ? value.delegate : undefined;
  return !delegate || typeof delegate !== 'object' || Array.isArray(delegate);
}

export function natural(value: unknown): number {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
  return value;
}
export function text(value: unknown, max: number): string {
  check(typeof value === 'string' && value.length <= max && !/[\x00-\x1f\x7f]/.test(value));
  // 展示字段也不接受 URL、授权头、常见密钥格式和内嵌对象。
  check(!/:\/\/|[{}]|\b(?:bearer\s+|(?:token|api[_-]?key|password|secret|authorization)\s*[:=]|sk-[\w-]{6,}|gh[pousr]_|eyJ[\w-]+\.)/i.test(value));
  return value;
}
function validBinding(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9]{4,32}$/.test(value);
}
export function accountId(value: unknown): string {
  check(validBinding(value));
  return value;
}
export function panelKey(value: unknown): string {
  check(typeof value === 'string');
  const [family, id, ...tail] = value.split(':');
  check(isAccountFamily(family) && !tail.length && accountId(id));
  return value;
}
export function runs(value: unknown): number | null {
  if (value === null || value === DEFAULT_DELEGATE_MAX_RUNS) return null;
  const n = natural(value);
  check(n >= 1 && n <= DELEGATE_MAX_RUNS_LIMIT);
  return n;
}
export function directory(value: unknown): string {
  const dir = text(value, 32767);
  check(path.isAbsolute(dir));
  return dir;
}
export function directoryKey(dir: string) { return pathKey(normalizeDir(dir)); }
export function hash(value: unknown): string {
  check(typeof value === 'string' && /^[0-9a-f]{64}$/.test(value));
  return value;
}
export function stored(family: AccountFamily, input: unknown): StoredAccount | PiStoredAccount {
  const a = object(input);
  const id = accountId(a.id);
  check(id !== 'default');
  const base: StoredAccount = {
    id, dir: directory(a.dir), createdAt: natural(a.createdAt ?? 0), label: text(a.label ?? '', 40),
  };
  if (a.identityHash !== undefined) base.identityHash = hash(a.identityHash);
  if (a.source !== undefined) {
    check(family === 'codebuddy' && (a.source === 'browser' || a.source === 'importLocal'));
    base.source = a.source;
  }
  if (family !== 'pi') return base;
  const provider = text(a.provider, 64);
  check(/^[a-z0-9][a-z0-9._-]*$/.test(provider));
  check(a.authType === 'apiKey' || a.authType === 'oauth' || a.authType === 'custom');
  const pi: PiStoredAccount = { ...base, provider, authType: a.authType };
  if (a.baseUrl !== undefined) {
    check(typeof a.baseUrl === 'string' && a.baseUrl.length <= 500 && /^https?:\/\//i.test(a.baseUrl));
    const url = new URL(a.baseUrl);
    // Pi 的展示字段只需要主机名，路径也可能带凭据。
    pi.baseUrl = `${url.protocol}//${text(url.host, 255)}`;
  }
  return pi;
}

export function groupTag(value: unknown): string {
  const tag = normalizeApiTag(value);
  check(tag && tag === value && tag !== '__proto__');
  return text(tag, 16);
}
/** 只接受模型映射的固定形状；禁止 normalizeModelMap 静默截掉条目。{} 与未配置分开。 */
export function modelMap(value: unknown): ApiModelMap {
  const raw = object(value);
  const map = normalizeModelMap(raw) ?? {};
  for (const [key, target] of Object.entries(optional(raw.alias))) {
    check(MODEL_ALIASES.some(a => a === key) && target && map.alias?.[key as keyof typeof map.alias]);
  }
  if (raw.fallback !== undefined) check(map.fallback);
  if (raw.extra !== undefined) check(Array.isArray(raw.extra) && raw.extra.length === (map.extra?.length ?? 0));
  if (map.fallback) text(map.fallback, 120);
  for (const t of [...Object.values(map.alias ?? {}), ...(map.extra ?? [])]) {
    text(t.id, 120);
    if (t.label) text(t.label, 40);
  }
  return map;
}
export function apiProjection(value: unknown): AccountApi {
  const raw = object(value);
  check(raw.kind === 'api' || raw.kind === 'kiro' || raw.kind === 'codebuddy');
  const cfg: AccountApi = { kind: raw.kind };
  if (raw.authType !== undefined) {
    check(raw.authType === 'apiKey' || raw.authType === 'authToken');
    cfg.authType = raw.authType;
  }
  if (raw.origin != null && raw.origin !== '') {
    check(typeof raw.origin === 'string' && /^https?:\/\//i.test(raw.origin));
    const url = new URL(raw.origin);
    cfg.origin = `${url.protocol}//${text(url.host, 255)}`;
  }
  if (raw.kind === 'kiro') {
    if (raw.kiroMethod !== undefined) {
      check(['google', 'github', 'builderId', 'idc', 'kiroIde', 'kiroCli', 'apiKey'].includes(raw.kiroMethod as string));
      cfg.kiroMethod = raw.kiroMethod as KiroLoginMethod;
    }
    if (typeof raw.kiroEmail === 'string' && /^[^\s@:]+@[^\s@:]+$/.test(raw.kiroEmail.trim())) {
      cfg.kiroEmail = text(raw.kiroEmail.trim(), 200);
    }
  }
  if (raw.kind === 'codebuddy' && raw.codebuddyAccountId !== undefined) {
    check(typeof raw.codebuddyAccountId === 'string' && /^[a-z0-9]{1,32}$/.test(raw.codebuddyAccountId));
    cfg.codebuddyAccountId = raw.codebuddyAccountId;
  }
  if (raw.tag !== undefined) {
    const tag = normalizeApiTag(raw.tag);
    check(tag !== null);
    cfg.tag = tag === '' ? '' : groupTag(tag);
  }
  if (raw.models != null) cfg.models = modelMap(raw.models);
  if (raw.modelsCustom != null) {
    check(typeof raw.modelsCustom === 'boolean');
    cfg.modelsCustom = raw.modelsCustom;
  }
  return cfg;
}
function readObject(file: string): Record<string, unknown> | undefined {
  check(path.isAbsolute(file));
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!info) return;
  check(info.isFile() && info.size <= 4 * 1024 * 1024);
  return object(JSON.parse(fs.readFileSync(file, 'utf8')));
}
function readApi(dir: string): AccountApi | undefined {
  const raw = readObject(path.join(dir, API_FILE));
  if (!raw) return;
  check(typeof raw.apiKey === 'string' && raw.apiKey.length);
  let kind: AccountApi['kind'] = 'api';
  let kiroMethod: unknown, kiroEmail: unknown, codebuddyAccountId: unknown;
  if (raw.kiro != null) {
    const k = object(raw.kiro);
    check(k.method !== undefined);
    kiroMethod = k.method;
    if (k.port !== undefined) check(natural(k.port) >= 1 && natural(k.port) <= 65535);
    else { natural(k.credentialId); natural(k.keyId); kiroEmail = k.email; }
    kind = 'kiro';
  } else if (raw.codebuddy != null) {
    codebuddyAccountId = object(raw.codebuddy).accountId;
    check(codebuddyAccountId !== undefined);
    kind = 'codebuddy';
  }
  const cfg = apiProjection({
    kind, models: raw.models, modelsCustom: raw.modelsCustom, tag: raw.tag,
    authType: raw.authType === 'authToken' ? 'authToken' : 'apiKey', origin: raw.baseUrl,
    kiroMethod, kiroEmail, codebuddyAccountId,
  });
  // 普通 API 的旧文件没有标记时，已有的非空映射视为单独配置。
  if (kind === 'api' && cfg.models && Object.keys(cfg.models).length && cfg.modelsCustom === undefined) cfg.modelsCustom = true;
  return cfg;
}

export function emptyFields(): AccountFields {
  return {
    accounts: { list: [], active: null }, agyAccounts: { list: [], active: null },
    codexAccounts: { list: [], active: null }, codebuddyAccounts: { list: [], active: null },
    dshAccounts: { list: [], active: null }, piAccounts: { list: [], active: null },
    delegateDefaultAccounts: {}, disabledAccounts: {},
  };
}
function projectFields(input: unknown): AccountFields {
  const raw = object(input);
  const out = emptyFields();
  for (const family of ACCOUNT_FAMILIES) {
    const field = listField[family];
    const bucket = optional(raw[field]);
    const list = bucket.list === undefined ? [] : bucket.list;
    check(Array.isArray(list));
    const seen = new Set<string>();
    for (const entry of list) {
      const a = stored(family, entry);
      check(!seen.has(a.id));
      seen.add(a.id);
      (out[field].list as StoredAccount[]).push(a);
    }
    if (bucket.active != null && bucket.active !== 'default') {
      const id = accountId(bucket.active);
      check(seen.has(id));
      out[field].active = id;
    } else if (bucket.active === 'default') check(localFamilies.includes(family as LocalFamily));
  }
  for (const [group, id] of Object.entries(optional(raw.delegateDefaultAccounts))) {
    check(isDelegateAccountGroup(group));
    out.delegateDefaultAccounts[group] = accountId(id);
  }
  for (const [family, ids] of Object.entries(optional(raw.disabledAccounts))) {
    check(isAccountFamily(family) && Array.isArray(ids));
    if (ids.length) out.disabledAccounts[family] = [...new Set(ids.map(accountId))].sort();
  }
  if (raw.quotaPanelAccounts !== undefined) {
    check(Array.isArray(raw.quotaPanelAccounts));
    out.quotaPanelAccounts = [...new Set(raw.quotaPanelAccounts.map(panelKey))].sort();
  }
  for (const [key, value] of Object.entries(optional(raw.accountMaxRuns))) {
    check(value !== null);
    const max = runs(value);
    if (max !== null) (out.accountMaxRuns ??= {})[panelKey(key)] = max;
  }
  for (const [family, value] of Object.entries(optional(raw.hiddenLocalAccounts))) {
    check((family === 'claude' || family === 'codex') && typeof value === 'string');
    const identity = text(value.trim(), 256);
    check(identity);
    (out.hiddenLocalAccounts ??= {})[family] = identity;
  }
  return out;
}

function claudeDelegateGroup(cfg?: AccountApi) {
  return !cfg ? 'claude' : cfg.kind === 'kiro' ? 'kiro' : 'api';
}

export function legacyClaudeGroup(dir: string) {
  return claudeDelegateGroup(readApi(dir));
}

/** 文件 I/O 全部在开启写事务之前完成。只按已登记的 Claude 目录找单个文件，不枚举根目录。 */
export function prepareLegacy(legacy: AccountLegacy): AccountRollback {
  const fields = projectFields(legacy.sanitized);
  const original = projectFields(legacy.raw);
  // sanitize 可能还从旧版路线迁移出额外默认值；不能覆盖原本明确指定的值。
  const explicit = original.delegateDefaultAccounts;
  original.delegateDefaultAccounts = { ...fields.delegateDefaultAccounts, ...explicit };
  check(isDeepStrictEqual(original, fields));
  const source = object(legacy.raw);
  const raw = optional(source.accounts);
  const clean = object(legacy.sanitized.accounts);
  const ids = new Set(['default', ...fields.accounts.list.map(a => a.id)]);
  const sessions = optional(raw.sessions);
  for (const [sid, pin] of Object.entries(optional(raw.pins))) {
    const p = object(pin);
    check(isSafeId(sid) && (p.kind === 'pin' || p.kind === 'once') && ids.has(accountId(p.account)));
    const expected = p.kind === 'once' && Object.hasOwn(sessions, sid) && validBinding(sessions[sid]) ? sessions[sid] : p.account;
    check(optional(clean.sessions)[sid] === expected);
  }
  const api: AccountRollback['api'] = [];
  for (const a of fields.accounts.list) {
    const config = readApi(a.dir);
    if (config) api.push({ id: a.id, config });
  }
  const claudeGroup = (id: string) => {
    const cfg = api.find(a => a.id === id)?.config;
    return claudeDelegateGroup(cfg);
  };
  const unregistered = (id: string) => id !== 'default' &&
    ACCOUNT_FAMILIES.every(family => !fields[listField[family]].list.some(a => a.id === id));
  const subagent = optional(raw.subagent).claude;
  // 旧 /api/accounts/subagent 把主族各类型都写入 claude。仅首次导入按已登记账号的 API 元数据归组。
  const legacyClaude = explicit.claude;
  if (legacyClaude && legacyClaude !== 'default' && ids.has(legacyClaude)) {
    const group = claudeGroup(legacyClaude);
    if (group !== 'claude') {
      const prior = fields.delegateDefaultAccounts[group];
      if (prior !== undefined && prior !== legacyClaude) {
        // 不裁决两个显式默认；只有可追溯且同组的旧兜底或路线推导值才让位。
        check(!Object.hasOwn(explicit, group) && claudeGroup(prior) === group &&
          (prior === subagent || fromLegacyRoute('claude', prior)));
      }
      fields.delegateDefaultAccounts[group] = legacyClaude;
      delete fields.delegateDefaultAccounts.claude;
    }
  }
  if (subagent !== undefined) {
    const id = accountId(subagent);
    // 旧兜底只认已登记 Claude；仅在别族出现不是已失效的旧 ID。
    if (ids.has(id)) fields.delegateDefaultAccounts[claudeGroup(id)] ??= id;
    else check(unregistered(id));
  }
  // 核验旧路线来源，不把任意 sanitize 差异当成可丢弃的默认。
  function fromLegacyRoute(group: string, id: string): boolean {
    const matches = (value: unknown) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      const route = object(value);
      return route.group === undefined && route.backend === group && route.accountId === id;
    };
    const routed = (settings: Record<string, unknown>) => {
      const delegate = optional(settings.delegate);
      return matches(delegate.default) || Object.values(optional(delegate.agents)).some(matches);
    };
    const settings = optional(source.subagents);
    if (usesLegacyKind(settings)) {
      if (settings.kind === 'claude' && group === 'claude' && subagent === id) return true;
    } else if (routed(settings)) return true;
    return typeof source.currentProfile === 'string' && Object.entries(optional(source.toolProfiles)).some(([name, profile]) =>
      name.length > 0 && name.length <= 64 && routed(optional(object(profile).subagents)));
  }
  for (const [group, id] of Object.entries(fields.delegateDefaultAccounts)) {
    check(isDelegateAccountGroup(group));
    const family = isAccountFamily(group) ? group : 'claude';
    if (id === 'default' ? localFamilies.some(f => f === family) : fields[listField[family]].list.some(a => a.id === id)) {
      if (family === 'claude') {
        const expected = claudeGroup(id);
        check(group === expected || (group === 'kirocli' && expected === 'kiro'));
      }
      continue;
    }
    // kirocli 也是旧路线后端，但 api / kiro 只能由已登记的 Claude 账号推导。
    check(!Object.hasOwn(explicit, group) && group !== 'api' && group !== 'kiro' && unregistered(id) && fromLegacyRoute(group, id));
    delete fields.delegateDefaultAccounts[group];
  }
  const groups: ApiGroupMaps = {};
  if (legacy.groupsFile !== null) {
    for (const [tag, value] of Object.entries(readObject(legacy.groupsFile) ?? {})) {
      groups[groupTag(tag)] = { models: modelMap(object(value).models) };
    }
  }
  let places: Record<string, AccountPlace> | undefined;
  if (legacy.places !== undefined) {
    for (const [k, value] of Object.entries(object(legacy.places))) {
      panelKey(k);
      check(value === 'host' || value === 'vm');
      (places ??= {})[k] = value;
    }
  }
  let vmIds: Record<string, string> | undefined;
  if (legacy.vmIds !== undefined) {
    for (const [k, value] of Object.entries(object(legacy.vmIds))) {
      check(places?.[k] === 'vm');
      (vmIds ??= {})[k] = accountVmId(value);
    }
  }
  return { version: 1, fields, api, groups, ...(places ? { places } : {}), ...(vmIds ? { vmIds } : {}) };
}

export { projectFields };

function diskRecord(value: unknown) {
  const record = object(value);
  check(Object.getPrototypeOf(record) === Object.prototype || Object.getPrototypeOf(record) === null);
  for (const key of Reflect.ownKeys(record)) {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    check(typeof key === 'string' && descriptor?.enumerable && 'value' in descriptor);
  }
  return record;
}

/** 与 stateForDisk 的切库边界一致；历史绑定只检查格式，不能按现存账号过滤。 */
export function rollbackBindings(current: unknown, migrationId: string) {
  const raw = diskRecord(current);
  if ('migrationId' in raw) {
    check(Object.hasOwn(raw, 'migrationId') && raw.migrationId === migrationId);
    const accounts = diskRecord(raw.accounts);
    check(Object.hasOwn(raw, 'accounts') && Object.hasOwn(accounts, 'sessions'));
    check(!['agyAccounts', 'codexAccounts', 'codebuddyAccounts', 'dshAccounts', 'piAccounts', 'delegateDefaultAccounts',
      'disabledAccounts', 'quotaPanelAccounts', 'accountMaxRuns', 'hiddenLocalAccounts'].some(k => k in raw));
    check(!['list', 'active', 'pins', 'mode', 'subagent'].some(k => k in accounts));
    for (const [sid, id] of Object.entries(diskRecord(accounts.sessions))) check(isSafeId(sid) && validBinding(id));
    return { ...accounts };
  }
  // 仅低层兼容未切库的旧输入。
  const previous = { ...optional(raw.accounts) };
  if (previous.pins !== undefined) {
    // 回退时 sessions 可能比残留 pin 更新。先转成绑定，再以最新合法绑定为准；保留已移除账号的合法 ID。
    const sessions = { ...optional(previous.sessions) };
    for (const [sid, pin] of Object.entries(object(previous.pins))) {
      const p = object(pin);
      check(isSafeId(sid) && (p.kind === 'pin' || p.kind === 'once') && validBinding(p.account));
      if (!Object.hasOwn(sessions, sid) || !validBinding(sessions[sid])) {
        Object.defineProperty(sessions, sid, { value: p.account, enumerable: true, configurable: true, writable: true });
      }
    }
    previous.sessions = sessions;
    delete previous.pins;
  }
  delete previous.subagent;
  return previous;
}
