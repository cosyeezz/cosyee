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
export type ReleaseSlot = () => void;

/** 多 key 申请成功时的返回：实际拿到的 key 与归还句柄 */
export interface AcquiredSlot {
  key: string;
  release: ReleaseSlot;
}

interface Waiter {
  keys: readonly string[];
  settled: boolean;
  grant: (key: string, s: Slot) => void;
}

interface Slot {
  active: number;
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

  private removeWaiterFromOthers(w: Waiter, skipKey?: string): void {
    for (const k of w.keys) {
      if (k === skipKey) continue;
      const os = this.slots.get(k);
      if (!os) continue;
      const idx = os.waiting.indexOf(w);
      if (idx >= 0) os.waiting.splice(idx, 1);
      if (os.active === 0 && os.waiting.length === 0) this.slots.delete(k);
    }
  }

  private drainWaiting(key: string, s: Slot): void {
    while (s.active < s.limit && s.waiting.length > 0) {
      const w = s.waiting.shift()!;
      if (w.settled) continue;
      w.settled = true;
      this.removeWaiterFromOthers(w, key);
      s.active++;
      w.grant(key, s);
    }
  }

  /** 动态调整某 key 的上限：调大时立即按 FIFO 放行排队中的等待者 */
  updateLimit(key: string, limit?: number): void {
    const s = this.slots.get(key);
    if (!s) return;
    s.limit = this.resolveLimit(limit);
    this.drainWaiting(key, s);
    if (s.active === 0 && s.waiting.length === 0) this.slots.delete(key);
  }

  /** 有空名额就立即占用；没有返回 null。传入 limit 会更新该 key 的上限并按新上限先放行队首等待者 */
  tryAcquire(key: string, limit?: number): ReleaseSlot | null {
    const lim = this.resolveLimit(limit);
    let s = this.slots.get(key);
    if (!s) {
      s = { active: 0, limit: lim, waiting: [] };
      this.slots.set(key, s);
    } else {
      s.limit = lim;
      this.drainWaiting(key, s);
    }
    if (s.active >= s.limit) return null;
    s.active++;
    return this.releaser(key, s);
  }

  /** 按顺序尝试多个 key，第一个有空名额的立即占用并返回；全部满额返回 null */
  tryAcquireAny(keys: readonly string[], limitOf?: (key: string) => number | undefined): AcquiredSlot | null {
    for (const key of keys) {
      const release = this.tryAcquire(key, limitOf?.(key));
      if (release) return { key, release };
    }
    return null;
  }

  /** 强制占用一个名额（即使已达上限也允许超额计数），用于运行中换号转移名额避免死锁 */
  forceAcquire(key: string, limit?: number): ReleaseSlot {
    const lim = this.resolveLimit(limit);
    let s = this.slots.get(key);
    if (!s) {
      s = { active: 0, limit: lim, waiting: [] };
      this.slots.set(key, s);
    } else {
      s.limit = lim;
    }
    s.active++;
    return this.releaser(key, s);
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
  ): Promise<AcquiredSlot | null> {
    if (signal.aborted) return Promise.resolve(null);
    const uniq = [...new Set(keys)];
    if (uniq.length === 0) return Promise.resolve(null);
    const now = this.tryAcquireAny(uniq, limitOf);
    if (now) return Promise.resolve(now);
    return new Promise((resolve) => {
      const onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        this.removeWaiterFromOthers(waiter);
        resolve(null);
      };
      const waiter: Waiter = {
        keys: uniq,
        settled: false,
        grant: (key, s) => {
          signal.removeEventListener('abort', onAbort);
          resolve({ key, release: this.releaser(key, s) });
        },
      };
      for (const key of uniq) {
        this.slots.get(key)!.waiting.push(waiter);
      }
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  activeCount(key: string): number {
    return this.slots.get(key)?.active ?? 0;
  }

  waitingCount(key: string): number {
    return this.slots.get(key)?.waiting.length ?? 0;
  }

  private releaser(key: string, s: Slot): ReleaseSlot {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      s.active--;
      this.drainWaiting(key, s);
      if (s.active === 0 && s.waiting.length === 0) this.slots.delete(key);
    };
  }
}

/** 进程内共用的一份 */
export const delegateLimiter = new WorkspaceLimiter();
