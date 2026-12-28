// 委派的并发上限：所有会话的 DelegateJobs 共用一份，按并发 key（本地 account:<family>:<accountId> 或远端 remote:<machine>）限制同时在跑的委派数。
// 超出的在这里排队（支持单 key 等待与多 key 任一空位等待）；排队中可以随时取消（从所有等待队列里摘掉，不占名额）。

import { DEFAULT_DELEGATE_MAX_RUNS } from '@cosyee/shared';

/** 单个账号 / 同一远端机器默认最多同时运行的委派数 */
export const MAX_RUNS_PER_WORKSPACE = DEFAULT_DELEGATE_MAX_RUNS;

/** 本地按账号的并发 key（全局按账号计数，不再区分工作区或代理类型） */
export function accountLimiterKey(family: string, accountId: string): string {
  return `account:${family}:${accountId}`;
}

/** 远端机器的并发 key（跨机协同按目标机器隔离并发，不与本地账号混用） */
export function remoteLimiterKey(machine: string): string {
  return `remote:${machine.trim().toLowerCase()}`;
}

/** 归还名额；重复调用只算一次 */
type ReleaseSlot = () => void;

/** 多 key 申请成功时的返回：实际拿到的 key 与归还句柄 */
export interface AcquiredSlot {
  key: string;
  release: ReleaseSlot;
}

interface QueueStatus {
  running: number;
  retiring: number;
  waiting: number;
  position: number;
}

interface Waiter {
  owner: string;
  keys: readonly string[];
  settled: boolean;
  changed?: (status: QueueStatus) => void;
  positions?: Map<string, QueueStatus>;
  grant: (key: string, s: Slot) => void;
}

interface Slot {
  active: Map<string | ReleaseSlot, { release: ReleaseSlot; retiring: boolean }>;
  limit: number;
  waiting: Waiter[];
}

export class WorkspaceLimiter {
  private readonly slots = new Map<string, Slot>();

  constructor(readonly limit: number = MAX_RUNS_PER_WORKSPACE) {}

  private resolveLimit(limit?: number): number {
    if (typeof limit === 'number' && Number.isFinite(limit) && limit >= 1) return Math.floor(limit);
    return this.limit;
  }

  private dirty = new Set<string>();

  // 只合并显示刷新，不推迟名额交接。
  private refresh(key: string, s: Slot): void {
    if (!s.waiting.length) return;
    if (!this.dirty.size) queueMicrotask(this.flush);
    this.dirty.add(key);
  }

  private readonly flush = () => {
    let failures = 0;
    let firstError: unknown;
    const notify = (w: Waiter, status: QueueStatus) => {
      try { w.changed!(status); }
      catch (e) { if (++failures === 1) firstError = e; }
    };
    // 回调里发生的队列变动另排一批，不能被本批清掉。
    const batch = this.dirty;
    this.dirty = new Set();
    let multiple: Set<Waiter> | undefined;
    for (const key of batch) {
      const s = this.slots.get(key);
      if (!s?.waiting.length) continue;
      const running = this.runningCount(key), retiring = s.active.size - running, waiting = s.waiting.length;
      // 回调可能同步移除自己或前位，本批沿用原位次，下一批再校正。
      const queue = waiting > 1 ? s.waiting.slice() : s.waiting;
      for (let i = 0; i < waiting; i++) {
        const w = queue[i]!;
        if (!w.changed || w.settled) continue;
        const status = { running, retiring, waiting, position: i + 1 };
        if (w.keys.length === 1) notify(w, status);
        else {
          (w.positions ??= new Map()).set(key, status);
          (multiple ??= new Set()).add(w);
        }
      }
    }
    // 未变动的候选保留上批位次；全部更新后再计算最快位次。
    if (multiple) for (const w of multiple) {
      if (w.settled) continue;
      let running = 0, retiring = 0, position = Infinity;
      for (const current of w.positions!.values()) {
        running += current.running;
        retiring += current.retiring;
        position = Math.min(position, current.position);
      }
      notify(w, { running, retiring, position, waiting: 0 });
    }
    if (failures) console.warn(`[delegate] 刷新排队提示失败 ${failures} 个:`, firstError instanceof Error ? firstError.message : firstError);
  };

  private removeWaiterFromOthers(w: Waiter, skipKey?: string): void {
    for (const k of w.keys) {
      if (k === skipKey) continue;
      const os = this.slots.get(k);
      if (!os) continue;
      const idx = os.waiting.indexOf(w);
      if (idx >= 0) {
        os.waiting.splice(idx, 1);
        this.refresh(k, os);
      }
      if (os.active.size === 0 && os.waiting.length === 0) this.slots.delete(k);
    }
  }

  private drainWaiting(key: string, s: Slot): void {
    const before = s.waiting.length;
    while (s.active.size < s.limit && s.waiting.length > 0) {
      const w = s.waiting.shift()!;
      if (w.settled) continue;
      w.settled = true;
      this.removeWaiterFromOthers(w, key);
      w.grant(key, s);
    }
    if (before !== s.waiting.length) this.refresh(key, s);
  }

