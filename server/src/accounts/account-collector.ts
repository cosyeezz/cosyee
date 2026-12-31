import { createHash } from 'node:crypto';
import { EngineFault } from '../engine/contract.js';
import { SharedProbe } from './shared-probe.js';
import type { Scheduler } from '../scheduler/engine.ts';
import type { AccountKey, AccountRecord } from './database.ts';

const OWNER = 'account-collector';
const INTERVAL = 5 * 60_000;
const MAX_DELAY = 60 * 60_000;
/** 单次采集最长时间，到点先按失败应答。 */
const TIMEOUT = 30_000;

export interface AccountCollectorDeps {
  scheduler: Pick<Scheduler, 'upsertKeyed' | 'unregister' | 'wake' | 'disposeOwner'> & Partial<Pick<Scheduler, 'isShuttingDown'>>;
  get(key: AccountKey): Pick<AccountRecord, 'generation' | 'disabled' | 'removedAt'> | null | undefined;
  supportsRefresh(key: AccountKey): boolean;
  /** 只调用单账号入口。投影前由调用方检查 signal、代次与观测时间。 */
  refresh(key: AccountKey, generation: number, signal: AbortSignal, manual: boolean): Promise<boolean>;
  onFailure?(key: AccountKey, generation: number, startedAt: number): void | Promise<void>;
  now?: () => number;
  concurrency?: number;
}

/** 账号管理器发起的后台探测和轮末补采也排入同一账号队列。 */
export type QuotaRunner = (id: string, generation: number, manual: boolean,
  run: (signal: AbortSignal) => Promise<boolean>, caller?: AbortSignal) => Promise<boolean>;

export type ClaudeQuotaRunner = (id: string, generation: number, signal?: AbortSignal, started?: () => void) => Promise<boolean>;

interface Work {
  stopped?: boolean;
  controller: AbortController;
  periodic?: AbortController;
  immediate?: (signal: AbortSignal) => Promise<boolean>;
  followup?: Work;
  manual: boolean;
  /** 本机订阅探测已经发起完整查询，列表手动刷新可以直接加入。 */
  fullProbe?: boolean;
  probe: SharedProbe<boolean>;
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

  refresh(key: AccountKey, onStopped?: () => void): Promise<boolean> {
    const entry = this.sync(key);
    const work = entry && this.request(entry, true);
    if (!work) return Promise.resolve(false);
    const answer = work.probe.wait();
    if (onStopped) void answer.then(ok => {
      if (!ok && work.stopped && !work.controller.signal.aborted) onStopped();
    });
    return answer;
  }

  /** 即时查询与调度使用同一代次、队列和在途工作，另有自己的时效策略。 */
  immediate(key: AccountKey, generation: number, manual: boolean, run: NonNullable<Work['immediate']>, caller?: AbortSignal): Promise<boolean> {
    const entry = this.sync(key, true);
    if (entry?.generation !== generation) return Promise.resolve(false);
    if (caller?.aborted) return Promise.resolve(false);
    return this.request(entry, manual, run)?.probe.wait(caller) ?? Promise.resolve(false);
  }

  subscriptionProbe(id: string, generation: number, run: NonNullable<Work['immediate']>, caller?: AbortSignal): Promise<boolean> {
    const entry = this.sync({ family: 'claude', id }, true);
    if (entry?.generation !== generation) return Promise.resolve(false);
    if (caller?.aborted) return Promise.resolve(false);
    return this.request(entry, false, run, true)?.probe.wait(caller) ?? Promise.resolve(false);
  }

  invalidate(key: AccountKey): void {
    const entry = this.entries.get(`${key.family}:${key.id}`);
    if (entry) this.cancel(entry);
  }

