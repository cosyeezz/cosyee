import fs from 'node:fs';
import { familyOfKind } from '@cosyee/shared';
import { accountAuth, type AccountEngine } from '../vm/accountProtocol.js';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import {
  ACCOUNT_FAMILIES, ACCOUNT_KIND_FAMILY, familyForGroup, isAccountFamily, isDelegateAccountGroup,
  type AccountFamily, type AccountPlace, type ApiModelMap, type DelegateAccountGroup,
} from '@cosyee/shared';
import type { PiStoredAccount, StoredAccount } from '../workspaces.js';
import type { ApiGroupMaps } from './api-config.js';
import { mergeObservation, type AccountObservation, type ObservationSample } from './account-observation.js';
import {
  accountId, accountVmId, apiProjection, check, directory, directoryKey, emptyFields, groupTag, hash,
  listField, localFamilies, modelMap, natural, panelKey, prepareLegacy, projectFields, rollbackBindings, runs, stored, text,
  type AccountApi, type AccountFields, type AccountLegacy, type AccountRollback, type LocalFamily,
} from './account-migration.js';
import { resolveDirectoryPlace, type DirectoryPlace } from './isolated.js';
import { delegatePoolFor } from './sources/claude.js';
import { accountSource, canHideLocal } from './sources/index.js';
import { kindOfRecord, recordAuthClass } from './record-kind.js';
import { modelSchema, ModelCatalogStore } from './modelCatalogStore.js';
import type { DelegateModelList } from '@cosyee/shared';
export type { AccountApi, AccountFields, AccountLegacy, AccountRollback } from './account-migration.js';

export interface AccountDatabaseOptions {
  file: string;
  legacy?: AccountLegacy;
  /** state 已记录切库后必须置 true；即使数据库、旁标和备份同时丢失也不得重建。 */
  requireMigrated?: boolean;
  expectedMigrationId?: string;
}
export interface AccountKey { family: AccountFamily; id: string }
/** 新增非隔离账号检查同编号已有网络绑定时的三态结果：没绑节点、绑了节点、网络配置读不出。 */
export type NodeBindingStatus = 'none' | 'node' | 'unreadable';
export interface DisplayGroup extends AccountKey { name: string; position: number }
/** 服务端内部行，不是下发 DTO。默认账号不进 legacy.list，可能没有独立目录。 */
export interface GuestLoginMetadata {
  label: string; identityHash?: string; api?: AccountApi;
  piProvider?: string;
  origin?: { id: string; generation: number };
}
export interface GuestIntent {
  engine: AccountEngine; vmId: string; accountId: string; txId: string; operation: 'login' | 'purge';
  metadata?: GuestLoginMetadata;
}
export interface AccountRecord extends AccountKey {
  guest?: { engine: AccountEngine; accountId: string; vmId: string; generation: number };
  /** 仅不允许使用目录时附带：未核实、无效或与所选位置不符。 */
  directoryPlace?: DirectoryPlace | 'pending';
  dir: string | null;
  label: string;
  createdAt: number;
  position: number;
  generation: number;
  removedAt: number | null;
  identityHash?: string;
  source?: StoredAccount['source'];
  provider?: string;
  authType?: PiStoredAccount['authType'];
  baseUrl?: string;
  hiddenIdentity?: string;
  disabled: boolean;
  maxRuns?: number;
  shown: boolean;
  displayGroup?: string;
  place?: AccountPlace;
  vmId?: string;
  movedTo?: string;
  api?: AccountApi;
  observation?: AccountObservation;
}
export interface AccountSnapshot {
  revision: number;
  accounts: AccountRecord[];
  active: Record<AccountFamily, string | null>;
  delegateDefaults: AccountFields['delegateDefaultAccounts'];
  displayGroups: DisplayGroup[];
  groups: ApiGroupMaps;
  quotaPanelAccounts?: string[];
}
export interface AccountPatch {
  label?: string;
  position?: number;
  identityHash?: string | null;
  /** 仅 CodeBuddy。重登时若 identityHash 不变，需在同批显式 invalidate 一次。 */
  source?: StoredAccount['source'];
  /** 仅 Pi。认证展示字段不额外递增代次；baseUrl 只接受 HTTP(S) origin，null 清除。 */
  authType?: PiStoredAccount['authType'];
  baseUrl?: string | null;
  disabled?: boolean;
  maxRuns?: number | null;
  displayGroup?: string | null;
  place?: AccountPlace;
  vmId?: string;
}
export type AccountChange =
  | { op: 'publishGuest'; txId: string; generation: number }
  | { op: 'add'; family: AccountFamily; account: StoredAccount | PiStoredAccount; api?: AccountApi; place?: AccountPlace; vmId?: string; directoryPlace?: DirectoryPlace }
  | { op: 'patch'; key: AccountKey; patch: AccountPatch }
  | { op: 'remove'; key: AccountKey; at: number }
  /** 恢复已软移除的账号行，或解除隐藏的本机默认账号行（用于换位置复用目标处尚有效的旧登录目录）。 */
  | { op: 'restore'; key: AccountKey; directoryPlace?: DirectoryPlace; place?: AccountPlace; vmId?: string; label?: string; identityHash?: string | null }
  /** 单事务将 from 软移除（或对支持隐藏的本机默认账号设为隐藏）并指向 to，同时迁移默认、委派默认与（可选）属性。 */
  | {
    op: 'replaceMoved';
    from: AccountKey;
    to: AccountKey;
    at: number;
    hideIdentity?: string;
    /** 为 true 时保留 to 既有属性（分组/并发上限/停用/显示名单），仅迁移 from 的默认与委派默认 */
    preserveTargetAttributes?: boolean;
  }
  /** 仅供外部目录清理成功后调用。 */
  | { op: 'purge'; key: AccountKey; generation: number }
  /** identityHash 仅在解除隐藏时登记；已可见的本机换号用 patch。 */
  | { op: 'hideLocal'; family: 'claude' | 'codex'; identity: string | null; identityHash?: string }
  | { op: 'active'; family: AccountFamily; id: string | null }
  | { op: 'delegate'; group: DelegateAccountGroup; id: string | null }
  | { op: 'displayGroup'; value: DisplayGroup }
  | { op: 'deleteGroup'; family: AccountFamily; id: string }
  | { op: 'shown'; key: AccountKey; shown: boolean; allKeys?: readonly string[] }
  | { op: 'api'; key: AccountKey; config: AccountApi | null; identityHash?: string | null }
  /** 仅供余额查询复核原代次、凭据和分组绑定后校正展示邮箱；重登仍走 api / invalidate。 */
  | { op: 'kiroEmail'; key: AccountKey; generation: number; email: string }
  | { op: 'groupModels'; tag: string; models: ApiModelMap | null }
  | { op: 'invalidate'; key: AccountKey }
  /** 仅在运行态投影确有变化时提交，不代表新观测或身份失效。 */
  | { op: 'invalidateProjection'; key: AccountKey; generation: number; families?: never }
  | { op: 'invalidateProjection'; families: readonly AccountFamily[]; key?: never; generation?: never }
  | { op: 'observe'; key: AccountKey; generation: number; value: ObservationSample }
  | { op: 'place'; key: AccountKey; place: AccountPlace; vmId?: string }
  | { op: 'seedPlaces'; entries: ReadonlyArray<{ key: AccountKey; place: AccountPlace; vmId?: string }> }
  | { op: 'bindLegacyVm'; keys: readonly AccountKey[]; vmId: string };
export interface AccountCommit {
  revision: number;
  keys: AccountKey[];
  places?: AccountKey[];
  projectionKeys?: AccountKey[];
  projectionFamilies?: AccountFamily[];
  active: AccountFamily[];
  delegates: DelegateAccountGroup[];
  tags: string[];
  displayGroups: AccountKey[];
  panelInitialized: boolean;
}

// 只为候选查询补索引；来源保护与查重共用一个索引，前者必须包含墓碑。
const LOOKUP_INDEXES = {
  account_codebuddy_ref: "(codebuddy_id) WHERE family='claude' AND codebuddy_id IS NOT NULL",
  account_api_origin: "(api_origin,position,id) WHERE family='claude' AND kind='api' AND removed IS NULL AND api_origin IS NOT NULL",
  account_api_official: "(family,kind,position,id) WHERE family='claude' AND kind='api' AND removed IS NULL AND api_origin IS NULL",
  account_claude_kind: "(family,kind,position,id) WHERE family='claude' AND removed IS NULL AND (kind IS NULL OR kind='kiro')",
};
const lookupIndexSql = Object.entries(LOOKUP_INDEXES).map(([name, columns]) => ({
  name, sql: `CREATE INDEX ${name} ON accounts${columns};`,
}));

// models 只存 normalizeModelMap 重建的有界映射；不接受任意配置、响应或 state JSON。
const cleanupJournal = `CREATE TABLE IF NOT EXISTS guest_cleanup (
  engine TEXT NOT NULL, account_id TEXT NOT NULL, dir TEXT NOT NULL, PRIMARY KEY(engine,account_id)
) STRICT;`;
const guestJournal = `CREATE TABLE guest_intents (
  engine TEXT NOT NULL, family TEXT NOT NULL, vm_id TEXT NOT NULL, account_id TEXT NOT NULL, tx_id TEXT PRIMARY KEY,
  operation TEXT NOT NULL CHECK(operation IN ('login','purge')), metadata TEXT CHECK(json_valid(metadata)), UNIQUE(family,account_id)
) STRICT;`;
const SCHEMA = `
  ${guestJournal}
  CREATE TABLE metadata (singleton INTEGER PRIMARY KEY CHECK(singleton=1), migration TEXT NOT NULL, backup_digest TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision>=1), panel INTEGER NOT NULL DEFAULT 0) STRICT;
  CREATE TABLE reserved_ids (family TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(family,id)) STRICT;
  CREATE TABLE display_groups (family TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL, position INTEGER NOT NULL,
    PRIMARY KEY(family,id)) STRICT;
  CREATE TABLE accounts (
    family TEXT NOT NULL, id TEXT NOT NULL, dir TEXT, dir_key TEXT, label TEXT NOT NULL, created INTEGER NOT NULL,
    position INTEGER NOT NULL, generation INTEGER NOT NULL DEFAULT 1, removed INTEGER, identity_hash TEXT,
    source TEXT, provider TEXT, auth_type TEXT, origin TEXT, hidden TEXT, disabled INTEGER NOT NULL DEFAULT 0,
    max_runs INTEGER, display_group TEXT, directory_place TEXT, vm_id TEXT, place TEXT CHECK(place IS NULL OR place IN ('host','vm')),
    moved_to TEXT,
    kind TEXT, tag TEXT, models TEXT CHECK(models IS NULL OR json_valid(models)), custom INTEGER,
    api_auth TEXT, api_origin TEXT, kiro_method TEXT, kiro_email TEXT, codebuddy_id TEXT,
    effective_tag TEXT GENERATED ALWAYS AS (COALESCE(tag, CASE kind WHEN 'kiro' THEN 'kiro' WHEN 'codebuddy' THEN 'wb' END)) VIRTUAL,
    guest_generation INTEGER, guest_engine TEXT,
    FOREIGN KEY(family,display_group) REFERENCES display_groups(family,id),
    PRIMARY KEY(family,id), CHECK(
      (guest_generation IS NULL AND guest_engine IS NULL AND (id='default' OR dir IS NOT NULL)) OR
      (guest_generation IS NOT NULL AND guest_generation>0 AND guest_engine IS NOT NULL AND id!='default'
       AND (${Object.keys(accountAuth).map(engine => `(guest_engine='${engine}' AND family='${familyOfKind(engine as AccountEngine)}')`).join(' OR ')})
       AND place IS 'vm' AND vm_id IS NOT NULL AND dir IS NULL AND dir_key IS NULL AND directory_place IS NULL))
  ) STRICT;
  CREATE UNIQUE INDEX account_dirs ON accounts(dir_key);
  CREATE INDEX account_identity ON accounts(family,identity_hash) WHERE removed IS NULL;
  CREATE INDEX account_order ON accounts(family,position,id) WHERE removed IS NULL;
  CREATE INDEX account_tag ON accounts(effective_tag) WHERE removed IS NULL;
  CREATE INDEX account_display ON accounts(family,display_group);
  ${lookupIndexSql.map(index => index.sql).join('\n  ')}
  CREATE TABLE active (family TEXT PRIMARY KEY, id TEXT NOT NULL, FOREIGN KEY(family,id) REFERENCES accounts) STRICT;
  CREATE TABLE delegates (name TEXT PRIMARY KEY, family TEXT NOT NULL, id TEXT NOT NULL,
    FOREIGN KEY(family,id) REFERENCES accounts) STRICT;
  -- 旧面板允许留有已移除账号的 key，不因迁移丢失；首次设置时区分显式空与全部显示。
  CREATE TABLE panel (key TEXT PRIMARY KEY) STRICT;
  ${modelSchema}
  CREATE TABLE group_models (tag TEXT PRIMARY KEY, models TEXT NOT NULL CHECK(json_valid(models))) STRICT;
  -- 每键仅当前观测，唯一写入口为 mergeObservation 的白名单投影。
  CREATE TABLE observations (family TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL CHECK(json_valid(value)),
    PRIMARY KEY(family,id), FOREIGN KEY(family,id) REFERENCES accounts ON DELETE CASCADE) STRICT;
`;
const SELECT_ACCOUNT = `SELECT a.*, o.value AS observation,
  ((SELECT panel FROM metadata)=0 OR EXISTS(SELECT 1 FROM panel WHERE key=a.family||':'||a.id)) AS shown
  FROM accounts a LEFT JOIN observations o USING(family,id)`;
