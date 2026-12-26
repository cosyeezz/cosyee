import { isActiveState, type Gen, type Job } from './jobTypes.js';
import type { DrainDelegatesReport } from './jobs.js';

interface DrainHost {
  jobs(): readonly Job[];
  closed(): boolean;
  live(job: Job, gen: Gen): boolean;
  pause(job: Job, gen: Gen, bucket: 'paused' | 'forced'): void;
  resumePaused(): void;
  flushPersist(): Promise<void>;
}

export class DelegateDrain {
  /** 服务即将重启，正在排空委派任务 */
  private draining = false;
  /** 当前进行中的排空状态 */
  private drainState: {
    report: DrainDelegatesReport;
    watched: Set<Job>;
    promise: Promise<DrainDelegatesReport>;
    resolve: (r: DrainDelegatesReport) => void;
    timer: ReturnType<typeof setTimeout> | null;
    settled: boolean;
  } | null = null;
  /** 排空期间挂起等待工作区名额的唤醒回调 */
  private readonly drainHoldWaiters = new Set<() => void>();

  constructor(private readonly h: DrainHost) {}

  get active(): boolean { return this.draining; }

  /**
   * 计划重启前的排空：
   * - 立即进入 draining，新委派一律不启动；已排队未开始的任务保持排队并落盘；
   * - 纯文本回复中的任务等本轮自然返回（自然完成归 finished）；
   * - 工具进行中的任务等所有进行中工具终态到达后随即协议级取消并置 paused（归 paused）；
   * - 超过 timeoutMs 仍未停下的直接走 abort 强制停并置 paused（归 forced）；
   * - 全部任务处于 paused / 终态 / 排队后 resolve。
   */
  begin(opts: { timeoutMs: number }): Promise<DrainDelegatesReport> {
    if (this.drainState) return this.drainState.promise;
    if (this.h.closed()) {
      return Promise.resolve({ paused: [], finished: [], forced: [] });
    }
    this.draining = true;
    const report: DrainDelegatesReport = { paused: [], finished: [], forced: [] };
    const watched = new Set<Job>();
    let resolve!: (r: DrainDelegatesReport) => void;
    const promise = new Promise<DrainDelegatesReport>((r) => {
      resolve = r;
    });
    const state = {
      report,
      watched,
      promise,
      resolve,
      timer: null as ReturnType<typeof setTimeout> | null,
      settled: false,
    };
    this.drainState = state;

    const toPauseImmediately: Job[] = [];
    for (const job of this.h.jobs()) {
      if (!isActiveState(job.state)) continue;
      if (job.queuedForSlot) continue;
      watched.add(job);
      if (job.compactTimer) {
        clearTimeout(job.compactTimer);
        job.compactTimer = null;
      }
      job.pendingCompact = false;
      if (job.retryAbort) {
        toPauseImmediately.push(job);
      } else if (job.compactRunning && job.cur && !job.cur.signal.aborted) {
        job.drainAborted.add(job.cur);
        job.cur.abort('drain');
      } else if (job.inProgressTools.size > 0) {
        job.drainPendingCancel = true;
      }
    }

    for (const job of toPauseImmediately) {
      this.h.pause(job, job.gen, 'paused');
    }

    if (watched.size === 0) {
      this.finishDrain(state);
    } else if (!state.settled) {
      state.timer = setTimeout(() => this.forceDrainRemaining(), Math.max(0, opts.timeoutMs));
      state.timer.unref?.();
    }

    return promise;
  }

  /** 排空被放弃时恢复正常：新委派放行，排队任务继续获取名额，paused 任务立即续跑 */
  cancel(reason?: 'closing'): void {
    const closing = reason === 'closing';
    if (!closing) {
      if (!this.draining && !this.drainState && !this.h.jobs().some(j => j.state === 'paused')) return;
      this.draining = false;
    }
    const st = this.drainState;
    this.drainState = null;
    if (st) {
      if (st.timer) {
        clearTimeout(st.timer);
        st.timer = null;
      }
      if (!closing) st.watched.clear();
      if (!st.settled) {
        st.settled = true;
        st.resolve(st.report);
      }
    }
    if (!closing) {
      for (const job of this.h.jobs()) {
        job.drainPendingCancel = false;
        job.drainCancelScheduled = false;
      }
    }
    const waiters = [...this.drainHoldWaiters];
    this.drainHoldWaiters.clear();
    for (const wake of waiters) wake();

    if (!closing) this.h.resumePaused();
  }

  private finishDrain(state: NonNullable<DelegateDrain['drainState']>): void {
    if (state.settled) return;
    state.settled = true;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    // 确保 paused / 排队状态已落盘完成后再 resolve
    void this.h.flushPersist().finally(() => {
      state.resolve(state.report);
    });
  }

  private checkDrainDone(): void {
    const st = this.drainState;
    if (!st || st.settled) return;
    if (st.watched.size === 0) this.finishDrain(st);
  }

  settled(job: Job, bucket: 'paused' | 'finished' | 'forced'): void {
    const st = this.drainState;
    if (!st || !st.watched.has(job)) return;
    st.watched.delete(job);
    st.report[bucket].push(job.conversationId);
    this.checkDrainDone();
  }

  private forceDrainRemaining(): void {
    const st = this.drainState;
    if (!st || st.settled) return;
    st.timer = null;
    for (const job of [...st.watched]) {
      if (isActiveState(job.state)) {
        this.h.pause(job, job.gen, 'forced');
      } else {
        st.watched.delete(job);
      }
    }
    this.checkDrainDone();
  }

  scheduleCancel(job: Job, gen: Gen, ctl: AbortController): void {
    if (job.drainCancelScheduled) return;
    job.drainCancelScheduled = true;
    queueMicrotask(() => {
      job.drainCancelScheduled = false;
      if (!this.draining || !this.h.live(job, gen) || !job.drainPendingCancel) return;
      if (job.inProgressTools.size > 0) return;
      if (job.cur !== ctl || ctl.signal.aborted) return;
      job.drainPendingCancel = false;
      job.drainAborted.add(ctl);
      ctl.abort('drain');
    });
  }

  waitRelease(job: Job, gen: Gen): Promise<boolean> {
    if (this.drainState?.watched.has(job)) {
      this.drainState.watched.delete(job);
      this.checkDrainDone();
    }
    if (!this.draining) return Promise.resolve(this.h.live(job, gen));
    if (!this.h.live(job, gen)) return Promise.resolve(false);
    const ac = new AbortController();
    job.slotAbort = ac;
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        this.drainHoldWaiters.delete(onWake);
        ac.signal.removeEventListener('abort', onAbort);
        if (job.slotAbort === ac) job.slotAbort = null;
        resolve(ok && this.h.live(job, gen));
      };
      const onWake = () => finish(true);
      const onAbort = () => finish(false);
      this.drainHoldWaiters.add(onWake);
      ac.signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}
