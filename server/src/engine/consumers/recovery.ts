import { isDeepStrictEqual } from 'node:util';
import type { StopInfo } from '@cosyee/shared';
import type { Session } from '../runtime/session.js';
import type { RecordData, Store } from '../runtime/store.js';
import { sameScheduledStop, type StopStore } from './stops.js';

export const RESUME_STAGGER_MS = 1_000;

export interface RecoveryOptions {
  store: Store;
  stops: StopStore;
  isLocal?(record: RecordData): boolean;
  /** 宿主检查工作目录和外部配置。 */
  canResume(record: RecordData): boolean | Promise<boolean>;
  /** 先接上 MainSession 观察者，再返回同一个本机 runtime 句柄。关停取消挂接时返回 undefined。 */
  resume(id: string): Promise<Pick<Session, 'resumeInterrupted'> | undefined>;
  markUnread(id: string): void;
  /** 只交给宿主，不把错误、记录或消息正文拼入日志和停止原因。 */
  onError?(id: string, error: unknown): void | Promise<void>;
  /** 仅关停时，限制只读准备和上报的等待。 */
  shutdownGraceMs?: number;
  /** 登记一次性任务，返回注销函数。调度器负责报告任务异常。 */
  schedule(id: string, delay: number, run: () => Promise<void>): () => void;
  staggerMs?: number;
  now?: () => number;
}

// 上游可能永久保留 Promise。超期后断开对宿主的引用，仍消费迟到的拒绝。
function listen<T>(work: T | Promise<T>, target: { pass(value: T): void; fail(error: unknown): void } | undefined) {
  void Promise.resolve(work).then(value => target?.pass(value), error => target?.fail(error));
  return () => { target = undefined; };
}

/** 只包住可放弃的读操作。Session 串行命令和已交付的动作始终等所属方结算。 */
export class RecoveryChecks {
  private readonly waiting = new Set<() => void>();
  expired = false;

  after<T>(work: T | Promise<T>) {
    return new Promise<T | undefined>((resolve, reject) => {
      const detach = listen(work, {
        pass: value => { this.waiting.delete(cancel); resolve(value); },
        fail: error => { this.waiting.delete(cancel); reject(error); },
      });
      const cancel = () => { detach(); this.waiting.delete(cancel); resolve(undefined); };
      if (this.expired) cancel();
      else this.waiting.add(cancel);
    });
  }

  async drain(running: ReadonlySet<Promise<unknown>>, ms = 1_000) {
    // 宿主可在同步回调里关停，先让本次调用完成在途登记。
    await Promise.resolve();
    if (!running.size) return;
    const timer = setTimeout(() => {
      this.expired = true;
      for (const cancel of this.waiting) cancel();
    }, ms);
    try { await Promise.allSettled(running); }
    finally { clearTimeout(timer); }
  }
}

function resumePromptText(tool: boolean) {
  const lead = '服务已重启，从中断处继续。';
  return tool ? lead + '上次的工具调用在执行中被中断，结果可能不完整，先核实再继续。' : lead;
}

export class Recovery {
  private started = false;
  private disposed?: Promise<void>;
  // 触发后不再注销定时器，但保留本次任务的身份，直到回退或串行投递结算。
  private readonly jobs = new Map<string, { cancel?: () => void }>();
  private readonly running = new Set<Promise<void>>();
  private readonly checks = new RecoveryChecks();

  constructor(private readonly options: RecoveryOptions) {}

  private reserved(stop: StopInfo) {
    return stop.state === 'waiting' || stop.state === 'retrying' || stop.state === 'compacting' || !!stop.quotaCompact;
  }

  private finishReserved(id: string, turnId: string, expected: StopInfo) {
    const { store, stops } = this.options;
    let finished = false;
    store.transaction(() => {
      if (store.receipts?.hasPending(id) || !sameScheduledStop(stops.get(id), expected) || !store.hasInflight(id, turnId)) return;
      store.finishInflight(id, turnId);
      finished = true;
    });
    return finished;
  }

