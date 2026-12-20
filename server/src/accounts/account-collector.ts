import { createHash } from 'node:crypto';
import type { Scheduler } from '../scheduler/engine.ts';
import type { AccountKey, AccountRecord } from './database.ts';

const OWNER = 'account-collector';
const INTERVAL = 5 * 60_000;
const MAX_DELAY = 60 * 60_000;

export interface AccountCollectorDeps {
  scheduler: Pick<Scheduler, 'upsertKeyed' | 'unregister' | 'wake' | 'disposeOwner'>;
  get(key: AccountKey): Pick<AccountRecord, 'generation' | 'disabled' | 'removedAt'> | null | undefined;
  supportsRefresh(key: AccountKey): boolean;
  /** 只调用单账号入口。投影前由调用方检查 signal、代次与观测时间。 */
  refresh(key: AccountKey, generation: number, signal: AbortSignal, manual: boolean): Promise<boolean>;
  onFailure?(key: AccountKey, generation: number, startedAt: number): void | Promise<void>;
  now?: () => number;
  concurrency?: number;
}

interface Work {
  controller: AbortController;
  scheduled: boolean;
  manual: boolean;
  result: Promise<boolean>;
  resolve: (ok: boolean) => void;
}

interface Entry {
  key: AccountKey;
  generation: number;
  jobId: string;
  paused?: boolean;
  offset: number;
  nextAt?: number;
  delay: number;
  work?: Work;
}

/** 每个 Scheduler 使用一个实例。外部在账号提交后仅 reconcile 受影响的键。 */
export class AccountCollector {
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Set<Entry>();
  private readonly now: () => number;
  private readonly limit: number;
  private active = 0;
  private sequence = 0;
  private started = false;
  private stopped = false;

  constructor(private readonly deps: AccountCollectorDeps) {
    this.now = deps.now ?? Date.now;
    this.limit = deps.concurrency ?? 2;
    if (!Number.isSafeInteger(this.limit) || this.limit < 1) throw new RangeError('无效的采集并发数');
  }

  /** 可先于 Scheduler.start 注册，首次触发以调度器就绪时间为基准。 */
  start(keys: Iterable<AccountKey>): void {
    if (this.started || this.stopped) return;
    this.started = true;
    for (const key of keys) this.reconcile(key);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const entry of this.entries.values()) this.cancel(entry);
    this.entries.clear();
    this.deps.scheduler.disposeOwner(OWNER);
  }

  reconcile(key: AccountKey): void {
    this.sync(key);
  }

  refresh(key: AccountKey): Promise<boolean> {
    const entry = this.sync(key);
    return (entry && this.request(entry, true)?.result) ?? Promise.resolve(false);
  }

  private sync({ family, id }: AccountKey): Entry | undefined {
    if (!this.started || this.stopped) return;
    const token = `${family}:${id}`;
    const existing = this.entries.get(token);
    const key = existing?.key ?? { family, id };
    const generation = this.eligibleGeneration(key);
    if (generation === undefined) {
      if (existing) {
        this.entries.delete(token);
        this.cancel(existing);
        this.deps.scheduler.unregister(existing.jobId);
      }
      return;
    }
    if (existing) {
      if (existing.generation !== generation) {
        existing.generation = generation;
        existing.delay = INTERVAL;
        existing.nextAt = undefined;
        this.cancel(existing);
        if (existing.paused === false) this.deps.scheduler.wake(existing.jobId);
      }
      return existing;
    }

    // 调度面板、历史与持久化暂停状态都只使用稳定摘要。
    const digest = createHash('sha256').update(token).digest('hex');
    const entry: Entry = {
      key, generation, jobId: '',
      offset: (1 + this.sequence++ % 60) * 1000, delay: INTERVAL,
    };
    this.entries.set(token, entry);
    entry.jobId = this.deps.scheduler.upsertKeyed({
      id: 'account.collector',
      owner: OWNER,
      title: '账号额度采集',
      group: 'account',
      lane: 'network',
      schedule: {
        kind: 'nextAt',
        nextAt: ({ now }) => {
          // Scheduler 先恢复暂停状态，再计算首轮时间。在此之前手动入口也不放行。
          entry.paused ??= false;
          return entry.nextAt ?? now + entry.offset;
        },
      },
      onPauseChange: paused => {
        entry.paused = paused;
        if (paused) this.cancel(entry);
      },
      run: async ({ signal, skip }) => {
        if (signal.aborted || this.entries.get(token) !== entry || this.sync(key) !== entry) {
          skip('采集已取消');
          return;
        }
        const work = this.request(entry);
        if (!work) {
          skip('采集已暂停或退避中');
          return;
        }
        work.scheduled = true;
        const abort = () => {
          if (entry.work === work) this.cancel(entry);
        };
        signal.addEventListener('abort', abort, { once: true });
        try {
          if (!await work.result) {
            if (work.controller.signal.aborted) skip('采集已取消');
            else throw new Error('额度采集失败');
          }
        } finally {
          signal.removeEventListener('abort', abort);
        }
      },
    }, digest);
    return entry;
  }

  private eligibleGeneration(key: AccountKey): number | undefined {
    try {
      const row = this.deps.get(key);
      if (row && !row.disabled && row.removedAt === null && this.deps.supportsRefresh(key)) {
        return row.generation;
      }
    } catch { /* 资格未知时不发请求，也不把底层异常传给调度面板。 */ }
  }

  private request(entry: Entry, manual = false): Work | undefined {
    if (entry.work) {
      // 只升级尚未出队的任务。已发出的请求沿用原参数，共享同一结果。
      if (manual && this.pending.has(entry)) entry.work.manual = true;
      return entry.work;
    }
    if (entry.paused !== false || (entry.delay > INTERVAL && this.now() < (entry.nextAt ?? 0))) return;
    let resolve!: Work['resolve'];
    const result = new Promise<boolean>(done => { resolve = done; });
    const work = { controller: new AbortController(), scheduled: false, manual, result, resolve };
    entry.work = work;
    this.pending.add(entry);
    this.drain();
    return work;
  }

  private cancel(entry: Entry): void {
    const work = entry.work;
    if (!work) return;
    this.pending.delete(entry);
    entry.work = undefined;
    work.controller.abort();
    work.resolve(false);
  }

  private drain(): void {
    while (this.active < this.limit && this.pending.size) {
      const entry = this.pending.values().next().value!;
      this.pending.delete(entry);
      this.active++;
      // 即使调用方忽略 abort，也要等真实请求退出后才释放名额。
      void this.collect(entry, entry.work!).finally(() => {
        this.active--;
        this.drain();
      });
    }
  }

  private async collect(entry: Entry, work: Work): Promise<void> {
    const { key, generation } = entry;
    const current = () => entry.work === work && this.sync(key) === entry && entry.generation === generation;
    if (!current()) return;
    const startedAt = this.now();
    let ok = false;
    try {
      ok = await this.deps.refresh(key, generation, work.controller.signal, work.manual);
    } catch { /* 原始异常可能含有身份信息。 */ }
    if (!current()) return;
    if (!ok) {
      try {
        await this.deps.onFailure?.(key, generation, startedAt);
      } catch { /* 标记失败也保留退避。 */ }
      if (!current()) return;
    }
    entry.delay = ok ? INTERVAL : Math.min(MAX_DELAY, entry.delay * 2);
    entry.nextAt = this.now() + entry.delay;
    entry.work = undefined;
    work.resolve(ok);
    // 定时执行返回后 Scheduler 自行读取 nextAt，只有独立手动请求需重排。
    if (!work.scheduled) this.deps.scheduler.wake(entry.jobId);
  }
}
