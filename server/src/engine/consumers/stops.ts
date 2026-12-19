import type { StopInfo, StopKind, StopState } from '@cosyee/shared';
import { isSafeId } from '../../paths.js';
import {
  cloneStop as copyFields, RATE_LIMIT_BUFFER_MS, RECOVER_RETRY_DELAY_MS,
  type StopChangeListener, type StopEntry, type StopStoreOptions,
} from '../../stops.js';
import type { Store } from '../runtime/store.js';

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
        const reset = info.resetsAt ? info.resetsAt * 1000 + RATE_LIMIT_BUFFER_MS : undefined;
        info.state = 'waiting';
        info.retryAt = reset === undefined ? info.retryAt ?? now + RECOVER_RETRY_DELAY_MS
          : Math.max(info.retryAt ?? reset, reset);
        this.store.writeStop(sessionId, info, now);
      }
    });
  }

  get(id: string) { return cloneStop(this.store.readStop(id)); }

  list(): StopEntry[] {
    const entries: StopEntry[] = [];
    for (const { sessionId, data } of this.store.stops()) {
      const info = cloneStop(data);
      if (info) entries.push({ sessionId, info });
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

  /** 时钟由宿主注入，可能重入。最后一次检查放在取时间之后、同步写库之前。 */
  setIfCurrent(id: string, info: StopInfo, current?: () => boolean, interruptedTurnId?: string) {
    const next = cloneStop(info);
    if (!next) throw new TypeError('停止记录无效');
    const at = this.now();
    if (current?.() === false) return false;
    if (interruptedTurnId === undefined) this.store.writeStop(id, next, at);
    else this.store.transaction(() => {
      this.store.writeStop(id, next, at);
      this.store.finishInflight(id, interruptedTurnId);
    });
    this.notify(id, next);
    return true;
  }

  clear(id: string) {
    if (!this.store.deleteStop(id)) return false;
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
        try { fn(id, info && copyFields(info)); } catch { /* 回调异常不影响存储 */ }
      }
    }
  }
}
