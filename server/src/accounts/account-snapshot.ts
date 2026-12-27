import { isDeepStrictEqual } from 'node:util';
import { ACCOUNT_KIND_ENGINE, MAIN_ENGINES, supportsVm } from '@cosyee/shared';
import {
  ACCOUNT_FAMILIES, DEFAULT_DELEGATE_MAX_RUNS, DELEGATE_MAX_RUNS_LIMIT, DELEGATE_ACCOUNT_GROUPS, MODEL_ALIASES, familyForGroup,
  type AccountDelta, type AccountDisplayGroup, type AccountFamily, type AccountFamilyStates,
  type AccountKey, type AccountQuota, type AccountRow, type AccountSnapshot, type AccountUsage, type ApiModelMap, type ApiModelTarget,
  type DelegateAccountGroup, type RemovedAccount, type SubagentAccountOption,
} from '../../../shared/src/protocol.js';
import type { AccountApi, AccountChange, AccountCommit, AccountRecord, AccountSnapshot as StoredSnapshot, DisplayGroup } from './database.js';
import { kindOfRecord } from './record-kind.js';
import type { TopologyAccount } from '../egress/topology.js';
import { ownsVmDirectory } from './isolated.js';
import { directory } from './account-migration.js';
import { mergeObservation, observationView, type AccountObservation } from './account-observation.js';
import { kiroProjection, subagentLabel, subagentOption, type KiroProjection, type KiroRuntime } from './subagent-accounts.js';

import { agyQuotaToUnified, buddyQuota, codexQuotaToUnified, dshQuotaToUnified, piQuotaToUnified, subscriptionQuota } from './quota.js';

interface Options {
  walletVisible?: (row: AccountRecord, dir: string) => boolean;
  now?: () => number;
  families?: () => Partial<AccountFamilyStates>;
  running?: (key: AccountKey) => number;
  kiroRuntime?: (id: string, generation: number) => KiroRuntime;
}

const keyOf = ({ family, id }: AccountKey) => `${family}:${id}`;
const keyOnly = ({ family, id }: AccountKey): AccountKey => ({ family, id });
const groupView = ({ family, id, name }: DisplayGroup): AccountDisplayGroup => ({ family, groupId: id, name });
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
function order(a: DisplayGroup | AccountRecord, b: DisplayGroup | AccountRecord) {
  return compare(a.family, b.family) || a.position - b.position || compare(a.id, b.id);
}
export function groupOf(a: AccountRecord): DelegateAccountGroup {
  return kindOfRecord(a);
}
function tagOf(api: AccountApi) {
  return api.tag ?? (api.kind === 'kiro' ? 'kiro' : api.kind === 'codebuddy' ? 'wb' : '');
}
/** 本机和虚拟机分开登录、同一身份在两处各算一个账号的类型。 */
const PER_PLACE: ReadonlySet<AccountFamily> = new Set(['codex', 'pi', 'codebuddy', 'dsh']);
function identity(a: AccountRecord) {
  const ref = a.api?.codebuddyAccountId ?? a.api?.kiroEmail?.toLowerCase() ?? a.identityHash;
  const place = PER_PLACE.has(a.family) ? `:${a.place === 'vm' ? 'vm' : 'host'}` : '';
  return ref ? `${a.family}:${a.api?.kind ?? 'native'}:${ref}${place}` : keyOf(a);
}
function present(a: AccountRecord) {
  if (a.removedAt !== null) return false;
  if (a.id !== 'default') return true;
  if ((a.family !== 'claude' && a.family !== 'codex') || a.observation?.login.status !== 'loggedIn') return false;
  // 旧 Claude 隐藏标记也可能是 uuid:/email:，没有可比身份时等采集层确认换号。
  if (!a.hiddenIdentity) return true;
  if (a.hiddenIdentity.startsWith('name:')) return !!a.observation.name && a.hiddenIdentity !== 'name:' + a.observation.name;
  if (a.hiddenIdentity.includes(':')) return false;
  return !!a.identityHash && a.hiddenIdentity !== a.identityHash;
}

function natural(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
function choice<T extends string>(value: unknown, ...allowed: T[]): T | undefined {
  return allowed.find(item => item === value);
}
function text(value: unknown, max: number) {
  if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f{}]|:\/\/|^[a-z]:[\\/]|^[/\\]/i.test(value)) return;
  if (/\b(?:bearer\s+|(?:token|api[_-]?key|password|secret|authorization)\s*[:=]|sk-[\w-]{6,}|gh[pousr]_|eyJ[\w-]+\.)/i.test(value)) return;
  return value;
}
function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id);
}
function validKey(key: AccountKey) {
  return ACCOUNT_FAMILIES.includes(key?.family) && validId(key.id);
}
function validTag(tag: unknown): tag is string {
  return typeof tag === 'string' && tag !== '__proto__' && /^[a-z0-9_-]{1,16}$/.test(tag);
}
function origin(value?: string | null) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return text(url.host, 255) ? url.origin : null;
  } catch { return null; }
}

