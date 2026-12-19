import { isDeepStrictEqual } from 'node:util';
import type { StopInfo, StopKind, StopState } from '@cosyee/shared';
import { isSafeId } from '../../paths.js';
import {
  cloneStop as copyFields, RATE_LIMIT_BUFFER_MS, RECOVER_RETRY_DELAY_MS,
  type StopChangeListener, type StopEntry, type StopStoreOptions,
} from '../../stops.js';
import type { OperationIdentity, Store } from '../runtime/store.js';

const kinds: StopKind[] = ['rate_limit', 'transient', 'fatal', 'interrupted'];
const states: StopState[] = ['waiting', 'retrying', 'compacting', 'gave_up', 'stopped'];

/** 必填字段按旧 state.json 读档规则清洗，嵌套快照与旧层共用同一份白名单。 */
export function cloneStop(value: unknown): StopInfo | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const info = value as StopInfo;
  if (!kinds.includes(info.kind) || !states.includes(info.state) || typeof info.reason !== 'string') return null;
  const next = copyFields(info);
  next.attempts = Number.isFinite(info.attempts) ? Math.max(0, Math.floor(info.attempts)) : 0;
  next.at = Number.isFinite(info.at) ? info.at : 0;
  return next;
}

export function due(stop: StopInfo, now: number) {
  if (stop.state !== 'waiting' || typeof stop.retryAt !== 'number'
    || !Number.isFinite(stop.retryAt) || stop.retryAt > now) return false;
  // 已到期的动作失败后等待用户重新选择，失败时尚未到期的原排期仍有效。
  if (stop.error && stop.retryAt <= stop.at) return false;
  return true;
}

function dueStop(data: unknown, now: number) {
  const info = cloneStop(data);
  return info && due(info, now) ? info : null;
}

export function importLegacyStops(records: unknown): Record<string, StopInfo> {
  const result: Record<string, StopInfo> = Object.create(null);
  if (records && typeof records === 'object' && !Array.isArray(records)) {
    for (const [id, value] of Object.entries(records)) {
      if (!isSafeId(id) || id === '__proto__') continue;
      const info = cloneStop(value);
      if (info) result[id] = info;
    }
  }
  return result;
}

// 身份只跟随本次读写的快照，不进入用户字段，也不重新绑定调用方传来的旧对象。
const identities = new WeakMap<StopInfo, OperationIdentity>();

function storedStop(data: unknown, identity: OperationIdentity): StopInfo | null {
  const info = cloneStop(data);
  if (info) identities.set(info, identity);
  return info;
}

function sameIdentity(a: OperationIdentity, b: OperationIdentity) {
  return a.kind === b.kind && a.sessionId === b.sessionId && a.token === b.token;
}

export function copyScheduledStop(info: StopInfo): StopInfo {
  const copy = structuredClone(info);
  const identity = identities.get(info);
  if (identity) identities.set(copy, identity);
  return copy;
}

export function sameScheduledStop(a: StopInfo | null | undefined, b: StopInfo | null | undefined): boolean {
  if (!isDeepStrictEqual(a, b)) return false;
  if (!a || !b) return true;
  const left = identities.get(a);
  const right = identities.get(b);
  return !left || !right || sameIdentity(left, right);
}

export function matchesStoredStop(db: Store, id: string, info: StopInfo | null): boolean {
  const row = db.readStopRow(id);
  if (info === null) return !row;
  if (!row || !isDeepStrictEqual(row.data, info)) return false;
  const identity = identities.get(info);
  return !identity || sameIdentity(identity, row.identity);
}

/** 每个本机库构造一次。直接读库，避免 remove 或回滚后另有一份失效缓存。 */
export class StopStore {
  private readonly now: () => number;
  private readonly pinned = new Map<string, { readers: number }>();
  private readonly listeners = new Map<string | undefined, Set<StopChangeListener>>();

  constructor(private readonly store: Store, options: StopStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    if (options.onChange) this.onChange(options.onChange);
    this.recoverRetrying();
  }

