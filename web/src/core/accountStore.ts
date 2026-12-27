import { hasRemovedAccountKind, type AccountDelta, type AccountDisplayGroup, type AccountKey, type AccountSnapshot } from '@cosyee/shared';

const accountKey = ({ family, id }: AccountKey) => `${family}:${id}`;
const groupKey = ({ family, groupId }: Pick<AccountDisplayGroup, 'family' | 'groupId'>) => `${family}:${groupId}`;
const validRevision = (value: number) => Number.isSafeInteger(value) && value >= 0;

// 每个集合独立判重。软移除会同时从 rows 删除、向 removed 添加同一账号。
function uniqueKeys<K>(key: (item: K) => string, upserts: K[], removals: K[] = []): boolean {
  if (!Array.isArray(upserts) || !Array.isArray(removals)) return false;
  const count = upserts.length + removals.length;
  if (count < 2) return count === 0 || !!(upserts[0] ?? removals[0]);
  const seen = new Set<string>();
  for (const items of [upserts, removals]) {
    for (const item of items) {
      if (!item) return false;
      const id = key(item);
      if (seen.has(id)) return false;
      seen.add(id);
    }
  }
  return true;
}

function validSnapshot(snapshot: AccountSnapshot): boolean {
  return validRevision(snapshot?.revision)
    && uniqueKeys(accountKey, snapshot.rows)
    && uniqueKeys(accountKey, snapshot.removed) && snapshot.removed.every(hasRemovedAccountKind)
    && uniqueKeys(groupKey, snapshot.displayGroups);
}

function validDelta(delta: AccountDelta): boolean {
  if (!validRevision(delta?.revision) || !validRevision(delta.baseRevision) || delta.revision <= delta.baseRevision) return false;
  const { removedUpserts = [], displayGroupUpserts = [] } = delta;
  return Array.isArray(delta.removals) && uniqueKeys(accountKey, delta.upserts, delta.removals)
    && uniqueKeys(accountKey, removedUpserts, delta.removedRemovals) && removedUpserts.every(hasRemovedAccountKind)
    && uniqueKeys(groupKey, displayGroupUpserts, delta.displayGroupRemovals);
}

// 服务端重建索引后发出的空跳帧只提示版本。即使本地合法版本恰好为 0，也不能拿它合成快照。
function isRecoveryHint(delta: AccountDelta): boolean {
  return delta.baseRevision === 0 && delta.revision > 1
    && !delta.upserts.length && !delta.removals.length
    && !delta.removedUpserts?.length && !delta.removedRemovals?.length
    && !delta.displayGroupUpserts?.length && !delta.displayGroupRemovals?.length
    && !Object.keys(delta.families ?? {}).length && !Object.keys(delta.apiGroups ?? {}).length
    && !Object.keys(delta.delegateDefaults ?? {}).length;
}

// 同键整行替换，保留原位置和其余行的引用；新键按帧内顺序追加。
function patchList<K, T extends K>(list: T[], key: (item: K) => string, upserts: T[] = [], removals: K[] = []): T[] {
  if (!upserts.length && !removals.length) return list;
  const changes = new Map<string, T | null>();
  for (const item of upserts) changes.set(key(item), item);
  for (const item of removals) changes.set(key(item), null);
  const result: T[] = [];
  for (const item of list) {
    const id = key(item);
    const replacement = changes.get(id);
    if (replacement !== null) result.push(replacement ?? item);
    changes.delete(id);
  }
  for (const item of changes.values()) if (item !== null) result.push(item);
  return result;
}

function patchRecord<T>(current: Record<string, T>, changes?: Record<string, T | null>): Record<string, T> {
  if (!changes) return current;
  const result = { ...current };
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) delete result[key];
    else Object.defineProperty(result, key, { value, enumerable: true, configurable: true, writable: true });
  }
  return result;
}

function merge(snapshot: AccountSnapshot, delta: AccountDelta): AccountSnapshot {
  return {
    revision: delta.revision,
    rows: patchList(snapshot.rows, accountKey, delta.upserts, delta.removals),
    removed: patchList(snapshot.removed, accountKey, delta.removedUpserts, delta.removedRemovals),
    families: delta.families ? { ...snapshot.families, ...delta.families } : snapshot.families,
    displayGroups: patchList(snapshot.displayGroups, groupKey, delta.displayGroupUpserts, delta.displayGroupRemovals),
    apiGroups: patchRecord(snapshot.apiGroups, delta.apiGroups),
    delegateDefaults: patchRecord(snapshot.delegateDefaults, delta.delegateDefaults),
  };
}

// 慢请求期间只保留有限帧；溢出仍记住最高版本，不能把缺帧的快照当成已同步。
const MAX_PENDING = 128;