function modelsOf(m?: ApiModelMap, api?: AccountApi): ApiModelMap | undefined {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return;
  // 模型 id 和自定义标题都是自由文本。拒绝与同份输入中的凭据、原始响应等相同的回显。
  const privateValues = new Set<string>();
  function exclude(source: object | undefined) {
    if (!source || typeof source !== 'object') return;
    for (const key of ['raw', 'apiKey', 'keyHint', 'token', 'error']) {
      const value = (source as Record<string, unknown>)[key];
      if (typeof value === 'string' && value) privateValues.add(value);
    }
  }
  exclude(api);
  exclude(m);
  if (typeof api?.authType === 'string' && !choice(api.authType, 'apiKey', 'authToken')) privateValues.add(api.authType);
  const extra = Array.isArray(m.extra) ? m.extra.slice(0, 30) : [];
  for (const key of MODEL_ALIASES) exclude(m.alias?.[key]);
  for (const item of extra) exclude(item);
  function modelId(value: unknown) {
    const id = text(value, 120);
    return id && /^[A-Za-z0-9._:/@+[\]-]+$/.test(id) && !privateValues.has(id) ? id : undefined;
  }
  function target(t?: ApiModelTarget): ApiModelTarget | undefined {
    if (!t || typeof t !== 'object' || Array.isArray(t)) return;
    const id = modelId(t.id);
    if (!id) return;
    const label = text(t.label, 40);
    return {
      id, ...(label !== undefined && !privateValues.has(label) && { label }),
      ...(typeof t.m1 === 'boolean' && { m1: t.m1 }),
    };
  }
  const models: ApiModelMap = {};
  for (const key of MODEL_ALIASES) {
    const t = target(m.alias?.[key]);
    if (t) (models.alias ??= {})[key] = t;
  }
  const fallback = modelId(m.fallback);
  if (fallback) models.fallback = fallback;
  for (const item of extra) {
    const t = target(item);
    if (t) (models.extra ??= []).push(t);
  }
  return models;
}

function cleanApi(api: AccountApi): AccountApi | undefined {
  const kind = choice(api.kind, 'api', 'kiro', 'codebuddy');
  if (!kind) return;
  const result: AccountApi = {
    kind, authType: choice(api.authType, 'apiKey', 'authToken'), origin: origin(api.origin) ?? undefined,
    tag: validTag(api.tag) || api.tag === '' ? api.tag : undefined,
    models: modelsOf(api.models, api), modelsCustom: api.modelsCustom === true,
  };
  if (kind === 'kiro') {
    result.kiroMethod = choice(api.kiroMethod, 'google', 'github', 'builderId', 'idc', 'kiroIde', 'kiroCli', 'apiKey');
    const email = text(api.kiroEmail, 200);
    if (email && /^[^\s@:]+@[^\s@:]+$/.test(email)) result.kiroEmail = email;
  }
  if (kind === 'codebuddy' && validId(api.codebuddyAccountId)) result.codebuddyAccountId = api.codebuddyAccountId;
  return result;
}

const unavailableQuota = { status: 'unavailable', value: null, checkedAt: null, fetchedAt: null } as const;

// 初始投影和按时钟重算共用；只遮蔽展示，不改历史样本或时间。
function displayQuota(family: AccountFamily, o: AccountObservation) {
  return family === 'codex' && (o.authMode === 'apiKey' || o.login.status === 'loggedOut') ? unavailableQuota : o.quota;
}

function quotaState<T>(source: AccountQuota<T>, value: T | null): AccountQuota<T> {
  const checkedAt = natural(source?.checkedAt) ?? null;
  const fetchedAt = natural(source?.fetchedAt);
  if (value !== null && fetchedAt !== undefined) {
    const status = choice(source.status, 'ok', 'expired', 'resetPending', 'failed') ?? 'failed';
    return { status, checkedAt, fetchedAt, value,
      ...(source.fullAt !== undefined && { fullAt: natural(source.fullAt) ?? null }) };
  }
  const status = choice(source?.status, 'unavailable', 'failed', 'unknown') ?? 'unknown';
  return { status, checkedAt, fetchedAt: null, value: null };
}

// 仅在行进入索引时复用采集白名单，保留各通道原来的时间和失败标记。
function cleanObservation(family: AccountFamily, o: AccountObservation): AccountObservation {
  const clean = mergeObservation(family, undefined, {
    at: Math.max(natural(o.quota?.fetchedAt) ?? 0, natural(o.credits?.fetchedAt) ?? 0),
    quota: o.quota?.value ?? undefined, credits: o.credits?.value ?? undefined,
    email: o.email, name: o.name, nickname: o.nickname, plan: o.plan, planType: o.planType, authMode: o.authMode,
    lastTest: o.lastTest, resetProbe: o.resetProbe,
  });
  clean.login = {
    status: choice(o.login?.status, 'unknown', 'invalid', 'loggedIn', 'loggedOut') ?? 'unknown',
    checkedAt: natural(o.login?.checkedAt) ?? null, lastLoginAt: natural(o.login?.lastLoginAt) ?? null,
    expiresAt: natural(o.login?.expiresAt) ?? null,
  };
  clean.origin = origin(o.origin);
  if (o.walletCredential) clean.walletCredential = o.walletCredential;
  if (family !== 'pi') {
    type Value = NonNullable<AccountRow['quota']['value']>;
    clean.quota = quotaState<Value>(o.quota, clean.quota.value) as AccountRow['quota'];
  }
  if (clean.credits && o.credits) clean.credits = quotaState(o.credits, clean.credits.value);
  return clean;
}

function cleanGroup(g: DisplayGroup): DisplayGroup {
  return { ...keyOnly(g), name: text(g.name, 64) ?? '', position: natural(g.position) ?? 0 };
}

function cleanRecord(a: AccountRecord): AccountRecord | undefined {
  const removedAt = a.removedAt === null ? null : natural(a.removedAt);
  if (removedAt === undefined) return;
  const maxRuns = natural(a.maxRuns);
  return {
    ...keyOnly(a), place: a.place, label: text(a.label, 40) ?? '', dir: null, removedAt,
    position: natural(a.position) ?? 0, createdAt: natural(a.createdAt) ?? 0, generation: natural(a.generation) ?? 0,
    identityHash: typeof a.identityHash === 'string' ? a.identityHash : undefined,
    hiddenIdentity: typeof a.hiddenIdentity === 'string' ? a.hiddenIdentity : undefined,
    disabled: a.disabled === true, shown: a.shown === true,
    maxRuns: maxRuns && maxRuns <= DELEGATE_MAX_RUNS_LIMIT ? maxRuns : undefined,
    displayGroup: validId(a.displayGroup) ? a.displayGroup : undefined,
    provider: text(a.provider, 64) ?? '', authType: choice(a.authType, 'apiKey', 'custom', 'oauth') ?? 'custom',
    source: choice(a.source, 'browser', 'importLocal'),
    api: a.family === 'claude' && a.api ? cleanApi(a.api) : undefined,
    observation: a.observation ? cleanObservation(a.family, a.observation) : undefined,
  };
}