  private recoverRetrying() {
    const now = this.now();
    const changes = this.list().filter(({ info }) => info.state === 'retrying' && !info.quotaCompact);
    if (!changes.length) return;
    this.store.transaction(() => {
      for (const { sessionId, info } of changes) {
        const identity = identities.get(info);
        if (!identity) continue;
        const reset = info.resetsAt ? info.resetsAt * 1000 + RATE_LIMIT_BUFFER_MS : undefined;
        const retryAt = reset === undefined ? info.retryAt ?? now + RECOVER_RETRY_DELAY_MS
          : Math.max(info.retryAt ?? reset, reset);
        this.store.writeStop(sessionId, { ...info, state: 'waiting', retryAt }, now, identity);
      }
    });
  }

  get(id: string) {
    const row = this.store.readStopRow(id);
    return row ? storedStop(row.data, row.identity) : null;
  }

  list(): StopEntry[] {
    const entries: StopEntry[] = [];
    for (const { sessionId, data, identity } of this.store.stopRows()) {
      const info = storedStop(data, identity);
      if (info) entries.push({ sessionId, info });
    }
    return entries;
  }

  listDue(now: number): StopEntry[] {
    const { entries, byId } = this.store.readDueStops(now, dueStop);
    for (const { sessionId, info } of entries) {
      identities.set(info, byId.get(sessionId) ?? { kind: 'stop', sessionId, token: null });
    }
    return entries;
  }

  /** 只在有读者期间保留。成功写入先摘掉旧凭证，同值重写和删后重建都不能复用。 */
  pin(id: string) {
    const row = this.pinned.get(id) ?? { readers: 0 };
    this.pinned.set(id, row);
    row.readers++;
    let released = false;
    const current = () => !released && this.pinned.get(id) === row;
    return {
      current,
      release: () => {
        if (current() && --row.readers === 0) this.pinned.delete(id);
        released = true;
      },
    };
  }

  set(id: string, info: StopInfo, interruptedTurnId?: string) {
    this.setIfCurrent(id, info, undefined, interruptedTurnId);
  }

  setIfCurrent(id: string, info: StopInfo, current?: () => boolean, interruptedTurnId?: string,
    expected?: StopInfo | null): boolean {
    return this.writeIfCurrent(id, info, current, interruptedTurnId, expected) !== false;
  }

  /** 时钟由宿主注入，可能重入。最后一次检查放在取时间之后、同步写库之前。 */
  writeIfCurrent(id: string, info: StopInfo, current?: () => boolean, interruptedTurnId?: string,
    expected?: StopInfo | null): StopInfo | false {
    const identity = expected == null ? expected : identities.get(expected);
    if (expected != null && !identity) return false;
    const next = cloneStop(info);
    if (!next) throw new TypeError('停止记录无效');
    const at = this.now();
    if (current?.() === false) return false;
    const write = () => this.store.writeStop(id, next, at, identity);
    const written = interruptedTurnId === undefined ? write() : this.store.transaction(() => {
      const result = write();
      if (result) this.store.finishInflight(id, interruptedTurnId);
      return result;
    });
    if (!written) return false;
    identities.set(next, written);
    this.notify(id, next);
    return next;
  }

  clear(id: string, expected?: StopInfo | null): boolean {
    const identity = expected ? identities.get(expected) : undefined;
    if (expected !== undefined && !identity) return false;
    if (!this.store.deleteStop(id, identity)) return false;
    this.notify(id, null);
    return true;
  }

  onChange(fn: StopChangeListener, sessionId?: string) {
    const group = this.listeners.get(sessionId) ?? new Set<StopChangeListener>();
    this.listeners.set(sessionId, group);
    group.add(fn);
    return () => {
      group.delete(fn);
      if (!group.size && this.listeners.get(sessionId) === group) this.listeners.delete(sessionId);
    };
  }

  private notify(id: string, info: StopInfo | null) {
    this.pinned.delete(id);
    for (const key of [id, undefined]) {
      for (const fn of this.listeners.get(key) ?? []) {
        try { fn(id, info && copyScheduledStop(info)); } catch { /* 回调异常不影响存储 */ }
      }
    }
  }
}
