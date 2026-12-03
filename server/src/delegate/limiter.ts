// 委派的并发上限：所有会话的 DelegateJobs 共用一份，按并发 key（本地工作目录或 remote:<machine>）限制同时在跑的委派数。
// 超出的在这里排队；排队中可以随时取消（从等待队列里摘掉，不占名额）

/** 同一工作区 / 同一远端机器最多同时运行的委派数 */
export const MAX_RUNS_PER_WORKSPACE = 12;

/** 远端机器的并发 key（跨机协同按目标机器隔离并发，不与本地工作区混用） */
export function remoteLimiterKey(machine: string): string {
  return `remote:${machine.trim().toLowerCase()}`;
}

/** 归还名额；重复调用只算一次 */
export type ReleaseSlot = () => void;

interface Slot {
  active: number;
  waiting: Array<() => void>;
}

export class WorkspaceLimiter {
  private readonly slots = new Map<string, Slot>();

  constructor(readonly limit: number = MAX_RUNS_PER_WORKSPACE) {}

  /** 有空名额就立即占用；没有返回 null */
  tryAcquire(key: string): ReleaseSlot | null {
    let s = this.slots.get(key);
    if (!s) {
      s = { active: 0, waiting: [] };
      this.slots.set(key, s);
    }
    if (s.active >= this.limit) return null;
    s.active++;
    return this.releaser(key, s);
  }

  /** 排队等名额（先到先得）；signal 中止时退出队列并返回 null */
  acquire(key: string, signal: AbortSignal): Promise<ReleaseSlot | null> {
    if (signal.aborted) return Promise.resolve(null);
    const now = this.tryAcquire(key);
    if (now) return Promise.resolve(now);
    const s = this.slots.get(key)!;
    return new Promise((resolve) => {
      const onAbort = () => {
        const i = s.waiting.indexOf(grant);
        if (i >= 0) s.waiting.splice(i, 1);
        resolve(null);
      };
      const grant = () => {
        signal.removeEventListener('abort', onAbort);
        resolve(this.releaser(key, s));
      };
      s.waiting.push(grant);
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
      // 有人在等就把名额直接交过去（active 不变）
      const next = s.waiting.shift();
      if (next) return next();
      s.active--;
      if (s.active === 0) this.slots.delete(key);
    };
  }
}

/** 进程内共用的一份 */
export const delegateLimiter = new WorkspaceLimiter();