type Links = Map<string, Set<string>>;
function link(index: Links, group: string | undefined, key: string, add: boolean) {
  if (!group) return;
  const members = index.get(group);
  if (add) {
    if (members) members.add(key);
    else index.set(group, new Set([key]));
  } else if (members?.delete(key) && !members.size) index.delete(group);
}

interface SubagentEntry {
  position: number;
  option: SubagentAccountOption;
  kirocli?: SubagentAccountOption;
}

function compareSubagents(a: SubagentEntry, b: SubagentEntry) {
  return a.position - b.position || compare(a.option.id, b.option.id);
}
function subagentOffset(entries: SubagentEntry[], entry: SubagentEntry) {
  let lo = 0, hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (compareSubagents(entries[mid], entry) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

interface Rank { key: string; priority: number; position: number }
function earlier(a: Rank, b: Rank) {
  return (a.priority - b.priority || a.position - b.position || compare(a.key, b.key)) < 0;
}

// 可按键删除的最小堆。登录、停用和排序变动只调整一条路径，改名不移动元素。
class Candidates {
  private heap: Rank[] = [];
  private offsets = new Map<string, number>();
  first(exclude?: string) {
    const root = this.heap[0];
    if (!root || root.key !== exclude) return root?.key;
    // 排除堆顶后，次优项必在两个子树根中。查询不修改候选池。
    const left = this.heap[1], right = this.heap[2];
    return right && earlier(right, left) ? right.key : left?.key;
  }
  has(key: string) { return this.offsets.has(key); }
  private put(i: number, item: Rank) {
    this.offsets.set(item.key, i);
    this.heap[i] = item;
  }
  set(key: string, position: number, priority?: number) {
    let i = this.offsets.get(key) ?? this.heap.length;
    let next: Rank;
    if (priority === undefined) {
      if (!this.offsets.delete(key)) return;
      next = this.heap.pop()!;
      if (i === this.heap.length) return;
    } else {
      if (this.heap[i]?.priority === priority && this.heap[i].position === position) return;
      next = { key, position, priority };
    }
    while (i > 0 && earlier(next, this.heap[(i - 1) >> 1])) {
      this.put(i, this.heap[(i - 1) >> 1]);
      i = (i - 1) >> 1;
    }
    while (2 * i + 1 < this.heap.length) {
      let j = 2 * i + 1;
      if (this.heap[j + 1] && earlier(this.heap[j + 1], this.heap[j])) j++;
      if (!earlier(this.heap[j], next)) break;
      this.put(i, this.heap[j]);
      i = j;
    }
    this.put(i, next);
  }
}

/** 仅用于界面展示。执行层仍需自行检查凭据和可用性。 */
export class AccountSnapshotIndex {
  private revision: number;
  private records = new Map<string, AccountRecord>();
  // 目录仅随内部清洁记录存活，不进入可枚举字段和公开投影。
  #privateDirs = new WeakMap<AccountRecord, string>();
  private groups = new Map<string, DisplayGroup>();
  private models = new Map<string, ApiModelMap>();
  private followers: Links = new Map();
  private bindings: Links = new Map();
  private members: Links = new Map();
  private identities: Links = new Map();
  private winners = new Map<string, string>();
  private duplicates = new Map<DelegateAccountGroup, number>();
  private activePool = new Map(ACCOUNT_FAMILIES.map(f => [f, new Candidates()]));
  private delegatePool = new Map(DELEGATE_ACCOUNT_GROUPS.map(g => [g, new Candidates()]));
  private active = new Map<AccountFamily, string | undefined>();
  private delegates = new Map<DelegateAccountGroup, string | undefined>();
  private configured: AccountSnapshot['delegateDefaults'] = {};
  private families: AccountFamilyStates;
  /** 有虚拟机账号而本机没装命令行的类型：本机账号不参与默认选择，与账号管理器一致。 */
  private readonly hostOff = new Set<AccountFamily>();
  private rows = new Map<string, AccountRow>();
  private kiroStates = new Map<string, KiroProjection>();
  private subagents = new Map<string, SubagentEntry>();
  private subagentOrder = new Map(ACCOUNT_FAMILIES.map(f => [f, new Array<SubagentEntry>()]));
  private removed = new Map<string, RemovedAccount>();

  constructor(initial: StoredSnapshot, private readonly options: Options = {}) {
    if (natural(initial.revision) === undefined) throw new Error('账号快照版本无效');
    this.revision = initial.revision;
    for (const g of initial.displayGroups) if (validKey(g)) this.groups.set(keyOf(g), cleanGroup(g));
    for (const [tag, group] of Object.entries(initial.groups)) {
      const models = modelsOf(group?.models);
      if (validTag(tag) && models) this.models.set(tag, models);
    }
    const dirty = new Set<string>();
    const buckets = new Set<string>();
    for (const a of initial.accounts) if (validKey(a)) this.replace(keyOf(a), a, dirty, buckets);
    this.select(initial, dirty, buckets);
    this.families = this.familyStates();
    const now = this.time();
    for (const key of dirty) this.render(key, now);
    for (const entries of this.subagentOrder.values()) entries.sort(compareSubagents);
  }

  private time() { return (this.options.now ?? Date.now)(); }

  private connect(a: AccountRecord, add: boolean) {
    const key = keyOf(a);
    if (a.displayGroup) link(this.members, a.family + ':' + a.displayGroup, key, add);
    if (!a.api) return;
    link(this.bindings, a.api.codebuddyAccountId, key, add);
    if (!a.api.modelsCustom || !a.api.models) link(this.followers, tagOf(a.api), key, add);
  }

  private membership(a: AccountRecord, add: boolean, buckets: Set<string>) {
    const bucket = identity(a);
    const group = groupOf(a);
    const size = this.identities.get(bucket)?.size ?? 0;
    if (add ? size > 0 : size > 1) {
      this.duplicates.set(group, (this.duplicates.get(group) ?? 0) + (add ? 1 : -1));
    }
    link(this.identities, bucket, keyOf(a), add);
    buckets.add(bucket);
  }

  private replace(key: string, input: AccountRecord | undefined, dirty: Set<string>, buckets: Set<string>) {
    const old = this.records.get(key);
    const a = input && cleanRecord(input);
    const unchanged = old && a && isDeepStrictEqual(old, a);
    const record = unchanged ? old : a;
    if (old && !unchanged) this.#privateDirs.delete(old);
    if (record && record.id !== 'default' && supportsVm(ACCOUNT_KIND_ENGINE[kindOfRecord(record)])) {
      // 仅目录变化时也要替换或清除旧绑定，不重投等价行。
      this.#privateDirs.delete(record);
      if (input && input.removedAt === null && input.hiddenIdentity === undefined && input.dir) {
        try { this.#privateDirs.set(record, directory(input.dir)); } catch { /* 无效目录不参与发现 */ }
      }
    }
    if (unchanged) return;
    dirty.add(key);
    const sameIdentity = old && a && present(old) && present(a) && identity(old) === identity(a);
    if (old && present(old)) {
      this.connect(old, false);
      if (!sameIdentity) this.membership(old, false, buckets);
      if (!a || !present(a) || groupOf(old) !== groupOf(a)) this.delegatePool.get(groupOf(old))!.set(key, 0);
    }
    if (a) this.records.set(key, a);
    else this.records.delete(key);
    if (a && present(a)) {
      this.connect(a, true);
      if (!sameIdentity) this.membership(a, true, buckets);
      else if (a.position !== old.position || a.createdAt !== old.createdAt) buckets.add(identity(a));
    }
    // 主账号的展示登录态取关联账号。积分、额度更新不触发主账号更新。
    if ((a ?? old)?.family === 'codebuddy' && (!old || !a || old.place !== a.place || old.removedAt !== a.removedAt ||
        !isDeepStrictEqual(old.observation?.login, a.observation?.login) || old.observation?.nickname !== a.observation?.nickname)) {
      for (const main of this.bindings.get((a ?? old)!.id) ?? []) dirty.add(main);
    }
    if (old && (!a || !present(a))) this.activePool.get(old.family)!.set(key, 0);
  }

  private buddy(a: AccountRecord) {
    const id = a.api?.codebuddyAccountId;
    const b = id && this.records.get('codebuddy:' + id);
    return b && b.place !== 'vm' && present(b) ? b.observation : undefined;
  }
  private loggedIn(a: AccountRecord) {
    const o = a.api?.kind === 'codebuddy' ? this.buddy(a) : a.observation;
    return o?.login.status === 'loggedIn';
  }

  private usable(a: AccountRecord) {
    return !!a.place && !a.disabled && (a.place === 'vm' || !this.hostOff.has(a.family));
  }

  private select(state: StoredSnapshot, dirty: Set<string>, buckets: Set<string>) {
    const installed = this.options.families?.();
    for (const family of PER_PLACE) {
      const list = [...this.records.values()].filter(a => a.family === family && a.removedAt === null);
      const off = installed?.[family]?.installed === false && list.some(a => a.place === 'vm');
      if (off === this.hostOff.has(family)) continue;
      if (off) this.hostOff.add(family);
      else this.hostOff.delete(family);
      for (const a of list) dirty.add(keyOf(a));
    }
    // 先在去重前的列表中选当前账号，当前账号再优先赢得同身份的展示位。
    for (const key of dirty) {
      const a = this.records.get(key);
      if (!a || !present(a)) continue;
      const local = a.family === 'claude' || a.family === 'codex';
      // 虚拟机停机时补不了登录观测，没读到不等于没登录，与账号管理器一致。
      const logged = this.loggedIn(a) || (PER_PLACE.has(a.family) && a.place === 'vm'
        && (a.observation?.login.status ?? 'unknown') === 'unknown');
      const priority = !this.usable(a) || (local && !logged) ? undefined
        : a.id === 'default' ? -1 : a.family === 'pi' && !logged ? 1 : 0;
      this.activePool.get(a.family)!.set(key, a.position, priority);
    }
    for (const family of ACCOUNT_FAMILIES) {
      const id = state.active[family];
      const a = validId(id) && this.records.get(family + ':' + id);
      const next = a && present(a) && this.usable(a) ? keyOf(a) : this.activePool.get(family)!.first();
      const old = this.active.get(family);
      if (next === old) continue;
      this.active.set(family, next);
      for (const key of [old, next]) {
        if (!key) continue;
        dirty.add(key);
        const record = this.records.get(key);
        if (record) buckets.add(identity(record));
      }
    }
    for (const bucket of buckets) {
      const prev = this.winners.get(bucket);
      let winner: AccountRecord | undefined;
      let rank = Infinity;
      for (const key of this.identities.get(bucket) ?? []) {
        const a = this.records.get(key)!;
        const r = key === this.active.get(a.family) ? 0 : a.id === 'default' ? 1 : 2;
        if (!winner || r < rank || (r === rank && (a.createdAt - winner.createdAt || order(a, winner)) < 0)) {
          winner = a;
          rank = r;
        }
      }
      const next = winner && keyOf(winner);
      if (next === prev) continue;
      if (prev) dirty.add(prev);
      if (next) { this.winners.set(bucket, next); dirty.add(next); }
      else this.winners.delete(bucket);
    }
    // 批内身份可交换，所有旧胜者撤下后再按最终身份判定。
    for (const key of dirty) {
      const a = this.records.get(key);
      if (!a || !present(a)) continue;
      const visible = this.winners.get(identity(a)) === key;
      this.delegatePool.get(groupOf(a))!.set(key, a.position,
        visible && this.usable(a) ? (this.loggedIn(a) ? 0 : 1) : undefined);
    }
    for (const group of DELEGATE_ACCOUNT_GROUPS) {
      const id = state.delegateDefaults[group];
      if (validId(id)) this.configured[group] = id;
      else delete this.configured[group];
      const pool = this.delegatePool.get(group === 'kirocli' ? 'kiro' : group)!;
      const wanted = validId(id) && familyForGroup(group) + ':' + id;
      const next = wanted && pool.has(wanted) ? wanted : pool.first();
      const old = this.delegates.get(group);
      if (old === next) continue;
      this.delegates.set(group, next);
      if (old) dirty.add(old);
      if (next) dirty.add(next);
    }
  }

  private familyStates(): AccountFamilyStates {
    const given = this.options.families?.();
    const result = {} as AccountFamilyStates;
    for (const family of ACCOUNT_FAMILIES) {
      const source = given?.[family];
      const count = this.duplicates.get(family) ?? 0;
      const state: AccountFamilyStates[AccountFamily] = {
        installed: source?.installed === true, duplicates: count,
      };
      Object.assign(result, { [family]: state });
    }
    const kinds: NonNullable<AccountFamilyStates['claude']['duplicateKinds']> = {};
    for (const kind of ['claude', 'api', 'kiro'] as const) {
      const count = this.duplicates.get(kind);
      if (count) kinds[kind] = count;
    }
    result.claude.duplicates += (kinds.api ?? 0) + (kinds.kiro ?? 0);
    if (result.claude.duplicates) result.claude.duplicateKinds = kinds;
    const sub = given?.claude?.subagent?.claude;
    if (validId(sub)) result.claude.subagent = { claude: sub };
    const local = given?.codebuddy?.localImport;
    result.codebuddy.localImport = {
      available: local?.available === true, nickname: text(local?.nickname, 256) ?? null, added: local?.added === true,
    };
    return result;
  }

  private kiroState(a: AccountRecord, now: number) {
    // 仅消费本代原址、同一代理周期的内存观察；绝不从上一行或登录、余额推导历史。
    const runtime = a.generation > 0 ? this.options.kiroRuntime?.(a.id, a.generation) : undefined;
    const loggedIn = this.loggedIn(a);
    const projected = kiroProjection(runtime, !a.disabled && loggedIn, now);
    if (!loggedIn) delete projected.fields.lastCredential;
    return projected;
  }

  /** 只对比已提交的内存投影，不提前改变候选或发布状态。 */
  projectionChanges(families: readonly AccountFamily[], kiroTargets?: ReadonlyArray<{ id: string; generation: number }> | 'all'): AccountChange[] {
    const changes: AccountChange[] = [];
    if (families.length) {
      const latest = this.familyStates();
      const changed = ACCOUNT_FAMILIES.filter(f => families.includes(f) && !isDeepStrictEqual(this.families[f], latest[f]));
      if (changed.length) changes.push({ op: 'invalidateProjection', families: changed });
    }
    if (!kiroTargets || !this.options.kiroRuntime) return changes;
    const now = this.time();
    const check = (key: string, a: AccountRecord) => {
      if (!isDeepStrictEqual(this.kiroStates.get(key), this.kiroState(a, now))) {
        changes.push({ op: 'invalidateProjection', key: keyOnly(a), generation: a.generation });
      }
    };
    if (kiroTargets === 'all') {
      for (const key of this.kiroStates.keys()) check(key, this.records.get(key)!);
    } else {
      const seen = new Set<string>();
      for (const { id, generation } of kiroTargets) {
        if (!validId(id)) continue;
        const key = 'claude:' + id;
        if (seen.has(key) || !this.kiroStates.has(key)) continue;
        const a = this.records.get(key)!;
        if (generation !== a.generation) continue;
        seen.add(key);
        check(key, a);
      }
    }
    return changes;
  }

  private project(a: AccountRecord, now: number): AccountRow {
    const { family, id, label, disabled, shown, api } = a;
    const key = keyOf(a);
    const o = this.visibleObservation(a, now);
    const running = natural(this.options.running?.({ family, id }));
    const common = {
      id, label, place: a.place ?? null, disabled, showInQuota: shown, login: o.login, plan: o.plan ?? null,
      active: this.active.get(family) === key, isDefault: id === 'default',
      delegateDefault: this.delegates.get(groupOf(a)) === key,
      displayGroupId: a.displayGroup ?? null, maxRuns: a.maxRuns ?? DEFAULT_DELEGATE_MAX_RUNS,
      ...(running !== undefined && { running }),
      ...(o.lastTest && { lastTest: o.lastTest }),
    };
    const probe = o.resetProbe ? { resetProbe: o.resetProbe } : {};
    const email = o.email ?? null;
    // mergeObservation 已按族检查额度结构。
    type Quota<F extends AccountFamily> = Extract<AccountRow, { family: F }>['quota'];
    switch (family) {
      case 'agy':
        return { ...common, family, email, quota: o.quota as Quota<'agy'>, ...probe,
          unifiedQuota: agyQuotaToUnified((o.quota as Quota<'agy'>).value, now) };
      case 'codex': {
        const quota = displayQuota(family, o) as Quota<'codex'>;
        return {
          ...common, family, email, quota, planType: o.planType ?? null,
          unifiedQuota: o.authMode === 'apiKey' ? { family, windows: [], sampledAt: null, unavailableReason: 'unsupported' }
            : codexQuotaToUnified(quota.value, now),
          authMode: o.authMode === 'account' ? null : o.authMode ?? null, ...probe,
        };
      }
      case 'dsh':
        return {
          ...common, family, email, quota: o.quota as Quota<'dsh'>, origin: o.origin ?? null,
          unifiedQuota: dshQuotaToUnified({ quota: (o.quota as Quota<'dsh'>).value, baseUrl: o.origin }),
          authMode: o.authMode === 'chatgpt' ? null : o.authMode ?? null,
        };
      case 'pi':
        return {
          ...common, family, email, quota: o.quota as Quota<'pi'>, unifiedQuota: piQuotaToUnified(), provider: a.provider!,
          providerName: o.name ?? a.provider!, authType: a.authType!,
        };
      case 'codebuddy':
        return {
          ...common, family, nickname: o.nickname ?? null, source: a.source ?? null,
          quota: o.quota as Quota<'codebuddy'>, credits: o.credits!,
          unifiedQuota: buddyQuota({ quota: (o.quota as Quota<'codebuddy'>).value ?? undefined, credits: o.credits?.value ?? undefined }, now),
        };
      case 'claude': {
        const row: Omit<Extract<AccountRow, { family: 'claude' }>, 'unifiedQuota'> = {
          ...common, family, name: o.name ?? null, quota: o.quota as Quota<'claude'>,
        };
        if (!api) return { ...row, ...probe, unifiedQuota: subscriptionQuota(row, now) };
        const tag = tagOf(api);
        if (tag) row.apiTag = tag;
        const custom = !!(api.modelsCustom && api.models);
        const group = !custom && tag ? this.models.get(tag) : undefined;
        const models = group ?? api.models;
        const follows = group ? { followsGroup: true } : {};
        if (api.kind !== 'api') {
          row.modelMap = { custom, source: api.kind, autoUpdates: api.kind === 'kiro', ...follows };
        }
        if (api.kind === 'kiro') {
          const email = api.kiroEmail ?? o.email ?? null;
          row.name = label || email || 'Kiro';
          row.plan = 'Kiro';
          const kiro = this.kiroState(a, now);
          this.kiroStates.set(key, kiro);
          row.kiro = {
            method: api.kiroMethod ?? 'builderId', email, ...kiro.fields,
            ...(models && { models }), ...(custom && { modelsCustom: true }),
            ...(this.delegates.get('kirocli') === key && { kirocliDelegateDefault: true }),
          };
        } else {
          row.api = {
            authType: api.authType ?? 'apiKey', origin: origin(api.origin), ...follows, ...(models && { models }),
          };
          row.name = label || o.name || row.api.origin;
          if (api.kind === 'codebuddy') {
            const buddy = this.buddy(a);
            const accountId = api.codebuddyAccountId;
            row.name = label || 'CodeBuddy · ' + (buddy?.nickname || accountId || '');
            row.plan = 'CodeBuddy';
            row.login = buddy?.login ?? observationView('codebuddy', undefined, now).login;
            if (accountId) row.codebuddy = { accountId, loggedIn: row.login.status === 'loggedIn' };
          }
        }
        return { ...row, unifiedQuota: subscriptionQuota(row, now) };
      }
    }
  }

  private render(key: string, now: number, delta?: AccountDelta) {
    const a = this.records.get(key);
    const old = this.rows.get(key);
    const tomb = this.removed.get(key);
    if (a && present(a) && this.winners.get(identity(a)) === key) {
      if (a.api?.kind !== 'kiro' && old?.family === 'claude' && old.kiro) this.kiroStates.delete(key);
      const row = this.project(a, now);
      if (!isDeepStrictEqual(row, old)) {
        this.rows.set(key, row);
        this.updateSubagent(key, row, a.position, !!delta);
        delta?.upserts.push(row);
      } else {
        // position 不在公开行里，单独移动时复用同一候选。
        const entry = this.subagents.get(key);
        if (entry && entry.position !== a.position) this.moveSubagent(key, row.family, { ...entry, position: a.position });
      }
    } else if (old) {
      this.rows.delete(key);
      this.kiroStates.delete(key);
      this.moveSubagent(key, old.family, undefined);
      delta?.removals.push(keyOnly(old));
    }
    if (a && a.removedAt !== null) {
      const removed = { ...keyOnly(a), kind: kindOfRecord(a), label: a.label, removedAt: a.removedAt };
      if (!isDeepStrictEqual(removed, tomb)) {
        this.removed.set(key, removed);
        if (delta) (delta.removedUpserts ??= []).push(removed);
      }
    } else if (tomb) {
      this.removed.delete(key);
      if (delta) (delta.removedRemovals ??= []).push(keyOnly(tomb));
    }
  }

  /** 纯代理变化只替换运行态字段。资格可单独变化，此时仍提交该帧，但不伪造公开行变更。 */
  private renderKiroRuntime(key: string, now: number, delta: AccountDelta) {
    const old = this.rows.get(key);
    if (old?.family !== 'claude' || !old.kiro) return;
    const previous = this.kiroStates.get(key);
    const next = this.kiroState(this.records.get(key)!, now);
    // 候选展示字段不依赖代理状态；CLI 资格直接读取本帧缓存，不必重建或重排候选。
    const sameFields = isDeepStrictEqual(previous?.fields, next.fields);
    if (!sameFields || previous?.eligible !== next.eligible) this.kiroStates.set(key, next);
    if (sameFields) return;
    const { kirocli, kirocliReason, lastCredential, ...base } = old.kiro;
    const row = { ...old, kiro: { ...base, ...next.fields } };
    row.unifiedQuota = subscriptionQuota(row, now);
    this.rows.set(key, row);
    delta.upserts.push(row);
  }

  private visibleObservation(record: AccountRecord, now: number) {
    const o = observationView(record.family, record.observation, now);
    if (!o.quota.value || !('wallets' in o.quota.value)) return o;
    const dir = this.#privateDirs.get(record);
    const visible = this.options.walletVisible ? dir && this.options.walletVisible(record, dir) : o.authMode === 'apiKey';
    return visible ? o : { ...o, quota: unavailableQuota };
  }

  private current(row: AccountRow, now: number): AccountRow {
    const o = this.visibleObservation(this.records.get(keyOf(row))!, now);
    const running = natural(this.options.running?.(keyOnly(row)));
    const quota = displayQuota(row.family, o);
    const expired = row.unifiedQuota.windows.some(w => !w.unavailableReason && w.resetsAt !== null && w.resetsAt <= now);
    if (!expired && quota === row.quota && running === row.running && (row.family !== 'codebuddy' || o.credits === row.credits)) return row;
    const updated = { ...row };
    if (expired) {
      const windows = row.unifiedQuota.windows.map(w => w.resetsAt !== null && w.resetsAt <= now
        ? { ...w, unavailableReason: 'expired' as const } : w);
      updated.unifiedQuota = { ...row.unifiedQuota, windows,
        unavailableReason: windows.every(w => w.unavailableReason) ? 'expired' : null };
    }
    if (row.quota.value && 'wallets' in row.quota.value || quota.value && 'wallets' in quota.value) {
      updated.unifiedQuota = dshQuotaToUnified({ quota: quota.value && 'wallets' in quota.value ? quota.value : null, baseUrl: o.origin });
    }
    updated.quota = quota;
    if (updated.family === 'codebuddy') updated.credits = o.credits!;
    if (running !== undefined) updated.running = running;
    else delete updated.running;
    return updated;
  }

  /** 单行展示，隐藏、重复和已移除的账号均不可见。 */
  view(key: AccountKey): AccountRow | undefined {
    const row = this.rows.get(keyOf(key));
    return row && structuredClone(this.current(row, this.time()));
  }

  /** 复用 select 已选出的当前账号，不读取目录或重新探测登录。 */
  activeId(family: AccountFamily): string | null {
    const key = this.active.get(family);
    return key ? this.records.get(key)?.id ?? null : null;
  }

  /** 仅供进程内发现代理定义，目录不进入公开投影。 */
  activeClaudeDir(): string | null {
    const key = this.active.get('claude');
    const row = key && this.records.get(key);
    return row && !row.disabled ? this.#privateDirs.get(row) ?? null : null;
  }

  /** 移除预览用生效默认，而非展示行上标记本机账号的 isDefault。 */
  accountUsage(key: AccountKey): Omit<AccountUsage, 'boundSessions'> | undefined {
    const token = keyOf(key);
    const row = this.rows.get(token);
    if (!row) return;
    const isDefault = this.active.get(row.family) === token;
    const next = isDefault && this.activePool.get(row.family)!.first(token);
    return {
      running: this.current(row, this.time()).running ?? 0,
      isDefault,
      ...(isDefault && { nextDefault: next ? this.records.get(next)?.id ?? null : null }),
      delegateDefault: DELEGATE_ACCOUNT_GROUPS.filter(group => this.delegates.get(group) === token),
    };
  }

  /** 只供服务端查询缓存模型。候选索引与可见行使用同一去重、停用和登录规则。 */
  subagentModelSource(key: AccountKey): { generation: number; row: Readonly<AccountRow> } | undefined {
    if (!validKey(key)) return;
    const token = keyOf(key);
    if (!this.subagents.has(token)) return;
    const row = this.rows.get(token);
    const record = this.records.get(token);
    if (row && record) return { generation: record.generation, row: structuredClone(row) };
  }

  private updateSubagent(key: string, row: AccountRow, position: number, incremental: boolean) {
    const option = subagentOption(row);
    if (!option) return this.moveSubagent(key, row.family, undefined);
    const kirocli: SubagentAccountOption | undefined = option.group === 'kiro'
      ? { backend: 'kirocli', id: row.id, label: row.label || row.id, group: 'kirocli' } : undefined;
    const prev = this.subagents.get(key);
    if (prev && prev.position === position) {
      prev.option = option;
      prev.kirocli = kirocli;
    } else this.moveSubagent(key, row.family, { position, option, kirocli }, incremental);
  }

  /** 初建时各族只排序一次。增删和移动只在所属族二分定位，普通改名不改序。 */
  private moveSubagent(key: string, family: AccountFamily, next: SubagentEntry | undefined, incremental = true) {
    const entries = this.subagentOrder.get(family)!;
    const prev = this.subagents.get(key);
    if (prev) {
      entries.splice(subagentOffset(entries, prev), 1);
      this.subagents.delete(key);
    }
    if (!next) return;
    this.subagents.set(key, next);
    if (incremental) entries.splice(subagentOffset(entries, next), 0, next);
    else entries.push(next);
  }

  subagentAccounts(kirocliInstalled: boolean): SubagentAccountOption[] {
    const out: SubagentAccountOption[] = [];
    const extra: SubagentAccountOption[] = [];
    for (const entries of this.subagentOrder.values()) {
      for (const { option, kirocli } of entries) {
        out.push({ ...option, label: subagentLabel(option.label) });
        if (!kirocliInstalled || !kirocli) continue;
        if (this.kiroStates.get('claude:' + option.id)?.eligible) extra.push({ ...kirocli, label: subagentLabel(kirocli.label) });
      }
    }
    return extra.length ? out.concat(extra) : out;
  }

  /** 索引按写入先后存放，展示一律按用户排好的位置。 */
  private readonly byPosition = (a: AccountKey, b: AccountKey) => order(this.records.get(keyOf(a))!, this.records.get(keyOf(b))!);
  private ordered(): AccountRow[] { return [...this.rows.values()].sort(this.byPosition); }

  /** 只投影可见账号，不触发管理器探测，也不把目录传给拓扑。 */
  topologyAccounts(): TopologyAccount[] {
    const result: TopologyAccount[] = [];
    for (const row of this.ordered()) {
      const record = this.records.get(keyOf(row))!;
      const kind = kindOfRecord(record);
      const bridge = ('codebuddy' in row && !!row.codebuddy) || ('kiro' in row && !!row.kiro && !row.kiro.vm);
      const type = bridge ? row.family : ACCOUNT_KIND_ENGINE[kind];
      const engine = MAIN_ENGINES[type];
      const name = 'kiro' in row && row.kiro?.vm ? row.kiro.email : 'name' in row ? row.name
        : 'nickname' in row ? row.nickname : ('email' in row && row.email) || ('providerName' in row && row.providerName);
      const entry: TopologyAccount = {
        ref: { machine: 'local', type, accountId: row.id }, state: 'unknown', isDefault: row.isDefault,
        label: row.label || name || (row.isDefault ? '默认账号' : row.id), icon: 'icon' in engine ? engine.icon : type,
        groupLabel: 'topologyLabel' in engine ? engine.topologyLabel : engine.label,
      };
      if (bridge) entry.unsupported = '桥接账号不能在虚拟机里使用';
      else if (!supportsVm(type)) entry.directOnly = '还不能在虚拟机里运行，只能直连';
      else {
        const isolated = ownsVmDirectory(kind, this.#privateDirs.get(record));
        if ('topologyCheckPlace' in engine ? !row.place || isolated !== (row.place === 'vm') : !isolated) {
          entry.unsupported = '请重新添加账号，在虚拟机里登录';
        }
      }
      result.push(entry);
    }
    return result;
  }

  snapshot(): AccountSnapshot {
    const now = this.time();
    const rows = this.ordered().map(row => this.current(row, now));
    return structuredClone({
      revision: this.revision, rows, removed: [...this.removed.values()].sort(this.byPosition),
      families: this.familyStates(), displayGroups: [...this.groups.values()].sort(order).map(groupView),
      apiGroups: Object.fromEntries([...this.models].map(([tag, models]) => [tag, { models }])),
      delegateDefaults: this.configured,
    });
  }

  apply(event: AccountCommit, changed: StoredSnapshot): AccountDelta {
    if (!Number.isSafeInteger(event.revision) || event.revision !== this.revision + 1 || changed.revision !== event.revision) {
      throw new Error('账号快照版本不连续');
    }
    const delta: AccountDelta = { baseRevision: this.revision, revision: event.revision, upserts: [], removals: [] };
    const dirty = new Set<string>();
    const buckets = new Set<string>();
    const inputs = new Map(changed.accounts.filter(validKey).map(a => [keyOf(a), a]));
    for (const item of event.keys) {
      if (!validKey(item)) continue;
      const key = keyOf(item);
      this.replace(key, inputs.get(key), dirty, buckets);
    }
    if (event.panelInitialized && changed.quotaPanelAccounts) {
      // 首次由“全部”切换到显式名单，非目标行也可能变为隐藏。
      const panel = new Set(changed.quotaPanelAccounts);
      for (const [key, a] of this.records) {
        if (a.shown === panel.has(key)) continue;
        a.shown = panel.has(key);
        dirty.add(key);
      }
    }
    const groups = new Map(changed.displayGroups.filter(validKey).map(g => [keyOf(g), cleanGroup(g)]));
    for (const item of event.displayGroups) {
      if (!validKey(item)) continue;
      const key = keyOf(item);
      const old = this.groups.get(key);
      const next = groups.get(key);
      if (next) {
        this.groups.set(key, next);
        if (old?.name !== next.name) (delta.displayGroupUpserts ??= []).push(groupView(next));
      } else if (old) {
        this.groups.delete(key);
        (delta.displayGroupRemovals ??= []).push({ family: item.family, groupId: item.id });
        for (const k of this.members.get(key) ?? []) {
          delete this.records.get(k)!.displayGroup;
          dirty.add(k);
        }
        this.members.delete(key);
      }
    }
    for (const tag of event.tags) {
      if (!validTag(tag)) continue;
      const models = modelsOf(changed.groups[tag]?.models);
      if (isDeepStrictEqual(models, this.models.get(tag))) continue;
      if (models) this.models.set(tag, models);
      else this.models.delete(tag);
      (delta.apiGroups ??= {})[tag] = models ? { models } : null;
      for (const k of this.followers.get(tag) ?? []) dirty.add(k);
    }
    for (const group of DELEGATE_ACCOUNT_GROUPS) {
      const id = changed.delegateDefaults[group];
      const next = validId(id) ? id : undefined;
      if (this.configured[group] !== next) {
        (delta.delegateDefaults ??= {})[group] = next ?? null;
      }
    }
    this.select(changed, dirty, buckets);
    const now = this.time();
    for (const key of dirty) this.render(key, now, delta);
    // readCommit 不返回纯投影键的记录；混合批次中已按最新业务数据渲染过的键不重复处理。
    for (const item of event.projectionKeys ?? []) {
      if (!validKey(item)) continue;
      const key = keyOf(item);
      if (dirty.has(key)) continue;
      dirty.add(key);
      this.renderKiroRuntime(key, now, delta);
    }
    const families = this.familyStates();
    for (const family of ACCOUNT_FAMILIES) {
      if (!isDeepStrictEqual(this.families[family], families[family])) {
        Object.assign(delta.families ??= {}, { [family]: families[family] });
      }
    }
    this.families = families;
    this.revision = event.revision;
    return structuredClone(delta);
  }
}