  /** 动态调整某 key 的上限：调大时立即按 FIFO 放行排队中的等待者 */
  updateLimit(key: string, limit?: number): void {
    const s = this.slots.get(key);
    if (!s) return;
    s.limit = this.resolveLimit(limit);
    this.drainWaiting(key, s);
    if (s.active.size === 0 && s.waiting.length === 0) this.slots.delete(key);
  }

  // 只查有活动或排队的账号/机器，不另存任务计数。无编号的独立调用用归还句柄区分。
  private checkOwner(owner: string): void {
    if (!owner) return;
    for (const slot of this.slots.values()) {
      if (slot.active.has(owner)) throw new Error(`委派 ${owner} 已占用并发名额`);
    }
  }

  /** 有空名额就立即占用；没有返回 null。传入 limit 会更新该 key 的上限并按新上限先放行队首等待者 */
  tryAcquire(key: string, limit?: number, owner = ''): ReleaseSlot | null {
    const lim = this.resolveLimit(limit);
    let s = this.slots.get(key);
    if (!s) {
      s = { active: new Map(), limit: lim, waiting: [] };
    } else {
      s.limit = lim;
      this.drainWaiting(key, s);
    }
    if (s.active.size >= s.limit) return null;
    this.checkOwner(owner);
    this.slots.set(key, s);
    return this.releaser(key, s, owner);
  }

  /** 按顺序尝试多个 key，第一个有空名额的立即占用并返回；全部满额返回 null */
  tryAcquireAny(keys: readonly string[], limitOf?: (key: string) => number | undefined, owner = ''): AcquiredSlot | null {
    for (const key of keys) {
      const release = this.tryAcquire(key, limitOf?.(key), owner);
      if (release) return { key, release };
    }
    return null;
  }

  /** 宽限期仍占容量，不能提前放行，但不再是运行中的委派。 */
  retire(key: string, release: ReleaseSlot): void {
    const s = this.slots.get(key);
    if (!s) return;
    for (const entry of s.active.values()) {
      if (entry.release === release && !entry.retiring) {
        entry.retiring = true;
        this.refresh(key, s);
        return;
      }
    }
  }

  details(key: string) {
    const s = this.slots.get(key);
    const running: string[] = [], retiring: string[] = [];
    for (const [owner, entry] of s?.active ?? []) {
      (entry.retiring ? retiring : running).push(typeof owner === 'string' ? owner : '');
    }
    return { running, retiring, waiting: s?.waiting.map(w => w.owner) ?? [] };
  }

  runningCount(key: string): number {
    let count = 0;
    for (const entry of this.slots.get(key)?.active.values() ?? []) if (!entry.retiring) count++;
    return count;
  }

  /** 排队等单 key 名额（先到先得）；signal 中止时退出队列并返回 null */
  acquire(key: string, signal: AbortSignal, limit?: number): Promise<ReleaseSlot | null> {
    return this.acquireAny([key], signal, limit !== undefined ? () => limit : undefined).then((r) => r?.release ?? null);
  }

  /** 排队等一组 key 中任一空出名额（按各 key 队列 FIFO 公平）；signal 中止时从全部队列摘除并返回 null */
  acquireAny(
    keys: readonly string[],
    signal: AbortSignal,
    limitOf?: (key: string) => number | undefined,
    owner = '',
    changed?: Waiter['changed'],
  ): Promise<AcquiredSlot | null> {
    if (signal.aborted) return Promise.resolve(null);
    const uniq = keys.length === 1 ? [keys[0]!] : [...new Set(keys)];
    if (uniq.length === 0) return Promise.resolve(null);
    const now = this.tryAcquireAny(uniq, limitOf, owner);
    if (now) return Promise.resolve(now);
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        this.removeWaiterFromOthers(waiter);
        resolve(null);
      };
      const waiter: Waiter = {
        owner, keys: uniq, changed,
        settled: false,
        grant: (key, s) => {
          signal.removeEventListener('abort', onAbort);
          try {
            this.checkOwner(owner);
            resolve({ key, release: this.releaser(key, s, owner) });
          } catch (e) {
            reject(e);
          }
        },
      };
      for (const key of uniq) {
        this.slots.get(key)!.waiting.push(waiter);
      }
      signal.addEventListener('abort', onAbort, { once: true });
      for (const key of uniq) this.refresh(key, this.slots.get(key)!);
    });
  }

  activeCount(key: string): number {
    return this.slots.get(key)?.active.size ?? 0;
  }

  waitingCount(key: string): number {
    return this.slots.get(key)?.waiting.length ?? 0;
  }

  private releaser(key: string, s: Slot, owner: string): ReleaseSlot {
    const release: ReleaseSlot = () => {
      const id = owner || release;
      if (s.active.get(id)?.release !== release) return;
      s.active.delete(id);
      if (s.active.size >= s.limit) this.refresh(key, s);
      else this.drainWaiting(key, s);
      if (s.active.size === 0 && s.waiting.length === 0) this.slots.delete(key);
    };
    s.active.set(owner || release, { release, retiring: false });
    return release;
  }
}

/** 进程内共用的一份 */
export const delegateLimiter = new WorkspaceLimiter();