type Row = Record<string, string | number | null>;
class Affected {
  keys = new Map<string, AccountKey>();
  places?: Map<string, AccountKey>;
  projectionKeys?: Map<string, AccountKey>;
  projectionFamilies?: Set<AccountFamily>;
  active = new Set<AccountFamily>();
  delegates = new Set<DelegateAccountGroup>();
  tags = new Set<string>();
  displayGroups = new Map<string, AccountKey>();
  group(family: AccountFamily, id: string) { this.displayGroups.set(`${family}:${id}`, { family, id }); }
  panelInitialized = false;
  touch(key: AccountKey) { this.keys.set(keyOf(key), { family: key.family, id: key.id }); }
  touchPlace(key: AccountKey) { (this.places ??= new Map()).set(keyOf(key), { family: key.family, id: key.id }); }
  event(revision: number): AccountCommit | null {
    if (!(this.keys.size || this.places?.size || this.projectionKeys?.size || this.projectionFamilies?.size || this.active.size ||
      this.delegates.size || this.tags.size || this.displayGroups.size || this.panelInitialized)) return null;
    const event: AccountCommit = { revision, keys: [...this.keys.values()], active: [...this.active], delegates: [...this.delegates],
      tags: [...this.tags], displayGroups: [...this.displayGroups.values()], panelInitialized: this.panelInitialized };
    if (this.places?.size) event.places = [...this.places.values()];
    if (this.projectionKeys?.size) event.projectionKeys = [...this.projectionKeys.values()];
    if (this.projectionFamilies?.size) event.projectionFamilies = [...this.projectionFamilies];
    return event;
  }
}
const keyOf = (key: AccountKey) => `${key.family}:${key.id}`;
function keyFrom(r: Row): AccountKey { return { family: r.family as AccountFamily, id: r.id as string }; }
function validKey(key: AccountKey): AccountKey {
  check(isAccountFamily(key.family));
  return { family: key.family, id: accountId(key.id) };
}
function bool(value: unknown) { check(typeof value === 'boolean'); return Number(value); }
function placeValue(value: unknown): AccountPlace { check(value === 'host' || value === 'vm'); return value; }
function groupId(id: string) { check(/^[a-zA-Z0-9_-]+$/.test(text(id, 64))); return id; }
function decodeMap(value: string | number | null) { return modelMap(JSON.parse(value as string)); }
function placementVmId(place: AccountPlace | undefined, vmId: unknown): string | null {
  if (place === 'vm') return accountVmId(vmId);
  check(vmId === undefined);
  return null;
}
function directoryBlock(r: Row): AccountRecord['directoryPlace'] {
  if (r.id === 'default' || r.guest_generation != null) return;
  if (r.directory_place == null || r.directory_place === 'inferred') return 'pending';
  const actual = r.directory_place === 'inferred:host' ? 'host' : r.directory_place === 'inferred:vm' ? 'vm' : r.directory_place;
  if (actual !== 'host' && actual !== 'vm') return 'invalid';
  if (actual !== r.place) return actual;
}
function rowAccount(r: Row): AccountRecord {
  const a: AccountRecord = {
    ...keyFrom(r), dir: r.dir as string | null, label: r.label as string, createdAt: Number(r.created),
    generation: Number(r.generation), position: Number(r.position), removedAt: r.removed as number | null,
    disabled: !!r.disabled, shown: !!r.shown,
  };
  if (r.identity_hash !== null) a.identityHash = r.identity_hash as string;
  if (r.source !== null) a.source = r.source as StoredAccount['source'];
  if (r.provider !== null) a.provider = r.provider as string;
  if (r.auth_type !== null) a.authType = r.auth_type as PiStoredAccount['authType'];
  if (r.origin !== null) a.baseUrl = r.origin as string;
  if (r.max_runs !== null) a.maxRuns = Number(r.max_runs);
  if (r.hidden !== null) a.hiddenIdentity = r.hidden as string;
  if (r.display_group !== null) a.displayGroup = r.display_group as string;
  if (r.place === 'host' || r.place === 'vm') a.place = r.place;
  if (r.place === 'vm' && r.vm_id != null) a.vmId = accountVmId(r.vm_id);
  if (r.guest_generation != null) a.guest = { engine: r.guest_engine as AccountEngine, accountId: a.id, vmId: a.vmId!, generation: Number(r.guest_generation) };
  const block = directoryBlock(r);
  if (block) a.directoryPlace = block;
  if (r.moved_to !== null && r.moved_to !== undefined) a.movedTo = String(r.moved_to);
  if (r.kind !== null) {
    a.api = { kind: r.kind as AccountApi['kind'] };
    if (r.api_auth !== null) a.api.authType = r.api_auth as AccountApi['authType'];
    if (r.api_origin !== null) a.api.origin = String(r.api_origin);
    if (r.kiro_method !== null) a.api.kiroMethod = r.kiro_method as AccountApi['kiroMethod'];
    if (r.kiro_email !== null) a.api.kiroEmail = String(r.kiro_email);
    if (r.codebuddy_id !== null) a.api.codebuddyAccountId = String(r.codebuddy_id);
    if (r.tag !== null) a.api.tag = r.tag as string;
    if (r.models !== null) a.api.models = decodeMap(r.models);
    if (r.custom !== null) a.api.modelsCustom = !!r.custom;
  }
  if (r.observation !== null) a.observation = JSON.parse(String(r.observation)) as AccountObservation;
  return a;
}

/** 纯函数，便于一次快照同时构建旧内存字段和其它本地视图。 */
export function accountFields(snapshot: AccountSnapshot): AccountFields {
  const fields = emptyFields();
  fields.delegateDefaultAccounts = { ...snapshot.delegateDefaults };
  if (snapshot.quotaPanelAccounts) fields.quotaPanelAccounts = [...snapshot.quotaPanelAccounts];
  for (const family of ACCOUNT_FAMILIES) fields[listField[family]].active = snapshot.active[family];
  for (const a of snapshot.accounts) {
    if (a.removedAt !== null) continue;
    if (a.disabled) (fields.disabledAccounts[a.family] ??= []).push(a.id);
    if (a.maxRuns !== undefined) (fields.accountMaxRuns ??= {})[keyOf(a)] = a.maxRuns;
    if (a.hiddenIdentity && canHideLocal(a.family)) {
      (fields.hiddenLocalAccounts ??= {})[a.family] = a.hiddenIdentity;
    }
    if (a.id !== 'default' && !a.guest) (fields[listField[a.family]].list as StoredAccount[]).push(stored(a.family, a));
  }
  for (const ids of Object.values(fields.disabledAccounts)) ids.sort();
  return fields;
}
function rollbackOf(snapshot: AccountSnapshot): AccountRollback {
  const api: AccountRollback['api'] = [];
  const places: Record<string, AccountPlace> = {};
  let vmIds: Record<string, string> | undefined;
  for (const a of snapshot.accounts) {
    if (a.removedAt !== null) continue;
    if (a.api) api.push({ id: a.id, config: a.api });
    if (a.place) places[keyOf(a)] = a.place;
    if (a.vmId) (vmIds ??= {})[keyOf(a)] = a.vmId;
  }
  return Object.keys(places).length
    ? { version: 1, fields: accountFields(snapshot), api, groups: snapshot.groups, places, ...(vmIds ? { vmIds } : {}) }
    : { version: 1, fields: accountFields(snapshot), api, groups: snapshot.groups };
}

// 同一实例两次提交之间的导出共享标志，不持有连接，也不追踪其他实例或进程的写入。
type RollbackBatch = { current: boolean };
const rollbackExports = new WeakMap<AccountRollback, { json: string; batch: RollbackBatch }>();
const rollbackError = '账号回退校验失败';

// 按已知 v1 JSON 树核对；不序列化候选，避免忽略额外字段或调用其 getter / toJSON。
function sameRollbackJson(value: unknown, expected: unknown): boolean {
  if (expected === null || typeof expected !== 'object') return value === expected;
  if (!value || typeof value !== 'object' || Array.isArray(value) !== Array.isArray(expected)) return false;
  if (Object.getPrototypeOf(value) !== Object.getPrototypeOf(expected) ||
      Reflect.ownKeys(value).length !== Reflect.ownKeys(expected).length) return false;
  if (Array.isArray(expected) && (!Array.isArray(value) || value.length !== expected.length)) return false;
  return Object.entries(expected).every(([key, item]) => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    return !!field?.enumerable && 'value' in field && sameRollbackJson(field.value, item);
  });
}