/** 同一用户共享一个实例。快照及传入的帧按只读使用，首次 ensure 前不发请求。 */
export function createAccountStore(fetchSnapshot: () => Promise<AccountSnapshot>) {
  const listeners = new Set<() => void>();
  const pending = new Map<number, AccountDelta>();
  let snapshot: AccountSnapshot | null = null;
  let flight: Promise<AccountSnapshot> | null = null;
  let generation = 0;
  let used = false;
  let refreshPending = false;
  let target = 0;
  let nextAt = Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduledAt = Infinity;
  let notifyPending = false;

  function update(next: AccountSnapshot | null, now: number) {
    const view = next && accountTimeView(next, now);
    nextAt = view?.nextAt ?? Infinity;
    const current = view?.snapshot ?? null;
    if (snapshot !== current) {
      snapshot = current;
      notifyPending = true;
    }
  }

  // 热重挂载和休眠后的首次读取可能早于定时器。渲染期间只更新缓存，
  // 由已排定的回调或前台事件通知其他订阅者，不在 getSnapshot 里触发渲染。
  function getSnapshot() {
    if (nextAt !== Infinity) {
      const now = Date.now();
      if (now >= nextAt) update(snapshot, now);
    }
    return snapshot;
  }

  function cancelTimer() {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
    scheduledAt = Infinity;
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', resume);
    if (typeof window !== 'undefined') {
      window.removeEventListener('pageshow', resume);
      window.removeEventListener('focus', resume);
    }
  }

  function resume() {
    cancelTimer();
    publish(snapshot);
  }

  function schedule() {
    const at = listeners.size ? nextAt : Infinity;
    if (at === scheduledAt) return;
    cancelTimer();
    if (at === Infinity) return;
    scheduledAt = at;
    // 限制浏览器 setTimeout 的有符号 32 位延迟，避免客户端时钟严重落后时空转。
    const delay = Math.max(1, Math.min(2_147_483_647, at - Date.now()));
    const id = setTimeout(() => {
      if (timer === id) resume();
    }, delay);
    timer = id;
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', resume);
    if (typeof window !== 'undefined') {
      window.addEventListener('pageshow', resume);
      window.addEventListener('focus', resume);
    }
  }

  function publish(next: AccountSnapshot | null) {
    if (snapshot === next) getSnapshot();
    else update(next, Date.now());
    schedule();
    if (!notifyPending) return;
    notifyPending = false;
    for (const listener of listeners) listener();
  }

  function replay(start: AccountSnapshot): AccountSnapshot {
    if (start.revision >= target) return start;
    // 缺口未闭合时不重复构建、发布低于目标的中间快照。
    const chain: AccountDelta[] = [];
    let revision = start.revision;
    while (revision < target) {
      const delta = pending.get(revision);
      if (!delta) return start;
      // 入队已校验，回放仍要求严格前进，防止调用方意外改写在途帧造成循环。
      if (delta.baseRevision !== revision || !validRevision(delta.revision) || delta.revision <= revision) {
        pending.delete(revision);
        return start;
      }
      chain.push(delta);
      revision = delta.revision;
    }
    return chain.every(validDelta) ? chain.reduce(merge, start) : start;
  }

  async function refresh(epoch: number): Promise<AccountSnapshot> {
    // 请求出发后才出现的缺口可能跨过响应版本。先回放连续帧，仍缺时最多追读一次。
    for (let attempt = 0; ; attempt++) {
      const fetched = await fetchSnapshot();
      if (epoch !== generation) throw new Error('账号缓存已清空');
      if (!validSnapshot(fetched)) throw new Error('账号快照版本或集合键无效');
      const next = replay(snapshot && snapshot.revision >= fetched.revision ? snapshot : fetched);
      if (next.revision < target) {
        if (attempt === 0) continue;
        throw new Error('账号快照版本落后，稍后重试');
      }
      pending.clear();
      refreshPending = false;
      flight = null;
      publish(next);
      if (epoch !== generation) throw new Error('账号缓存已清空');
      return snapshot ?? next;
    }
  }

  function load(): Promise<AccountSnapshot> {
    if (flight) return flight;
    const request = refresh(generation);
    flight = request;
    // 后台补齐没有调用方等待。保留原 Promise 的拒绝给 ensure，失败后允许重试。
    void request.catch(() => {
      if (flight === request) flight = null;
    });
    return request;
  }

  function ensure(): Promise<AccountSnapshot> {
    used = true;
    getSnapshot();
    if (snapshot && snapshot.revision >= target && !refreshPending) return Promise.resolve(snapshot);
    return load();
  }

  function reconnect(): void {
    if (!used) return;
    refreshPending = true;
    void load();
  }

  // 首帧可能晚于首次 GET 生成。只提高补齐目标，与在途请求共用回放和有界追读。
  function hintRevision(rev: number): void {
    if (!used || !validRevision(rev) || rev <= (snapshot?.revision ?? 0)) return;
    target = Math.max(target, rev);
    void load();
  }

  function apply(delta: AccountDelta): void {
    if (!used || (snapshot && validRevision(delta?.revision) && delta.revision <= snapshot.revision)) return;
    // 坏帧不能进入待放队列，也不能用其版本抬高补取目标。
    if (!validDelta(delta)) return reconnect();
    if (isRecoveryHint(delta)) return hintRevision(delta.revision);
    target = Math.max(target, delta.revision);
    if (snapshot && delta.baseRevision === snapshot.revision && delta.revision === target) {
      pending.clear();
      publish(merge(snapshot, delta));
      return;
    }
    if (!pending.has(delta.baseRevision)) {
      if (pending.size >= MAX_PENDING) pending.clear();
      pending.set(delta.baseRevision, delta);
    }
    if (snapshot && pending.has(snapshot.revision)) {
      const next = replay(snapshot);
      if (next.revision >= target) {
        pending.clear();
        publish(next);
        return;
      }
    }
    void load();
  }

  return {
    getGeneration: () => generation,
    getSnapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) publish(snapshot);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) cancelTimer();
      };
    },
    ensure,
    apply,
    hintRevision,
    // 由连接层在断线恢复时调用，首次连接不调用。
    reconnect,
    clear(): void {
      generation++;
      flight = null;
      used = refreshPending = false;
      target = 0;
      pending.clear();
      publish(null);
    },
  };
}