  start() {
    if (this.started || this.disposed) return;
    this.started = true;
    const { store, stops, isLocal, schedule, staggerMs = RESUME_STAGGER_MS } = this.options;
    // 直发可能尚无回合。只认启动时取到的预留，同一会话的多条插话只提示一次。
    const pending = new Map<string, { record: RecordData; attempts: string[]; turnId?: string }>();
    for (const { sessionId: id, attempt } of store.receipts?.pendingSessions() ?? []) {
      const entry = pending.get(id);
      if (entry) { entry.attempts.push(attempt); continue; }
      const record = store.get(id);
      if (record?.kind !== 'chat' || record.ephemeral || isLocal?.(record) === false) continue;
      pending.set(id, { record, attempts: [attempt] });
      this.jobs.set(id, {}); // removed 也能撤销尚未通知的诊断。
    }
    const deferred: (() => void)[] = [];
    const reserved: [string, string, StopInfo][] = [];
    let index = 0;
    for (const { sessionId: id, turnId, tool } of store.inflight()) {
      const entry = pending.get(id);
      if (entry) { entry.turnId = turnId; continue; }
      const record = store.get(id);
      if (!record || record.kind !== 'chat' || record.requests?.length || isLocal?.(record) === false) continue;
      const previous = stops.get(id);
      if (previous && this.reserved(previous)) {
        reserved.push([id, turnId, previous]);
        continue;
      }
      const job: { cancel?: () => void } = {};
      this.jobs.set(id, job);
      const register = () => {
        if (this.jobs.get(id) !== job) return;
        if (store.receipts?.hasPending(id)) { this.jobs.delete(id); return; }
        job.cancel = schedule(id, index++ * staggerMs, async () => {
          if (this.jobs.get(id) !== job) return;
          job.cancel = undefined;
          const work = this.recover(id, turnId, tool, previous);
          this.running.add(work);
          try { await work; } finally { this.running.delete(work); this.jobs.delete(id); }
        });
      };
      if (pending.size) deferred.push(register);
      else register();
    }
    // 关闭游标后先诊断，再交给外部调度器。通知可同步删会话、换绑或处置预留。
    for (const [id, { record, attempts, turnId }] of pending) {
      const current = () => {
        if (this.disposed || !this.jobs.has(id)) return false;
        const live = store.get(id);
        return live?.kind === 'chat' && !live.ephemeral && isLocal?.(live) !== false
          && live.createdAt === record.createdAt && live.cwd === record.cwd && live.model === record.model
          && isDeepStrictEqual(live.account, record.account) && isDeepStrictEqual(live.requests, record.requests);
      };
      try {
        if (!current()) continue;
        const attempt = attempts.find(key => store.receipts.hasPending(id, key));
        if (!attempt) continue;
        // 待答和无关回合只做提示，不凭会话号结束回合。
        const interrupted = turnId !== undefined && !record.requests?.length
          && store.hasInflight(id, turnId) && store.receipts.hasPending(id, attempt, turnId) ? turnId : undefined;
        if (stops.markUnconfirmed(id, attempt, interrupted) && current() && store.receipts.hasPending(id, attempt)) {
          this.options.markUnread(id);
        }
      } finally { this.jobs.delete(id); }
    }
    for (const register of deferred) register();
    // 等 SQLite 游标关闭再消费已交给轮询/压缩的旧标记，取消重试后不能在下次启动误续跑。
    for (const [id, turnId, previous] of reserved) {
      if (this.finishReserved(id, turnId, previous)) this.options.markUnread(id);
    }
    for (const id of store.orphanStops()) {
      const previous = stops.get(id);
      if (previous && !store.get(id)) stops.clear(id, previous);
    }
  }

  /** 同 id 重建甚至可能复用原回合标识。已开始的投递仍由 running 等待。 */
  removed(id: string) {
    const job = this.jobs.get(id);
    this.jobs.delete(id);
    job?.cancel?.();
  }

  private async recover(id: string, turnId: string, tool: boolean, previous: StopInfo | null) {
    const { store, stops, canResume, resume, onError, now = Date.now } = this.options;
    if (this.disposed) return;
    let changes = 0;
    const active = () => !this.disposed && this.jobs.has(id);
    const allowed = () => {
      if (!active() || store.receipts?.hasPending(id)) return false;
      const stop = stops.get(id);
      if (!stop || !this.reserved(stop)) return !changes && sameScheduledStop(stop, previous);
      this.finishReserved(id, turnId, stop);
      return false;
    };
    const current = () => {
      if (!store.hasInflight(id, turnId)) return;
      const record = store.get(id);
      if (record?.kind === 'chat' && !record.requests?.length && this.options.isLocal?.(record) !== false) return record;
    };
    if (!allowed()) return;
    const record = current();
    if (!record) return;
    const sameRecord = () => {
      const live = current();
      return live && live.createdAt === record.createdAt && live.cwd === record.cwd
        && isDeepStrictEqual(live.account, record.account);
    };
    const same = () => allowed() && sameRecord();
    const off = stops.onChange(() => { changes++; }, id);
    try {
      try {
        if (record.cwd?.trim() && record.model?.trim() && record.account?.accountId
          && await this.checks.after(canResume(record))) {
          if (!same()) return;
          const session = await this.checks.after(resume(id));
          if (session && same()) await session.resumeInterrupted(turnId, resumePromptText(tool), allowed);
          return;
        }
      } catch (error) {
        try {
          if (onError && !this.checks.expired) await this.checks.after(onError(id, error));
        } catch { /* 上报失败不影响原有中断回退。 */ }
      }
      // 上报可重入。新回合、待答、接管的排期和同值重写都不能被旧失败覆盖。
      if (!allowed()) return;
      // 时钟也可重入。只在旧停止记录的条件写成功时，同事务消费这一轮的中断标记。
      const written = stops.writeIfCurrent(id, { kind: 'interrupted', state: 'stopped', reason: '服务重启，这一轮没有执行完',
        attempts: 0, at: now() }, () => active() && !changes && !store.receipts?.hasPending(id) && !!sameRecord(), turnId, previous);
      if (written && changes === 1 && active() && !store.receipts?.hasPending(id)
        && sameScheduledStop(stops.get(id), written)) this.options.markUnread(id);
    } finally { off(); }
  }

  dispose() {
    if (this.disposed) return this.disposed;
    this.disposed = this.checks.drain(this.running, this.options.shutdownGraceMs);
    for (const id of this.jobs.keys()) this.removed(id);
    return this.disposed;
  }
}