/** 低层仅兼容未改动的原始内存导出。离线回退须在停写后使用 prepareRollback；返回的 state 不带 places，位置数据保留在 rollback.places 里。 */
export function mergeAccountRollback<T extends object>(current: T, rollback: AccountRollback): T & AccountFields {
  try {
    const original = rollbackExports.get(rollback);
    check(original?.batch.current);
    const verified: AccountRollback = JSON.parse(original.json);
    check(sameRollbackJson(rollback, verified));
    check(verified.version === 1 && verified.migrationId && /^[0-9a-f-]{36}$/.test(verified.migrationId));
    const previous = rollbackBindings(current, verified.migrationId);
    const fields = projectFields(verified.fields);
    const accounts = { ...previous, ...fields.accounts };
    const next = { ...current, ...fields, accounts };
    for (const key of ['accountMaxRuns', 'quotaPanelAccounts', 'hiddenLocalAccounts'] as const) {
      if (fields[key] === undefined) delete next[key];
    }
    return next;
  } catch { throw new Error(rollbackError); }
}

// O_EXCL 防止重复初始化或覆盖上次失败留下的证据。只写白名单数据，绝不复制原始文件。
function exclusive(file: string, data: string) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function digest(data: string | Buffer) { return createHash('sha256').update(data).digest('hex'); }
function present(file: string) { return !!fs.lstatSync(file, { throwIfNoEntry: false }); }

export class AccountDatabase {
  private readonly db: DatabaseSync;
  private closed = false;
  private rollbackBatch?: RollbackBatch;
  private readonly listeners = new Set<(event: AccountCommit) => void>();
  readonly migrationId: string;

  /** @deprecated 旧装配兼容。新增行不再根据网络绑定推断位置。 */
  setNodeBindingCheck(_checkFn?: (family: AccountFamily, id: string, apiKind?: string) => NodeBindingStatus): void {}

  constructor({ file, legacy, requireMigrated, expectedMigrationId }: AccountDatabaseOptions) {
    let db: DatabaseSync | undefined;
    try {
      const memory = file === ':memory:';
      check(memory || path.isAbsolute(file));
      const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
      check(typeof sqlite?.DatabaseSync === 'function');
      const backup = `${file}.legacy-v1.json`;
      const marker = `${file}.migrated`;
      const existing = !memory && present(file);
      let seed: AccountRollback | undefined;
      let backupDigest: string;
      if (existing) {
        check(fs.lstatSync(file).isFile() && fs.statSync(file).size > 0 && fs.lstatSync(marker).isFile());
        const mark = JSON.parse(fs.readFileSync(marker, 'utf8'));
        check(mark.version === 1 && typeof mark.migration === 'string' && /^[0-9a-f-]{36}$/.test(mark.migration));
        this.migrationId = mark.migration;
        check(expectedMigrationId === undefined || expectedMigrationId === this.migrationId);
        check(fs.lstatSync(backup).isFile());
        // 摘要与事务内已校验的首次导入内容绑定，绝不用当前账号列表代替备份比对。
        backupDigest = digest(fs.readFileSync(backup));
      } else {
        check(!requireMigrated && expectedMigrationId === undefined && (memory || (legacy && !present(backup) && !present(marker) && !present(`${file}-wal`) && !present(`${file}-shm`))));
        this.migrationId = randomUUID();
        seed = legacy ? prepareLegacy(legacy) : { version: 1, fields: emptyFields(), groups: {}, api: [] };
        const payload = JSON.stringify({ ...seed, migrationId: this.migrationId });
        backupDigest = digest(payload);
        if (!memory) {
          // 首次落盘前确认运行时能实际打开 SQLite；失败不能留下阻止重试的目录、备份或空库。
          const probe = new sqlite.DatabaseSync(':memory:');
          try { probe.exec('SELECT 1'); } finally { probe.close(); }
          fs.mkdirSync(path.dirname(file), { recursive: true });
          exclusive(backup, payload);
          fs.closeSync(fs.openSync(file, 'wx', 0o600));
        }
      }
      this.db = db = new sqlite.DatabaseSync(file);
      db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL');
      if (seed) db.exec('PRAGMA journal_mode=WAL');
      else check(this.one('PRAGMA journal_mode')?.journal_mode === 'wal');
      check(this.one('PRAGMA foreign_keys')?.foreign_keys === 1);
      if (seed) {
        const dirs = legacy?.defaultDirs ?? {};
        this.transaction(true, () => this.importLegacy(seed, dirs, backupDigest));
        if (!memory) exclusive(marker, JSON.stringify({ version: 1, migration: this.migrationId }));
      } else {
        this.transaction(false, () => {
          check(this.one('PRAGMA user_version')?.user_version === 1);
          check(this.one('PRAGMA quick_check(1)')?.quick_check === 'ok' && !this.one('PRAGMA foreign_key_check'));
          const meta = this.one('SELECT migration,backup_digest FROM metadata WHERE singleton=1');
          check(meta?.migration === this.migrationId && meta.backup_digest === backupDigest);
          check(this.revision >= 1);
          // 缺表也必须在启动时失败，而非把空列表当作正常状态。
          for (const name of ['accounts','reserved_ids','active','delegates','display_groups','panel','group_models','observations']) {
            this.one(`SELECT 1 FROM ${name} LIMIT 1`);
          }
          check(this.one("SELECT count(*) AS n FROM accounts WHERE id='default' AND removed IS NULL")?.n === localFamilies.length);
          // 旧 v1 校验和补建共用同一快照；无独立 state 绑定不得升级为写事务。
          const indexes = new Set(this.all("SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name='accounts'").map(r => r.name));
          for (const index of lookupIndexSql) {
            if (indexes.has(index.name)) continue;
            check(expectedMigrationId === this.migrationId);
            this.db.exec(index.sql);
          }
          if (!this.one("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='account_models'")) {
            check(expectedMigrationId === this.migrationId);
            this.db.exec(modelSchema);
          }
          const columns = new Set(this.all('PRAGMA table_info(accounts)').map(r => r.name));
          if (!columns.has('place')) {
            check(expectedMigrationId === this.migrationId);
            this.db.exec("ALTER TABLE accounts ADD COLUMN place TEXT CHECK(place IS NULL OR place IN ('host','vm'))");
          }
          if (!columns.has('vm_id')) {
            check(expectedMigrationId === this.migrationId);
            this.db.exec('ALTER TABLE accounts ADD COLUMN vm_id TEXT');
          }
          if (!columns.has('directory_place')) {
            check(expectedMigrationId === this.migrationId);
            this.db.exec('ALTER TABLE accounts ADD COLUMN directory_place TEXT');
          }
          if (!columns.has('moved_to')) {
            check(expectedMigrationId === this.migrationId);
            this.db.exec('ALTER TABLE accounts ADD COLUMN moved_to TEXT');
          }
        });
      }
      if (!this.one("SELECT 1 FROM pragma_table_info('accounts') WHERE name='guest_engine'") ||
          !this.one("SELECT 1 FROM pragma_table_info('accounts') WHERE name='guest_generation'")) {
        check(expectedMigrationId === this.migrationId);
        // SQLite cannot relax the old directory check in place. Keep child tables intact.
        db.exec('PRAGMA foreign_keys=OFF');
        try {
          this.transaction(true, () => {
            const columns = this.all('PRAGMA table_info(accounts)').map(r => `"${String(r.name).replaceAll('"', '""')}"`).join(',');
            const table = SCHEMA.slice(SCHEMA.indexOf('CREATE TABLE accounts'), SCHEMA.indexOf('CREATE UNIQUE INDEX account_dirs'));
            this.db.exec(table.replace('CREATE TABLE accounts', 'CREATE TABLE next_accounts'));
            const previousJournal = columns.includes('"guest_generation"');
            const projection = previousJournal ? `${columns},CASE WHEN guest_generation IS NOT NULL THEN family END` : columns;
            this.db.exec(`INSERT INTO next_accounts(${columns}${previousJournal ? ',guest_engine' : ''}) SELECT ${projection} FROM accounts;
              DROP TABLE accounts; ALTER TABLE next_accounts RENAME TO accounts;`);
            this.db.exec(SCHEMA.slice(SCHEMA.indexOf('CREATE UNIQUE INDEX account_dirs'), SCHEMA.indexOf('CREATE TABLE active')));
            if (previousJournal) this.db.exec('ALTER TABLE guest_intents RENAME TO old_intents');
            this.db.exec(guestJournal);
            if (previousJournal) this.db.exec(`INSERT INTO guest_intents SELECT 'claude','claude',* FROM old_intents; DROP TABLE old_intents;`);
            check(!this.one('PRAGMA foreign_key_check'));
          });
        } finally { db.exec('PRAGMA foreign_keys=ON'); }
      }
      db.exec(cleanupJournal);
      for (const raw of this.all(SELECT_ACCOUNT + " WHERE a.removed IS NULL AND (a.directory_place IS NULL OR a.directory_place IN ('invalid','inferred')) AND a.dir IS NOT NULL")) {
        this.verifyDirectory(rowAccount(raw));
      }
    } catch {
      db?.close();
      throw new Error('账号库打开或迁移失败；已禁止自动重建，请检查迁移标志及备份');
    }
  }
  private readonly states = new Map<string, 'pending' | 'invalid' | 'missing'>();
  private readonly owners = new Map<string, object>();
  private readonly retries = new Map<string, NodeJS.Timeout>();
  private readonly triggered = new Map<string, number>();
  private resolving = 0;
  private readonly record = (raw: Row) => {
    const row = rowAccount(raw);
    const state = this.states.get(keyOf(row));
    if (state) row.directoryPlace = state === 'pending' ? state : 'invalid';
    return row;
  };
  private readonly checks = new Map<string, Promise<void>>();
  private readonly waiting = new Set<() => void>();
  private readonly running = new Set<Promise<void>>();
  async directoriesReady() { await Promise.all([...this.checks.values(), ...this.running]); }
  directoryReady(key: AccountKey) { return this.checks.get(keyOf(key)); }

  directoryMissing(key: AccountKey) { return this.states.get(keyOf(key)) === 'missing'; }

  retryDirectory(key: AccountKey) {
    const token = keyOf(key), now = Date.now();
    if (this.closed || this.owners.has(token) || now - (this.triggered.get(token) ?? -Infinity) < 30_000) return false;
    const row = this.get(key);
    if (!row?.dir || !row.directoryPlace || row.removedAt !== null) return false;
    this.triggered.set(token, now);
    this.verifyDirectory(row);
    this.notifyDirectory(key);
    return true;
  }

  private notifyDirectory(key: AccountKey) {
    try { this.commit([], undefined, affected => { affected.touch(key); affected.touchPlace(key); }); }
    catch { /* 写锁期间保留内存状态，归属提交成功时再推送。 */ }
  }

  private pump() {
    // 超时解析不能取消；另留八个迟到名额，避免无限积压系统调用。
    while (this.running.size < 8 && this.resolving < 16) {
      const next = this.waiting.values().next().value;
      if (!next) break;
      this.waiting.delete(next); next();
    }
  }