  private sync({ family, id }: AccountKey, immediate = false): Entry | undefined {
    if (this.stopped || (!this.started && !immediate)) return;
    const token = `${family}:${id}`;
    const existing = this.entries.get(token);
    const key = existing?.key ?? { family, id };
    const generation = this.eligibleGeneration(key);
    if (generation === undefined) {
      if (existing) {
        this.entries.delete(token);
        this.cancel(existing);
        if (existing.jobId) this.deps.scheduler.unregister(existing.jobId);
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
      if (existing.jobId || !this.started) return existing;
    }

    // 调度面板、历史与持久化暂停状态都只使用稳定摘要。
    const digest = createHash('sha256').update(token).digest('hex');
    const entry: Entry = existing ?? {
      key, generation, jobId: '',
      offset: (1 + this.sequence++ % 60) * 1000, delay: INTERVAL,
    };
    this.entries.set(token, entry);
    if (!this.started) return entry;
    entry.jobId = this.deps.scheduler.upsertKeyed({
      id: 'account.collector',
      owner: OWNER,
      title: '账号额度采集',
      group: 'account',
      lane: 'network',
      schedule: {
        kind: 'nextAt',
        nextAt: ({ now }) => {
          // Scheduler 先恢复暂停状态，再计算首轮时间。在此之前周期采集不放行。
          entry.paused ??= false;
          // 首次计划也记下来，手动刷新失败才不会把它当成没有计划而推迟。
          return entry.nextAt ??= now + entry.offset;
        },
      },
      onPauseChange: paused => {
        entry.paused = paused;
        if (paused) {
          entry.work?.periodic?.abort();
          entry.work?.followup?.periodic?.abort();
        }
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
        const periodic = work.periodic = new AbortController();
        const cancel = () => {
          if (entry.work === work || entry.work?.followup === work) entry.nextAt = this.now() + entry.delay;
        };
        periodic.signal.addEventListener('abort', cancel, { once: true });
        const abort = () => {
          if (this.deps.scheduler.isShuttingDown && entry.work === work) this.cancel(entry);
          else periodic.abort();
        };
        signal.addEventListener('abort', abort, { once: true });
        try {
          const ok = await work.probe.wait(periodic.signal).catch(() => false);
          if (periodic.signal.aborted || work.controller.signal.aborted) skip('采集已取消');
          else if (!ok) throw new Error('额度采集失败');
        } finally {
          signal.removeEventListener('abort', abort);
          periodic.signal.removeEventListener('abort', cancel);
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

  private request(entry: Entry, manual = false, immediate?: Work['immediate'], fullProbe = false): Work | undefined {
    const active = entry.work;
    if (active && !active.controller.signal.aborted && ((!manual && !fullProbe) || active.manual || active.fullProbe)) return active;
    if (active?.followup?.controller.signal.aborted) {
      active.followup.resolve(false);
      active.followup = undefined;
    }
    if (active?.followup) return active.followup;
    // 暂停和退避只管周期采集，点刷新、轮末补采等即时查询照常执行。
    if (!manual && !immediate && (entry.paused !== false || (entry.delay > INTERVAL && this.now() < (entry.nextAt ?? 0)))) return;
    if (active && !active.controller.signal.aborted && this.pending.has(entry)) {
      active.manual = manual;
      active.fullProbe = fullProbe;
      active.immediate = immediate;
      return active;
    }
    let resolve!: Work['resolve'];
    const result = new Promise<boolean>(done => { resolve = done; });
    const controller = new AbortController();
    const work: Work = { controller, manual, immediate, fullProbe, probe: new SharedProbe(result, controller), resolve };
    if (active) {
      active.followup = work;
      return work;
    }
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
    work.followup?.resolve(false);
  }

  private drain(): void {
    while (this.active < this.limit && this.pending.size) {
      const entry = this.pending.values().next().value!;
      this.pending.delete(entry);
      this.active++;
      // 取消和超时先应答，即使底层忽略 abort，也要等它退出后才释放名额。
      void this.collect(entry, entry.work!).finally(() => {
        this.active--;
        this.drain();
      });
    }
  }

  private async collect(entry: Entry, work: Work): Promise<void> {
    const { key, generation } = entry;
    const current = () => entry.work === work && this.sync(key, true) === entry && entry.generation === generation;
    if (!current()) return;
    if (work.controller.signal.aborted) {
      await this.settle(entry, work, this.now(), Promise.resolve(false), current);
      return;
    }
    const startedAt = this.now();
    const signal = AbortSignal.any([work.controller.signal, AbortSignal.timeout(TIMEOUT)]);
    const request = (async () => work.immediate ? work.immediate(signal) : this.deps.refresh(key, generation, signal, work.manual))()
      .catch(error => {
        // 仅在本轮共享任务中记录明确的停机原因，绝不外传异常文本。
        work.stopped = !signal.aborted && error instanceof EngineFault && error.code === 'vm_not_running';
        return false;
      });
    const aborted = new Promise<false>(done => signal.addEventListener('abort', () => done(false), { once: true }));
    await this.settle(entry, work, startedAt, Promise.race([request, aborted]), current);
    this.drain();
    await request;
  }

  private async settle(entry: Entry, work: Work, startedAt: number, answer: Promise<boolean>, current: () => boolean): Promise<void> {
    const { key, generation } = entry;
    const ok = await answer;
    if (!current()) return;
    if (!ok && !work.controller.signal.aborted) {
      try {
        await this.deps.onFailure?.(key, generation, startedAt);
      } catch { /* 标记失败也保留退避。 */ }
      if (!current()) return;
    }
    if (!work.periodic?.signal.aborted && (!work.immediate || work.periodic)) {
      if (ok) entry.delay = INTERVAL;
      else if (!work.manual) entry.delay = Math.min(MAX_DELAY, entry.delay * 2);
      // 手动失败不加重退避，也不动还没到点的周期计划，反复点刷新不会把它越推越远。
      if (ok || !work.manual || (entry.nextAt ?? 0) <= this.now()) entry.nextAt = this.now() + entry.delay;
    }
    entry.work = work.followup;
    if (entry.work) this.pending.add(entry);
    work.resolve(ok);
    // 定时执行返回后 Scheduler 自行读取 nextAt，只有独立手动请求需重排。
    if (!work.periodic && !work.immediate) this.deps.scheduler.wake(entry.jobId);
  }
}