type Row = AccountSnapshot['rows'][number];
type Sample = Row['quota'] | Extract<Row, { family: 'codebuddy' }>['credits'];
const deadlines = new WeakMap<Sample, { reset: number; expires: number }>();

// 与服务端 account-observation 的 view / resetDue 对齐，TTL 只看最近成功采样时间。
function sampleDeadlines(sample: Sample & { fetchedAt: number }) {
  const cached = deadlines.get(sample);
  if (cached) return cached;
  let expires = sample.fetchedAt + 15 * 60_000;
  let reset = Infinity;
  const consider = (time?: number | null) => {
    if (time != null && time < reset) reset = time;
  };
  const value = sample.value;
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) consider(item.resetAt);
  } else if ('kind' in value) {
    if (!value.info || typeof value.info !== 'object' || Array.isArray(value.info)) return null;
    if (value.kind === 'kiro') consider(value.info.resetsAt);
    else {
      // 旧版 UsageInfo 可能只有 at，没有窗口时仍按 fetchedAt 计算 TTL。
      const limits = value.info.limits ?? [];
      if (!Array.isArray(limits)) return null;
      for (const limit of limits) {
        if (!limit || typeof limit !== 'object') return null;
        consider(limit.resetsAt);
      }
    }
  } else if ('credits' in value) {
    for (const group of value.groups) {
      consider(group.resetsAt);
      if (group.expiresAt != null && group.expiresAt < expires) expires = group.expiresAt;
    }
  } else if (!('wallets' in value)) {
    if ('fetchedAt' in value) {
      for (const group of value.groups) {
        consider(group.primary?.resetsAt);
        consider(group.secondary?.resetsAt);
      }
    } else {
      for (const group of value.groups) for (const bucket of group.buckets) consider(bucket.resetsAt);
    }
  }
  const result = { reset, expires };
  deadlines.set(sample, result);
  return result;
}

function accountTimeView(snapshot: AccountSnapshot, now: number) {
  let nextAt = Infinity;
  function age<T extends Sample>(sample: T): T {
    if (sample.fetchedAt === null || sample.status === 'failed' || sample.status === 'expired') return sample;
    const times = sampleDeadlines(sample);
    if (!times) return { ...sample, status: 'failed', value: null, fetchedAt: null };
    const { reset, expires } = times;
    if (expires <= now) return { ...sample, status: 'expired' };
    nextAt = Math.min(nextAt, expires);
    // 服务端已判定待重置时，即使客户端时钟落后也不能恢复为 ok。
    if (sample.status === 'resetPending') return sample;
    if (reset <= now) return { ...sample, status: 'resetPending' };
    nextAt = Math.min(nextAt, reset);
    return sample;
  }

  let rows: Row[] | undefined;
  for (const [index, row] of snapshot.rows.entries()) {
    const quota = age(row.quota);
    let next = row;
    if (row.family === 'codebuddy') {
      const credits = age(row.credits);
      if (credits !== row.credits) next = { ...row, credits };
    }
    if (quota !== row.quota) {
      if (next === row) next = { ...row };
      next.quota = quota;
    }
    if (next !== row) {
      rows ??= snapshot.rows.slice();
      rows[index] = next;
    }
  }
  return { snapshot: rows ? { ...snapshot, rows } : snapshot, nextAt };
}