  private verifyDirectory(row: AccountRecord) {
    const { family, id, dir } = row;
    if (!dir || id === 'default' || row.removedAt !== null) return;
    const key = { family, id }, token = keyOf(key), owner = {};
    this.owners.set(token, owner);
    this.states.set(token, 'pending');
    const active = () => !this.closed && this.owners.get(token) === owner;
    let delay = 250, missing = false;
    const save = (actual: DirectoryPlace) => {
      if (!active()) return;
      this.retries.delete(token);
      if (actual === 'invalid') this.states.set(token, missing ? 'missing' : 'invalid');
      else this.states.delete(token);
      try {
        this.commit([], undefined, affected => {
          const current = this.one('SELECT 1 FROM accounts WHERE family=? AND id=? AND dir=? AND removed IS NULL', family, id, dir);
          if (!current) return;
          if (actual !== 'invalid') {
            this.run('UPDATE accounts SET directory_place=? WHERE family=? AND id=?', actual, family, id);
          }
          affected.touch(key);
          affected.touchPlace(key);
        }, true);
        if (active()) this.owners.delete(token);
      } catch {
        if (!active()) return;
        this.states.set(token, 'invalid');
        this.retries.set(token, setTimeout(() => save(actual), delay).unref());
        delay = Math.min(delay * 2, 30_000);
      }
    };
    let start!: () => void;
    const slot = new Promise<void>(resolve => { start = () => { this.running.add(task); this.resolving++; resolve(); }; });
    const task: Promise<void> = slot.then(async () => {
      if (!active()) { this.resolving--; return; }
      let timer: NodeJS.Timeout;
      const timeout = new Promise<void>(done => { timer = setTimeout(() => {
        if (active()) { this.states.set(token, 'invalid'); this.notifyDirectory(key); }
        done();
      }, 5000).unref(); });
      const work = resolveDirectoryPlace(kindOfRecord(row), dir, () => { missing = true; }).then(save).finally(() => {
        clearTimeout(timer); this.resolving--; this.pump();
      });
      await Promise.race([work, timeout]);
    }).finally(() => {
      if (this.checks.get(token) === task) this.checks.delete(token);
      this.running.delete(task);
      this.pump();
    });
    this.checks.set(token, task);
    this.waiting.add(start);
    this.pump();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.checks.clear();
    this.owners.clear();
    for (const timer of this.retries.values()) clearTimeout(timer);
    this.retries.clear();
    this.listeners.clear();
    this.db.close();
  }
  private one(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).get(...args) as Row | undefined; }
  private all(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).all(...args) as Row[]; }
  private run(sql: string, ...args: SQLInputValue[]) { return Number(this.db.prepare(sql).run(...args).changes); }
  private transaction<T>(write: boolean, fn: () => T): T {
    try {
      this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    } catch { throw new Error('账号库不可用或正忙'); }
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch {
      try { this.db.exec('ROLLBACK'); } catch { /* SQLite 可能已经回滚 */ }
      throw new Error(write ? '账号事务失败，未提交' : '账号快照读取失败');
    }
  }
  modelCatalog(key: AccountKey, backend: string = key.family) {
    return new ModelCatalogStore(this.db).read(key, backend);
  }
  modelAliases(key: AccountKey, backend: string = key.family) {
    return new ModelCatalogStore(this.db).aliases(key, backend);
  }
  saveModelCatalog(key: AccountKey, list: DelegateModelList, generation: number, backend: string = key.family) {
    return this.transaction(true, () => new ModelCatalogStore(this.db).save(key, list, generation, backend));
  }
  setModelAlias(key: AccountKey, model: string, alias: string, backend: string = key.family) {
    return this.transaction(true, () => new ModelCatalogStore(this.db).rename(key, model, alias, backend));
  }
  get revision(): number { return natural(this.one('SELECT revision FROM metadata WHERE singleton=1')?.revision); }
  subscribe(listener: (event: AccountCommit) => void): () => void {
    check(!this.closed);
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private importLegacy(seed: AccountRollback, dirs: Partial<Record<LocalFamily, string>>, backupDigest: string) {
    const fields = seed.fields;
    this.db.exec(SCHEMA);
    this.run("INSERT INTO metadata(singleton,migration,backup_digest,revision,panel) VALUES(1,'pending',?,1,?)", backupDigest, Number(!!fields.quotaPanelAccounts));
    for (const family of localFamilies) {
      const dir = dirs[family] === undefined ? null : directory(dirs[family]);
      this.run(`INSERT INTO accounts(family,id,dir,dir_key,label,created,position) VALUES(?,'default',?,?,'',0,0)`,
        family, dir, dir && directoryKey(dir));
    }
    for (const family of ACCOUNT_FAMILIES) {
      const { list, active } = fields[listField[family]];
      list.forEach((a, i) => this.insert(family, a, i + 1));
      if (active) this.run('INSERT INTO active VALUES(?,?)', family, active);
      for (const id of fields.disabledAccounts[family] ?? []) {
        check(this.run('UPDATE accounts SET disabled=1 WHERE family=? AND id=?', family, id));
      }
    }
    for (const [family, value] of Object.entries(fields.hiddenLocalAccounts ?? {})) {
      check(this.run("UPDATE accounts SET hidden=? WHERE family=? AND id='default'", value, family));
    }
    for (const [key, value] of Object.entries(fields.accountMaxRuns ?? {})) {
      check(this.run('UPDATE accounts SET max_runs=? WHERE family=? AND id=?', value, ...key.split(':')));
    }
    for (const key of fields.quotaPanelAccounts ?? []) this.run('INSERT INTO panel VALUES(?)', key);
    for (const [group, id] of Object.entries(fields.delegateDefaultAccounts)) {
      check(isDelegateAccountGroup(group));
      this.run('INSERT INTO delegates VALUES(?,?,?)', group, familyForGroup(group), id);
    }
    for (const a of seed.api) this.setApi(a.id, a.config);
    for (const [tag, v] of Object.entries(seed.groups)) this.run('INSERT INTO group_models VALUES(?,?)', tag, JSON.stringify(v.models));
    for (const [key, value] of Object.entries(seed.places ?? {})) {
      const [family, id] = key.split(':');
      check(family && id && this.run('UPDATE accounts SET place=?,vm_id=? WHERE family=? AND id=? AND removed IS NULL',
        placeValue(value), seed.vmIds?.[key] ?? null, family, id));
    }
    check(!this.one('PRAGMA foreign_key_check') && isDeepStrictEqual(rollbackOf(this.readSnapshot()), seed));
    this.run('UPDATE metadata SET migration=? WHERE singleton=1', this.migrationId);
    this.db.exec('PRAGMA user_version=1');
  }
  private insert(family: AccountFamily, a: StoredAccount, position: number) {
    const pi = a as Partial<PiStoredAccount>;
    this.run(`INSERT INTO accounts(family,id,dir,dir_key,label,created,position,identity_hash,source,provider,auth_type,origin)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`, family, a.id, a.dir, directoryKey(a.dir), a.label, a.createdAt, position,
      a.identityHash ?? null, a.source ?? null, pi.provider ?? null, pi.authType ?? null, pi.baseUrl ?? null);
  }
  private setApi(id: string, cfg: AccountApi | null, family: AccountFamily = 'claude') {
    check(id !== 'default');
    check(this.run(`UPDATE accounts SET kind=?,tag=?,models=?,custom=?,api_auth=?,api_origin=?,kiro_method=?,kiro_email=?,codebuddy_id=?
      WHERE family=? AND id=? AND removed IS NULL`, cfg?.kind ?? null, cfg?.tag ?? null,
      cfg?.models ? JSON.stringify(cfg.models) : null, cfg?.modelsCustom === undefined ? null : bool(cfg.modelsCustom),
      cfg?.authType ?? null, cfg?.origin ?? null, cfg?.kiroMethod ?? null, cfg?.kiroEmail ?? null, cfg?.codebuddyAccountId ?? null, family, id));
  }
  private readAccounts(key?: AccountKey, includeRemoved = false): AccountRecord[] {
    const args = key ? [key.family, key.id] : [];
    const filter = key ? ' WHERE a.family=? AND a.id=?' : includeRemoved ? '' : ' WHERE a.removed IS NULL';
    return this.all(SELECT_ACCOUNT + filter + ' ORDER BY a.family,a.position,a.id', ...args).map(this.record);
  }
  private familyRows?: StatementSync;
  listFamily(family: AccountFamily): AccountRecord[] {
    this.familyRows ??= this.db.prepare(SELECT_ACCOUNT + ' WHERE a.family=? AND a.removed IS NULL ORDER BY a.position,a.id');
    return (this.familyRows.all(family) as Row[]).map(this.record);
  }
  /** 按键读取包含墓碑。列表默认只包含未移除行（隐藏的本机 default 保留 hiddenIdentity）。 */
  get(key: AccountKey): AccountRecord | undefined {
    return this.transaction(false, () => this.readAccounts(validKey(key))[0]);
  }
  /** 账号不存在或已移除返回 undefined；存在但未设位置返回 null；已设位置返回 'host' | 'vm'，不隐式兜底。 */
  selectedPlace(key: AccountKey): AccountPlace | null | undefined {
    const { family, id } = validKey(key);
    const row = this.one('SELECT place FROM accounts WHERE family=? AND id=? AND removed IS NULL', family, id);
    return row?.place as AccountPlace | null | undefined;
  }

  directoryProblem(key: AccountKey, missing = '账号的数据目录不存在了，请移除后重新添加') {
    const row = this.get(key);
    if (!row?.directoryPlace) return;
    if (row.directoryPlace === 'pending' || (row.directoryPlace === 'invalid' && this.retryDirectory(key)))
      return { code: 400, error: '正在核验账号目录' } as const;
    if (this.directoryMissing(key)) return { code: 410, error: missing } as const;
    return { code: 400, error: row.directoryPlace === 'invalid' ? '账号目录暂时无法核验，请稍后重试' : '账号目录与运行位置不符' } as const;
  }

  readable(key: AccountKey) {
    const row = this.get(key);
    return row && row.removedAt === null && !row.directoryPlace && (row.place === 'host' || (row.place === 'vm' && row.vmId)) ? row : undefined;
  }

  placeOf(key: AccountKey): AccountPlace | null | undefined {
    const { family, id } = validKey(key);
    const row = this.one('SELECT id,place,vm_id,directory_place,guest_generation FROM accounts WHERE family=? AND id=? AND removed IS NULL', family, id);
    if (!row) return undefined;
    if (this.states.has(keyOf(key)) || directoryBlock(row)) return null;
    return row.place === 'host' || (row.place === 'vm' && row.vm_id) ? row.place : null;
  }
  vmIdOf(key: AccountKey): string | undefined {
    const { family, id } = validKey(key);
    const value = this.one("SELECT vm_id FROM accounts WHERE family=? AND id=? AND removed IS NULL AND place='vm'", family, id)?.vm_id;
    return value == null ? undefined : accountVmId(value);
  }
  setPlace(key: AccountKey, place: AccountPlace, vmId?: string): AccountCommit | null {
    return this.write([{ op: 'place', key, place, vmId }]);
  }
  /** 首次补齐历史账号的运行位置；只填补 NULL，已设值保持不变。 */
  seedPlaces(entries: ReadonlyArray<{ key: AccountKey; place: AccountPlace; vmId?: string }>): AccountCommit | null {
    return this.write([{ op: 'seedPlaces', entries }]);
  }
  hasReservedId(key: AccountKey): boolean {
    const { family, id } = validKey(key);
    return !!this.one(`SELECT 1 FROM accounts WHERE family=? AND id=? UNION ALL
      SELECT 1 FROM reserved_ids WHERE family=? AND id=? LIMIT 1`, family, id, family, id);
  }
  /** 软移除的 Claude 主账号在 purge 前仍保护其 CodeBuddy 源。 */
  hasCodeBuddyReference(id: string): boolean {
    return !!this.one("SELECT 1 FROM accounts WHERE family='claude' AND codebuddy_id=? LIMIT 1", id);
  }
  /** 跨族检查物理目录，含尚未清理的墓碑。 */
  hasReservedDir(dir: string): boolean {
    return !!this.one('SELECT 1 FROM accounts WHERE dir_key=?', directoryKey(directory(dir)));
  }
  private readSnapshot(includeRemoved = false, event?: AccountCommit): AccountSnapshot {
    const revision = this.revision;
    const active = { claude: null, agy: null, codex: null, codebuddy: null, dsh: null, pi: null } as AccountSnapshot['active'];
    for (const r of this.all('SELECT * FROM active')) active[r.family as AccountFamily] = String(r.id);
    const delegateDefaults: AccountSnapshot['delegateDefaults'] = {};
    for (const r of this.all('SELECT * FROM delegates')) delegateDefaults[r.name as DelegateAccountGroup] = String(r.id);
    const groups: ApiGroupMaps = {};
    const displayGroups: DisplayGroup[] = [];
    const accounts: AccountRecord[] = [];
    if (event) {
      const tags = new Set(event.tags);
      const related = new Map(event.displayGroups.map(g => [keyOf(g), g]));
      const stmt = this.db.prepare(SELECT_ACCOUNT + ' WHERE a.family=? AND a.id=?');
      for (const key of event.keys) {
        const { family, id } = validKey(key);
        const row = stmt.get(family, id) as Row | undefined;
        if (!row) continue;
        accounts.push(this.record(row));
        if (row.effective_tag) tags.add(String(row.effective_tag));
        if (row.display_group) {
          const g = { family, id: String(row.display_group) };
          related.set(keyOf(g), g);
        }
      }
      for (const tag of tags) {
        const models = this.groupModels(tag);
        if (models) groups[tag] = { models };
      }
      for (const g of related.values()) {
        const value = this.displayGroup(g.family, g.id);
        if (value) displayGroups.push(value);
      }
    } else {
      for (const r of this.all('SELECT * FROM group_models')) groups[groupTag(r.tag)] = { models: decodeMap(r.models) };
      for (const r of this.all('SELECT * FROM display_groups ORDER BY family,position,id')) displayGroups.push(this.decodeGroup(r));
      for (const a of this.readAccounts(undefined, includeRemoved)) accounts.push(a);
    }
    const result: AccountSnapshot = { revision, active, delegateDefaults, groups, displayGroups, accounts };
    // 首次建立名单才回传完整 key 集，其后由各变更行 shown 增量维护。
    if ((!event || event.panelInitialized) && this.one('SELECT panel FROM metadata')?.panel) {
      result.quotaPanelAccounts = this.all('SELECT key FROM panel ORDER BY key').map(r => String(r.key));
    }
    return result;
  }
  snapshot(includeRemoved = false): AccountSnapshot { return this.transaction(false, () => this.readSnapshot(includeRemoved)); }
  legacyFields(): AccountFields { return accountFields(this.snapshot()); }
  exportRollback(): AccountRollback {
    const rollback = { ...rollbackOf(this.snapshot()), migrationId: this.migrationId };
    rollbackExports.set(rollback, { json: JSON.stringify(rollback), batch: this.rollbackBatch ??= { current: true } });
    return rollback;
  }
  /** 停写排空后调用。仅核对候选，实际合并始终使用同一次当前快照。 */
  prepareRollback<T extends object>(current: T, candidate?: unknown): { state: T & AccountFields; rollback: AccountRollback } {
    try {
      check(!this.closed && Object.getOwnPropertyDescriptor(current, 'migrationId')?.value === this.migrationId);
      const rollback = this.exportRollback();
      if (candidate !== undefined) check(sameRollbackJson(candidate, rollback));
      return { state: mergeAccountRollback(current, rollback), rollback };
    } catch { throw new Error(rollbackError); }
  }
  /** 增量只读当前版本。若 revision 与事件不一致，调用方须补齐漏掉的事件或重取快照。 */
  readCommit(event: AccountCommit): AccountSnapshot { return this.transaction(false, () => this.readSnapshot(false, event)); }
  groupModels(tag: string): ApiModelMap | undefined {
    const row = this.one('SELECT models FROM group_models WHERE tag=?', groupTag(tag));
    return row && decodeMap(row.models);
  }
  private decodeGroup(row: Row): DisplayGroup {
    return { ...keyFrom(row), name: String(row.name), position: Number(row.position) };
  }
  displayGroup(family: AccountFamily, id: string): DisplayGroup | undefined {
    check(isAccountFamily(family));
    const row = this.one('SELECT * FROM display_groups WHERE family=? AND id=?', family, groupId(id));
    return row && this.decodeGroup(row);
  }
  byTag(tag: string, followersOnly = false): AccountKey[] {
    return this.all(`SELECT family,id FROM accounts WHERE removed IS NULL AND effective_tag=?
      ${followersOnly ? 'AND (custom IS NOT 1 OR models IS NULL)' : ''} ORDER BY position,id`, groupTag(tag)).map(keyFrom);
  }
  byDisplayGroup(family: AccountFamily, id: string): AccountKey[] {
    check(isAccountFamily(family));
    return this.all('SELECT family,id FROM accounts WHERE removed IS NULL AND family=? AND display_group=? ORDER BY position,id', family, groupId(id)).map(keyFrom);
  }
  /** null 仅匹配官方空地址，不合并显式域名；同源不同路径仍须由调用方在候选内核实。 */
  byApiOrigin(origin: string | null): AccountKey[] {
    if (origin === null) {
      return this.all(`SELECT family,id FROM accounts WHERE family='claude' AND kind='api' AND removed IS NULL
        AND api_origin IS NULL ORDER BY position,id`).map(keyFrom);
    }
    check(typeof origin === 'string' && origin.length <= 500 && /^https?:\/\//.test(origin) &&
      URL.canParse(origin) && new URL(origin).origin === origin);
    return this.all(`SELECT family,id FROM accounts WHERE family='claude' AND kind='api' AND removed IS NULL
      AND api_origin=? ORDER BY position,id`, origin).map(keyFrom);
  }
  /** 与 hasCodeBuddyReference 不同，移除后的主账号不能再参与查重。 */
  byCodeBuddyReference(sourceId: string): AccountKey[] {
    check(typeof sourceId === 'string' && /^[a-z0-9]{1,32}$/.test(sourceId));
    // 复用含墓碑的来源索引，只对同源候选排序，不为 ORDER BY 遍历整个 Claude 列表。
    return this.all(`SELECT family,id FROM accounts INDEXED BY account_codebuddy_ref
      WHERE family='claude' AND kind='codebuddy' AND removed IS NULL AND codebuddy_id=? ORDER BY position,id`, sourceId).map(keyFrom);
  }
  byDir(dir: string): AccountKey[] {
    return this.all('SELECT family,id FROM accounts WHERE dir_key=? AND removed IS NULL', directoryKey(directory(dir))).map(keyFrom);
  }
  /** 仅用于显式登录查重。原生订阅包含本机 default，停用不解除占用。 */
  byClaudeKind(kind: 'kiro' | null): AccountKey[] {
    check(kind === 'kiro' || kind === null);
    return this.all(`SELECT family,id FROM accounts WHERE family='claude' AND removed IS NULL
      AND ${kind === null ? 'kind IS NULL' : "kind='kiro'"} ORDER BY position,id`).map(keyFrom);
  }
  byIdentity(family: AccountFamily, identityHash: string): AccountKey[] {
    check(isAccountFamily(family));
    return this.all('SELECT family,id FROM accounts WHERE removed IS NULL AND family=? AND identity_hash=?', family, hash(identityHash)).map(keyFrom);
  }
  /** 含软移除墓碑的身份查询，供换位置检查目标处是否留有旧目录。 */
  byIdentityAll(family: AccountFamily, identityHash: string): AccountRecord[] {
    check(isAccountFamily(family));
    const h = hash(identityHash);
    return this.transaction(false, () =>
      this.all(SELECT_ACCOUNT + ' WHERE a.family=? AND a.identity_hash=? ORDER BY a.position,a.id', family, h).map(this.record),
    );
  }
  /** 沿 moved_to 链解析最终活跃账号；成环或指向缺失/已移除账号时直接报错。 */
  resolveMovedTo(key: AccountKey): AccountRecord {
    const result = this.resolveMovedToResult(key);
    if (!result.ok) throw new Error(result.message);
    return result.record;
  }

  resolveMovedToResult(key: AccountKey) {
    const start = validKey(key);
    return this.transaction(false, (): { ok: true; record: AccountRecord } | {
      ok: false; reason: 'migration-cycle' | 'migration-broken' | 'account-missing'; message: string;
    } => {
      const visited = new Set<string>();
      let currentId = start.id;
      while (true) {
        if (visited.has(currentId)) {
          return { ok: false, reason: 'migration-cycle', message: `账号迁移链成环: ${start.family}:${start.id}` };
        }
        visited.add(currentId);
        const rec = this.readAccounts({ family: start.family, id: currentId })[0];
        if (!rec) {
          return { ok: false, reason: currentId === start.id ? 'account-missing' : 'migration-broken',
            message: `账号迁移目标不存在: ${start.family}:${currentId}` };
        }
        if (rec.removedAt === null && rec.hiddenIdentity === undefined) {
          return { ok: true, record: rec };
        }
        if (!rec.movedTo) {
          return { ok: false, reason: 'migration-broken', message: `账号已移除或隐藏且无迁移目标: ${start.family}:${currentId}` };
        }
        currentId = rec.movedTo;
      }
    });
  }

  /** 批内同步执行，失败整体回滚。旧代次/非更新观测、相同值不产生版本或通知。 */
  write(changes: readonly AccountChange[], expectedRevision?: number): AccountCommit | null {
    return this.commit(changes, expectedRevision);
  }

  private commit(changes: readonly AccountChange[], expectedRevision?: number, verify?: (affected: Affected) => void, noWait = false) {
    const apply = () => {
      const revision = this.revision;
      check(expectedRevision === undefined || expectedRevision === revision);
      const affected = new Affected();
      verify?.(affected);
      // 投影针对本批最终状态，不能把同批后续已移除或换代的键发给渲染层。
      let projections: Extract<AccountChange, { op: 'invalidateProjection' }>[] | undefined;
      for (const change of changes) {
        if (change.op === 'invalidateProjection') (projections ??= []).push(change);
        else this.apply(change, affected);
      }
      if (projections) for (const change of projections) this.apply(change, affected);
      const event = affected.event(natural(revision + 1));
      if (event) check(this.run('UPDATE metadata SET revision=? WHERE singleton=1', event.revision));
      return event;
    };
    // 仅后台核验事务不等写锁；同步监听器重入前必须恢复普通写入的等待时间。
    let event: ReturnType<typeof apply>;
    try {
      if (noWait) this.db.exec('PRAGMA busy_timeout=0');
      event = this.transaction(true, apply);
    } finally {
      if (noWait && !this.closed) this.db.exec('PRAGMA busy_timeout=5000');
    }
    if (event && this.rollbackBatch) {
      this.rollbackBatch.current = false;
      this.rollbackBatch = undefined;
    }
    if (event) for (const change of changes) {
      if (change.op === 'purge' || change.op === 'remove' || change.op === 'restore') {
        const token = keyOf(change.key);
        this.checks.delete(token); this.states.delete(token); this.owners.delete(token); this.triggered.delete(token);
        clearTimeout(this.retries.get(token)); this.retries.delete(token);
      }
      if (change.op === 'place' && this.states.has(keyOf(change.key))) queueMicrotask(() => this.retryDirectory(change.key));
      if ((change.op === 'restore' || change.op === 'add') && change.directoryPlace === 'invalid') {
        this.states.set(keyOf(change.op === 'restore' ? change.key : { family: change.family, id: change.account.id }), 'invalid');
      }
      if ((change.op === 'restore' || change.op === 'add') && !change.directoryPlace) {
        const row = this.readAccounts(change.op === 'restore' ? change.key : { family: change.family, id: change.account.id })[0];
        if (row) this.verifyDirectory(row);
      }
    }
    if (event) for (const fn of [...this.listeners]) {
      try { fn(structuredClone(event)); } catch { /* 已提交，订阅者失败不能令调用方误重试 */ }
    }
    return event;
  }
  private clearDefaults(key: AccountKey, affected: Affected, clearActive: boolean) {
    if (clearActive && this.run('DELETE FROM active WHERE family=? AND id=?', key.family, key.id)) {
      affected.active.add(key.family);
      affected.touch(key);
      this.fallback(key.family, affected);
    }
    for (const row of this.all('DELETE FROM delegates WHERE family=? AND id=? RETURNING name', key.family, key.id)) {
      const group = row.name as DelegateAccountGroup;
      affected.delegates.add(group);
      affected.touch(key);
      this.fallback(key.family, affected, group);
    }
  }
  private fallback(family: AccountFamily, affected: Affected, group?: DelegateAccountGroup) {
    // 动态首个可用账号由消费方按 active/delegates 重新求值。
    if ((!group || group === family) && localFamilies.includes(family as LocalFamily)) affected.touch({ family, id: 'default' });
  }
  private invalidate(key: AccountKey) {
    this.run('UPDATE accounts SET generation=generation+1 WHERE family=? AND id=?', key.family, key.id);
    this.run('DELETE FROM observations WHERE family=? AND id=?', key.family, key.id);
  }
  guestCleanup() {
    return this.all('SELECT * FROM guest_cleanup').map(r => ({ engine: r.engine as AccountEngine, id: String(r.account_id), dir: String(r.dir) }));
  }
  finishGuestCleanup(engine: AccountEngine, id: string, dir: string) {
    this.run('DELETE FROM guest_cleanup WHERE engine=? AND account_id=? AND dir=?', engine, id, dir);
  }
  pendingGuestVms() { return this.all('SELECT DISTINCT vm_id FROM guest_intents').map(r => String(r.vm_id)); }
  reserveGuest({ engine, vmId, accountId: id, txId, operation }: GuestIntent) {
    check(accountId(id) !== 'default' && Object.hasOwn(accountAuth, engine));
    this.run('INSERT INTO guest_intents(engine,family,vm_id,account_id,tx_id,operation) VALUES(?,?,?,?,?,?)', engine, familyOfKind(engine), accountVmId(vmId), id, txId, operation);
  }
  forgetGuestVm(vmId: string) { this.run('DELETE FROM guest_intents WHERE vm_id=?', accountVmId(vmId)); }
  pendingIdentity(engine: AccountEngine, identity: string) {
    const row = this.one(`SELECT vm_id FROM guest_intents WHERE engine=? AND operation='login'
      AND json_extract(metadata,'$.identityHash')=? AND json_extract(metadata,'$.api.kind') IS NOT 'api' LIMIT 1`, engine, identity);
    return row && `虚拟机 ${row.vm_id} 的登录结果未确认，启动该虚拟机后会自动核对`;
  }
  prepareGuest(txId: string, data: GuestLoginMetadata) {
    const metadata: GuestLoginMetadata = { label: text(data.label, 40) };
    if (data.origin) metadata.origin = { id: accountId(data.origin.id), generation: natural(data.origin.generation) };
    if (data.piProvider !== undefined) {
      check(/^[a-z0-9_-]{1,80}$/.test(data.piProvider));
      metadata.piProvider = data.piProvider;
    }
    const intent = this.one('SELECT engine FROM guest_intents WHERE tx_id=?', txId);
    if (intent?.engine === 'kiro') {
      const method = data.api?.kiroMethod;
      check(data.api?.kind === 'kiro' && (method === 'google' || method === 'github' || method === 'builderId' || method === 'idc'));
      metadata.api = { kind: 'kiro', kiroMethod: method };
      metadata.identityHash = hash(data.identityHash);
    } else if (data.api) {
      check(data.api.kind === 'api');
      metadata.api = apiProjection(data.api);
      if (data.identityHash) metadata.identityHash = hash(data.identityHash);
    } else metadata.identityHash = hash(data.identityHash);
    const conflict = this.transaction(true, () => {
      const current = this.one('SELECT engine,account_id FROM guest_intents WHERE tx_id=?', txId);
      check(current && current.engine === intent?.engine);
      const engine = current.engine as AccountEngine;
      if (metadata.identityHash && metadata.api?.kind !== 'api') {
        const matches = this.all(SELECT_ACCOUNT + ' WHERE a.family=? AND a.removed IS NULL AND a.identity_hash=?',
          familyOfKind(engine), metadata.identityHash).map(this.record);
        for (const row of matches) {
          if (row.id === current.account_id || row.id === metadata.origin?.id || row.hiddenIdentity !== undefined) continue;
          if (kindOfRecord(row) === engine && row.api?.kind !== 'api' && recordAuthClass(engine, row) !== 'api')
            return Object.assign(new Error('这个账号已经添加过了'), { code: 'ACCOUNT_ALREADY_AUTHORIZED' });
        }
        const pending = this.pendingIdentity(engine, metadata.identityHash);
        if (pending) return new Error(pending);
      }
      check(this.run("UPDATE guest_intents SET metadata=? WHERE tx_id=? AND operation='login' AND metadata IS NULL", JSON.stringify(metadata), txId));
    });
    if (conflict) throw conflict;
  }
  guestIntents(vmId: string): GuestIntent[] {
    return this.all('SELECT * FROM guest_intents WHERE vm_id=?', vmId).map(r => ({
      engine: r.engine as AccountEngine, vmId, accountId: String(r.account_id), txId: String(r.tx_id), operation: r.operation as GuestIntent['operation'],
      ...(r.metadata ? { metadata: JSON.parse(String(r.metadata)) } : {}),
    }));
  }
  forgetGuest(txId: string) { this.run('DELETE FROM guest_intents WHERE tx_id=?', txId); }
  private apply(change: AccountChange, affected: Affected) {
    switch (change.op) {
      case 'invalidateProjection': {
        if ('families' in change) {
          check(!('key' in change) && !('generation' in change) && Array.isArray(change.families));
          for (const family of change.families) {
            check(isAccountFamily(family));
            (affected.projectionFamilies ??= new Set()).add(family);
          }
          return;
        }
        if (!change.key || !Number.isSafeInteger(change.generation) || change.generation < 1) return;
        let key: AccountKey;
        try { key = validKey(change.key); } catch { return; }
        const id = keyOf(key);
        if (affected.projectionKeys?.has(id)) return;
        const row = this.one('SELECT generation FROM accounts WHERE family=? AND id=? AND removed IS NULL', key.family, key.id);
        if (row?.generation === change.generation) (affected.projectionKeys ??= new Map()).set(id, key);
        return;
      }
      case 'publishGuest': {
        const intent = this.one("SELECT * FROM guest_intents WHERE tx_id=? AND operation='login'", change.txId);
        check(intent?.metadata && Number.isSafeInteger(change.generation) && change.generation > 0);
        const data: GuestLoginMetadata = JSON.parse(String(intent.metadata));
        const id = accountId(intent.account_id), vm = accountVmId(intent.vm_id);
        const engine = intent.engine as AccountEngine, family = familyOfKind(engine);
        check(intent.family === family && Object.hasOwn(accountAuth, engine));
        const key = { family, id };
        const old = this.one('SELECT * FROM accounts WHERE family=? AND id=?', family, id);
        if (old) {
          check(old.removed == null && old.place === 'vm' && old.vm_id === vm && (!old.guest_engine || old.guest_engine === engine));
          check(!old.guest_engine && family !== 'claude' || old.kind === (data.api?.kind ?? null));
          check(Number(old.guest_generation ?? 0) + 1 === change.generation);
          if (old.dir) this.run('INSERT INTO guest_cleanup VALUES(?,?,?)', engine, id, String(old.dir));
          this.invalidate(key);
          this.run(`UPDATE accounts SET dir=NULL,dir_key=NULL,directory_place=NULL,guest_engine=?,guest_generation=?,identity_hash=?,label=?
            WHERE family=? AND id=?`, engine, change.generation, data.identityHash ?? null, data.label, family, id);
        } else {
          check(change.generation === 1 && !this.hasReservedId(key));
          this.run(`INSERT INTO accounts(family,id,place,vm_id,guest_engine,guest_generation,identity_hash,label,created,position)
            SELECT ?,?,'vm',?,?,1,?,?,?,coalesce(max(position),0)+1 FROM accounts WHERE family=?`,
            family, id, vm, engine, data.identityHash ?? null, data.label, Date.now(), family);
        }
        if (family === 'pi' && data.piProvider) {
          this.run('UPDATE accounts SET provider=?,auth_type=?,origin=? WHERE family=? AND id=?', data.piProvider,
            data.api ? (data.api.origin ? 'custom' : 'apiKey') : 'oauth', data.api?.origin ?? null, family, id);
        }
        if (data.api?.kind === 'kiro' && old) {
          check(engine === 'kiro');
          this.run('UPDATE accounts SET kiro_method=?,kiro_email=NULL WHERE family=? AND id=?', data.api.kiroMethod!, family, id);
        } else if (data.api) this.setApi(id, data.api, family);
        const at = Date.now();
        const observation = mergeObservation(family, undefined, { at, login: { status: 'loggedIn', lastLoginAt: at }, ...(data.api?.kind === 'api' ? { authMode: 'apiKey' as const } : {}) });
        this.run('INSERT INTO observations VALUES(?,?,?)', key.family, id, JSON.stringify(observation));
        // 首次选机和丢回执后的补登记都必须在发布引用的同一事务内停用旧行。
        if (data.origin) {
          const from = { family, id: data.origin.id };
          const source = this.one(`SELECT dir FROM accounts WHERE family=? AND id=? AND generation=? AND removed IS NULL
            AND (place IS NULL OR (place='vm' AND vm_id IS NULL))`, family, from.id, data.origin.generation);
          check(!old && source);
          if (source.dir) this.run('INSERT INTO guest_cleanup VALUES(?,?,?)', engine, from.id, String(source.dir));
          this.apply({ op: 'replaceMoved', from, to: key, at, hideIdentity: data.identityHash }, affected);
        }
        this.forgetGuest(change.txId);
        affected.touch(key);
        affected.touchPlace(key);
        return;
      }
      case 'add': {
        const family = change.family;
        check(isAccountFamily(family));
        const a = stored(family, change.account);
        check(!this.hasReservedId({ family, id: a.id }));
        const pos = this.one('SELECT max(position) AS last FROM accounts WHERE family=? AND removed IS NULL', family);
        this.insert(family, a, natural(Number(pos?.last ?? 0) + 1));
        const place = change.place === undefined ? null : placeValue(change.place);
        this.run('UPDATE accounts SET directory_place=?,place=?,vm_id=? WHERE family=? AND id=?',
          change.directoryPlace === 'invalid' ? null : change.directoryPlace ?? null,
          place, placementVmId(change.place, change.vmId), family, a.id);
        if (place) affected.touchPlace({ family, id: a.id });
        if (change.api) {
          check(family === ACCOUNT_KIND_FAMILY.api);
          this.setApi(a.id, apiProjection(change.api));
        }
        affected.touch({ family, id: a.id });
        return;
      }
      case 'restore': {
        const key = validKey(change.key);
        const isDefault = key.id === 'default';
        if (isDefault) {
          check(localFamilies.includes(key.family as LocalFamily));
        }
        const old = isDefault
          ? this.one('SELECT * FROM accounts WHERE family=? AND id=? AND removed IS NULL AND hidden IS NOT NULL', key.family, key.id)
          : this.one('SELECT * FROM accounts WHERE family=? AND id=? AND removed IS NOT NULL', key.family, key.id);
        check(old);
        const fields = isDefault
          ? ['hidden=NULL', 'moved_to=NULL', 'generation=generation+1']
          : ['removed=NULL', 'moved_to=NULL', 'directory_place=?', 'generation=generation+1'];
        const values: SQLInputValue[] = isDefault ? [] : [change.directoryPlace === 'invalid' ? null : change.directoryPlace ?? null];
        const vmId = placementVmId(change.place, change.vmId);
        if (change.place !== undefined) {
          const place = placeValue(change.place);
          fields.push('place=?', 'vm_id=?');
          values.push(place, vmId);
          if (old.place !== place || old.vm_id !== vmId) affected.touchPlace(key);
        }
        if (!isDefault && old.place) affected.touchPlace(key);
        if (!isDefault && change.label !== undefined) {
          fields.push('label=?');
          values.push(text(change.label, 40));
        }
        if (change.identityHash !== undefined) {
          fields.push('identity_hash=?');
          values.push(change.identityHash === null ? null : hash(change.identityHash));
        }
        this.run(`UPDATE accounts SET ${fields.join(',')} WHERE family=? AND id=?`, ...values, key.family, key.id);
        this.run('DELETE FROM observations WHERE family=? AND id=?', key.family, key.id);
        affected.touch(key);
        return;
      }
      case 'replaceMoved': {
        const from = validKey(change.from);
        const to = validKey(change.to);
        const fromIsDefault = from.id === 'default';
        check(from.family === to.family && from.id !== to.id);
        if (fromIsDefault) {
          check(localFamilies.includes(from.family as LocalFamily));
        }
        const fromRow = this.one('SELECT * FROM accounts WHERE family=? AND id=? AND removed IS NULL AND hidden IS NULL', from.family, from.id);
        const toRow = this.one('SELECT * FROM accounts WHERE family=? AND id=? AND removed IS NULL AND hidden IS NULL', to.family, to.id);
        check(fromRow && toRow);
        // 检测成环：to 沿着 moved_to 不能回到 from
        const seen = new Set<string>([from.id]);
        let cursor: string | null = toRow.moved_to ? String(toRow.moved_to) : null;
        while (cursor) {
          check(!seen.has(cursor));
          seen.add(cursor);
          const next = this.one('SELECT moved_to FROM accounts WHERE family=? AND id=?', to.family, cursor);
          cursor = next?.moved_to ? String(next.moved_to) : null;
        }
        // 先核对默认与委派默认状态：合并两个旧账号时，任一方是默认/委派默认则新账号不得停用
        const act = this.one('SELECT id FROM active WHERE family=?', from.family);
        const fromWasActive = act?.id === from.id || (!act && fromIsDefault);
        const toWasActive = act?.id === to.id || (!act && to.id === 'default');
        const dRows = this.all('SELECT name FROM delegates WHERE family=? AND id=?', from.family, from.id);
        const toHasDelegates = Boolean(this.one('SELECT 1 FROM delegates WHERE family=? AND id=?', to.family, to.id));
        const willBeDefault = fromWasActive || toWasActive || dRows.length > 0 || toHasDelegates;

        if (change.preserveTargetAttributes) {
          // 保留目标账号既有分组/并发上限/停用/显示名单，但若将承接默认或委派默认，强制解除停用
          const nextDisabled = willBeDefault ? 0 : (Number(toRow.disabled) ? 1 : 0);
          this.run(
            'UPDATE accounts SET disabled=?, moved_to=NULL WHERE family=? AND id=?',
            nextDisabled,
            to.family,
            to.id,
          );
        } else {
          // 迁移属性：display_group, max_runs, disabled（若将承接默认/委派默认，不因停用导致整单失败或把默认账号停用）
          const targetDisplayGroup = fromRow.display_group ?? toRow.display_group ?? null;
          const targetMaxRuns = fromRow.max_runs ?? toRow.max_runs ?? null;
          const targetDisabled = willBeDefault ? 0 : (Number(fromRow.disabled) ? 1 : 0);
          this.run(
            'UPDATE accounts SET display_group=?, max_runs=?, disabled=?, moved_to=NULL WHERE family=? AND id=?',
            targetDisplayGroup,
            targetMaxRuns,
            targetDisabled,
            to.family,
            to.id,
          );
          if (fromRow.display_group) affected.group(from.family, String(fromRow.display_group));
        }
        // 迁移 active（本机 default 在 active 表中以缺省空记录表示）
        if (fromWasActive) {
          if (to.id === 'default') {
            this.run('DELETE FROM active WHERE family=?', from.family);
          } else {
            this.run('INSERT INTO active VALUES(?,?) ON CONFLICT(family) DO UPDATE SET id=excluded.id', from.family, to.id);
          }
          affected.active.add(from.family);
        }
        // 迁移 delegates
        if (dRows.length > 0) {
          this.run('UPDATE delegates SET id=? WHERE family=? AND id=?', to.id, from.family, from.id);
          for (const d of dRows) affected.delegates.add(d.name as DelegateAccountGroup);
        }
        // 迁移 panel (shown)：保留目标属性时仅清理 from，不覆写 to 的显示状态
        const fromKeyStr = keyOf(from);
        const toKeyStr = keyOf(to);
        if (this.one('SELECT 1 FROM panel WHERE key=?', fromKeyStr)) {
          this.run('DELETE FROM panel WHERE key=?', fromKeyStr);
          if (!change.preserveTargetAttributes) {
            this.run('INSERT OR IGNORE INTO panel VALUES(?)', toKeyStr);
          }
        }
        // 结束 from：本机默认账号设为隐藏并记 moved_to；其余账号软移除并记 moved_to（目录不动）
        if (fromRow.effective_tag) affected.tags.add(String(fromRow.effective_tag));
        if (fromIsDefault) {
          const rawHide = change.hideIdentity ?? (fromRow.identity_hash ? String(fromRow.identity_hash) : '');
          const hideId = text(rawHide, 256).trim();
          check(hideId !== '');
          this.run(
            'UPDATE accounts SET hidden=?, moved_to=?, disabled=0, max_runs=NULL, display_group=NULL WHERE family=? AND id=?',
            hideId,
            to.id,
            from.family,
            from.id,
          );
        } else {
          this.run(
            'UPDATE accounts SET removed=?, moved_to=?, disabled=0, max_runs=NULL, display_group=NULL WHERE family=? AND id=?',
            natural(change.at),
            to.id,
            from.family,
            from.id,
          );
        }
        this.invalidate(from);
        if (fromRow.place) affected.touchPlace(from);
        affected.touch(from);
        affected.touch(to);
        return;
      }
      case 'active':
      case 'delegate': {
        const active = change.op === 'active';
        if (!active) check(isDelegateAccountGroup(change.group));
        const family = active ? change.family : familyForGroup(change.group);
        check(isAccountFamily(family));
        const old = active ? this.one('SELECT id FROM active WHERE family=?', family) : this.one('SELECT id FROM delegates WHERE name=?', change.group);
        const id = change.id === null ? null : accountId(change.id);
        if (id !== null) {
          const row = this.one('SELECT kind FROM accounts WHERE family=? AND id=? AND disabled=0 AND hidden IS NULL AND removed IS NULL', family, id);
          check(row);
          if (!active) {
            const api = row.kind ? { kind: String(row.kind) } : undefined;
            check(delegatePoolFor(change.group) === kindOfRecord({ family, api }));
          }
        }
        const next = active && id === 'default' ? null : id;
        if ((old?.id ?? null) === next) return;
        if (active) {
          if (next) this.run('INSERT INTO active VALUES(?,?) ON CONFLICT(family) DO UPDATE SET id=excluded.id', family, next);
          else this.run('DELETE FROM active WHERE family=?', family);
          affected.active.add(family);
        } else {
          if (next) this.run('INSERT INTO delegates VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET id=excluded.id', change.group, family, next);
          else this.run('DELETE FROM delegates WHERE name=?', change.group);
          affected.delegates.add(change.group);
        }
        if (old) affected.touch({ family, id: String(old.id) });
        if (next) affected.touch({ family, id: next });
        if (!old || !next) this.fallback(family, affected, active ? undefined : change.group);
        return;
      }
      case 'displayGroup':
      case 'deleteGroup': {
        const id = groupId(change.op === 'deleteGroup' ? change.id : change.value.id);
        const family = change.op === 'deleteGroup' ? change.family : change.value.family;
        const members = this.byDisplayGroup(family, id);
        if (change.op === 'deleteGroup') {
          this.run('UPDATE accounts SET display_group=NULL WHERE family=? AND display_group=?', family, id);
          if (!this.run('DELETE FROM display_groups WHERE family=? AND id=?', family, id)) return;
        } else {
          const name = text(change.value.name, 64).trim();
          check(name);
          if (!this.run(`INSERT INTO display_groups VALUES(?,?,?,?) ON CONFLICT(family,id) DO UPDATE SET
            name=excluded.name,position=excluded.position WHERE name!=excluded.name OR position!=excluded.position`,
            family, id, name, natural(change.value.position))) return;
        }
        affected.group(family, id);
        for (const key of members) affected.touch(key);
        return;
      }
      case 'groupModels': {
        const tag = groupTag(change.tag);
        const changed = change.models === null ? this.run('DELETE FROM group_models WHERE tag=?', tag)
          : this.run(`INSERT INTO group_models VALUES(?,?) ON CONFLICT(tag) DO UPDATE SET models=excluded.models
            WHERE models!=excluded.models`, tag, JSON.stringify(modelMap(change.models)));
        if (!changed) return;
        affected.tags.add(tag);
        for (const k of this.byTag(tag, true)) affected.touch(k);
        return;
      }
      case 'hideLocal': {
        check(canHideLocal(change.family));
        const identity = change.identity === null ? null : text(change.identity, 256).trim();
        check(identity !== '');
        const key = { family: change.family, id: 'default' };
        check(change.identityHash === undefined || identity === null);
        const identityHash = change.identityHash === undefined ? null : hash(change.identityHash);
        if (!this.run(`UPDATE accounts SET hidden=?,moved_to=CASE WHEN ? IS NULL THEN NULL ELSE moved_to END,identity_hash=COALESCE(?,identity_hash)
          WHERE family=? AND id='default' AND hidden IS NOT ?`, identity, identity, identityHash, key.family, identity)) return;
        if (identity) {
          this.clearDefaults(key, affected, true);
          this.run("UPDATE accounts SET disabled=0,max_runs=NULL WHERE family=? AND id='default'", key.family);
        }
        this.invalidate(key);
        affected.touch(key);
        return;
      }
      case 'bindLegacyVm': {
        const vmId = accountVmId(change.vmId);
        for (const key of change.keys) {
          const { family, id } = validKey(key);
          if (this.run(`UPDATE accounts SET vm_id=? WHERE family=? AND id=? AND removed IS NULL
            AND place='vm' AND vm_id IS NULL AND id!='default'`, vmId, family, id)) {
            affected.touch(key);
            affected.touchPlace(key);
          }
        }
        return;
      }
      case 'seedPlaces': {
        check(Array.isArray(change.entries));
        for (const entry of change.entries) {
          const key = validKey(entry.key);
          const place = placeValue(entry.place);
          if (this.run(`UPDATE accounts SET place=?,vm_id=?
            WHERE family=? AND id=? AND removed IS NULL AND place IS NULL`,
            place, placementVmId(place, entry.vmId), key.family, key.id)) {
            affected.touch(key);
            affected.touchPlace(key);
          }
        }
        return;
      }
    }
    if (change.op === 'kiroEmail') {
      if (change.key?.family !== ACCOUNT_KIND_FAMILY.kiro || change.key.id === 'default' ||
        !Number.isSafeInteger(change.generation) || change.generation < 1) return;
      let key: AccountKey, email: string | undefined;
      try {
        key = validKey(change.key);
        email = apiProjection({ kind: 'kiro', kiroEmail: change.email }).kiroEmail;
      } catch { return; }
      if (email && this.run(`UPDATE accounts SET kiro_email=? WHERE family='claude' AND id=? AND generation=?
        AND kind='kiro' AND disabled=0 AND hidden IS NULL AND removed IS NULL AND kiro_email IS NOT ?`,
        email, key.id, change.generation, email)) affected.touch(key);
      return;
    }
    const key = validKey(change.key);
    const args = [key.family, key.id];
    if (change.op === 'purge') {
      check(key.id !== 'default');
      check(this.run('DELETE FROM accounts WHERE family=? AND id=? AND generation=? AND removed IS NOT NULL', ...args, natural(change.generation)));
      this.run('INSERT INTO reserved_ids VALUES(?,?)', ...args);
      affected.touch(key);
      return;
    }
    const row = this.one('SELECT * FROM accounts WHERE family=? AND id=? AND removed IS NULL', ...args);
    if (change.op === 'observe') {
      if (!row || row.disabled || row.hidden !== null || row.generation !== change.generation) return;
      const old = this.one('SELECT value FROM observations WHERE family=? AND id=?', ...args);
      const previous = old && JSON.parse(String(old.value)) as AccountObservation;
      const next = mergeObservation(key.family, previous, change.value);
      if (next === previous) return;
      this.run(`INSERT INTO observations VALUES(?,?,?) ON CONFLICT(family,id) DO UPDATE SET value=excluded.value`,
        ...args, JSON.stringify(next));
      affected.touch(key);
      return;
    }
    check(row);
    switch (change.op) {
      case 'remove': {
        check(key.id !== 'default');
        this.clearDefaults(key, affected, true);
        if (row.display_group) affected.group(key.family, String(row.display_group));
        if (row.effective_tag) affected.tags.add(String(row.effective_tag));
        const replaced = this.run(`UPDATE guest_intents SET operation='purge',tx_id=?,metadata=NULL
          WHERE family=? AND account_id=? AND operation='login'`, randomUUID(), key.family, key.id);
        // 换到虚拟机的登录还没结算时删掉来源，新账号一并清理，否则永远无法发布。
        for (const intent of this.all(`SELECT tx_id FROM guest_intents WHERE family=? AND operation='login'
          AND json_extract(metadata,'$.origin.id')=?`, key.family, key.id))
          this.run("UPDATE guest_intents SET operation='purge',tx_id=?,metadata=NULL WHERE tx_id=?", randomUUID(), String(intent.tx_id));
        if (!replaced && row.guest_generation != null) this.reserveGuest({ engine: row.guest_engine as AccountEngine, vmId: String(row.vm_id), accountId: key.id, txId: randomUUID(), operation: 'purge' });
        this.run(`UPDATE accounts SET removed=?,disabled=0,max_runs=NULL,display_group=NULL WHERE family=? AND id=?`, natural(change.at), ...args);
        this.run('DELETE FROM panel WHERE key=?', keyOf(key));
        if (row.place) affected.touchPlace(key);
        this.invalidate(key);
        break;
      }
      case 'invalidate': this.invalidate(key); break;
      case 'place': {
        const place = placeValue(change.place);
        const vmId = placementVmId(place, change.vmId);
        if (row.place === place && row.vm_id === vmId && !String(row.directory_place).startsWith('inferred')) return;
        this.run(`UPDATE accounts SET place=?,vm_id=?,directory_place=CASE WHEN directory_place='inferred' THEN NULL WHEN directory_place LIKE 'inferred:%' THEN substr(directory_place,10) ELSE directory_place END
          WHERE family=? AND id=?`, place, vmId, ...args);
        affected.touchPlace(key);
        break;
      }
      case 'patch': {
        const p = change.patch;
        const fields: string[] = [];
        const values: SQLInputValue[] = [];
        const set = (column: string, value: SQLInputValue) => {
          if (row[column] === value) return;
          fields.push(`${column}=?`);
          values.push(value);
        };
        if (p.label !== undefined) { check(key.id !== 'default'); set('label', text(p.label, 40)); }
        if (p.position !== undefined) set('position', natural(p.position));
        if (p.maxRuns !== undefined) set('max_runs', runs(p.maxRuns));
        if (p.identityHash !== undefined) set('identity_hash', p.identityHash === null ? null : hash(p.identityHash));
        const source = accountSource(key.family);
        if (p.source !== undefined) {
          check(source.patchSource);
          set('source', source.patchSource(p.source));
        }
        if (p.authType !== undefined) {
          check(source.patchAuthType);
          set('auth_type', source.patchAuthType(p.authType));
        }
        if (p.baseUrl !== undefined) {
          check(source.patchOrigin);
          set('origin', source.patchOrigin(p.baseUrl));
        }
        if (p.displayGroup !== undefined) set('display_group', p.displayGroup === null ? null : groupId(p.displayGroup));
        const vmId = placementVmId(p.place, p.vmId);
        if (p.place !== undefined) {
          set('place', placeValue(p.place));
          set('vm_id', vmId);
        }
        if (p.disabled !== undefined) set('disabled', bool(p.disabled));
        if (!fields.length) return;
        if (p.disabled && !row.disabled) {
          check(!this.one('SELECT 1 FROM active WHERE family=? AND id=?', ...args));
          this.clearDefaults(key, affected, false);
        }
        if (p.displayGroup !== undefined && p.displayGroup !== row.display_group) {
          if (row.display_group) affected.group(key.family, String(row.display_group));
          if (p.displayGroup) affected.group(key.family, p.displayGroup);
        }
        if (p.place !== undefined && (p.place !== row.place || vmId !== row.vm_id)) affected.touchPlace(key);
        this.run(`UPDATE accounts SET ${fields.join(',')} WHERE family=? AND id=?`, ...values, ...args);
        if (p.identityHash !== undefined && p.identityHash !== row.identity_hash) this.invalidate(key);
        else if (p.disabled !== undefined && Number(p.disabled) !== row.disabled) {
          this.run('UPDATE accounts SET generation=generation+1 WHERE family=? AND id=?', ...args);
        }
        break;
      }
      case 'shown': {
        bool(change.shown);
        if (!this.one('SELECT panel FROM metadata')?.panel) {
          if (change.allKeys === undefined) {
            this.run("INSERT INTO panel SELECT family||':'||id FROM accounts WHERE removed IS NULL AND hidden IS NULL");
          } else {
            check(Array.isArray(change.allKeys));
            const stmt = this.db.prepare('INSERT OR IGNORE INTO panel VALUES(?)');
            for (const k of change.allKeys) stmt.run(panelKey(k));
          }
          this.run('UPDATE metadata SET panel=1');
          affected.panelInitialized = true;
        }
        if (!this.run(change.shown ? 'INSERT OR IGNORE INTO panel VALUES(?)' : 'DELETE FROM panel WHERE key=?', keyOf(key)) && !affected.panelInitialized) return;
        break;
      }
      case 'api': {
        check(key.family === ACCOUNT_KIND_FAMILY.api && key.id !== 'default');
        const cfg = change.config === null ? null : apiProjection(change.config);
        const kind = cfg?.kind ?? null;
        // Kiro 重登同时更换配置与身份时只换一代，保证同批登录观察仍有效。
        const identity = change.identityHash;
        if (identity !== undefined) check(kind === 'kiro');
        const nextHash = identity == null ? identity : hash(identity);
        const hashChanged = nextHash !== undefined && nextHash !== row.identity_hash;
        const identityChanged = hashChanged || kind !== row.kind || row.api_auth !== (cfg?.authType ?? null) || row.api_origin !== (cfg?.origin ?? null)
          || row.kiro_method !== (cfg?.kiroMethod ?? null) || row.kiro_email !== (cfg?.kiroEmail ?? null)
          || row.codebuddy_id !== (cfg?.codebuddyAccountId ?? null);
        if (!identityChanged && row.tag === (cfg?.tag ?? null) && row.models === (cfg?.models ? JSON.stringify(cfg.models) : null)
          && row.custom === (cfg?.modelsCustom === undefined ? null : Number(cfg.modelsCustom))) return;
        if (kind !== row.kind) this.clearDefaults(key, affected, false);
        if (identityChanged) this.invalidate(key);
        if (hashChanged) this.run('UPDATE accounts SET identity_hash=? WHERE family=? AND id=?', nextHash, ...args);
        this.setApi(key.id, cfg);
        if (row.effective_tag) affected.tags.add(String(row.effective_tag));
        const after = this.one('SELECT effective_tag FROM accounts WHERE family=? AND id=?', ...args);
        if (after?.effective_tag) affected.tags.add(String(after.effective_tag));
        break;
      }
      default: check(false);
    }
    affected.touch(key);
  }
}
