import { delegateRouteOf } from '@cosyee/shared';
import { beginSpan } from '../observability/host.js';
import { scheduler } from '../scheduler/index.js';
import { clearSlotQueue } from './finish.js';
import { DLG_RE, errMsg } from './format.js';
import { newGen, resetRun } from './job.js';
import type { DelegateCtx, DelegateRouteChoice, Gen, Job } from './jobTypes.js';
import { delegateRouteEvent } from './mcp.js';
import type { DelegatePersistence } from './persistence.js';
import { type DelegateRouting, runDefaults, type RoutingOptions } from './routing.js';
import { emitEvents } from './updates.js';

interface ExecutionOptions {
  now: () => number;
  disposed: () => boolean;
  onEvents?: RoutingOptions['onEvents'];
  prevRunWaitMs: number;
  maxJobMs: number;
  warnAfterMs: number;
  longJobMs: number;
  silentJobMs: number;
}

interface ExecutionHost {
  live(job: Job, gen: Gen): boolean;
  closing(): boolean;
  draining(): boolean;
  waitDrainRelease(job: Job, gen: Gen): Promise<boolean>;
  loop(job: Job, gen: Gen): Promise<void>;
  stopJob(job: Job, by: 'timeout' | 'abort', silent?: boolean): void;
  endGen(job: Job, gen: Gen, result: { state: 'error'; response: string; error: string; conv: string | null }): void;
  changed(): void;
  warn(job: Job, kind: 'time'): void;
  reportLongRun(job: Job, gen: Gen, kind: 'long_job' | 'silent'): void;
}

export class DelegateExecution {
  constructor(
    private readonly persistence: Pick<DelegatePersistence, 'owns' | 'getId' | 'resolveIdRecord' | 'schedulePersist'>,
    private readonly routing: Pick<DelegateRouting, 'requestSlot' | 'hold' | 'selectAccount' | 'newBinding'>,
    private readonly o: ExecutionOptions,
    private readonly host: ExecutionHost,
  ) {}

  /** 开始新的一次运行（新建 / 续跑）；返回这一代 */
  start(
    job: Job,
    prompt: string,
    ctx: DelegateCtx,
    o: {
      background: boolean;
      fromRestart?: boolean;
      wasForeground?: boolean;
      originalPrompt?: string;
      initialState?: 'running' | 'resuming';
      attach?: boolean;
      routed?: DelegateRouteChoice | null;
      requestedAccountId?: string;
      /** 续接消息（delegate_send）：首条也作为用户消息显示 */
      userVisible?: boolean;
    },
  ): Gen {
    const jobId = job.toolUseId || job.conversationId;
    const rec = this.persistence.getId(job.conversationId);
    const isNewSession = !o.attach && !rec?.sessionId;
    const initialRouted: DelegateRouteChoice | null = isNewSession
      ? (o.routed !== undefined ? o.routed : (ctx.route?.(job.agent.name) ?? null))
      : null;
    const binding = isNewSession || o.attach
      ? this.routing.newBinding(ctx, initialRouted, rec, o.requestedAccountId, o.attach ? job : undefined)
      : undefined;
    const initialBackend = binding?.backend.id ?? rec?.backend ?? ctx.backend.id;
    const gen = newGen(jobId, initialBackend, prompt);
    gen.binding = binding;
    gen.requestedAccountId = o.requestedAccountId;
    if (o.attach) gen.attach = true;
    if (isNewSession) {
      gen.initialRouted = initialRouted;
      gen.hasInitialRouted = true;
      if (initialRouted?.route) job.persistedRoute = initialRouted.route;
    }
    resetRun(job, gen, ctx, this.o.now, o);
    // 新会话在接到委派时即固定路线并立即上报（排队等名额前），之后设置改动不影响已派出的委派
    if (binding && job.toolUseId && !this.o.disposed()) {
      const defaults = o.attach ? undefined : initialRouted ? initialRouted.defaults : ctx.defaults;
      const { resolvedDefaults, fallbackEffort } = runDefaults(job.agent, binding.backend.id, defaults, initialRouted?.accountDefault === true);
      const skipped = initialRouted?.skipped
        ? { reason: initialRouted.skipped.reason, from: initialRouted.skipped.from, to: 'default' as const, skipped: true }
        : null;
      const ev = delegateRouteEvent(job.toolUseId, {
        backend: binding.backend.id,
        accountId: binding.accountId,
        model: resolvedDefaults?.model ?? null,
        effort: resolvedDefaults?.effort ?? fallbackEffort ?? null,
        ...(skipped ? { fallback: skipped } : {}),
      });
      gen.lastRouteKey = JSON.stringify(ev);
      const rr = delegateRouteOf(ev);
      if (rr) job.runRoute = rr;
      emitEvents(this.o, [ev]);
    }
    job.loopP = this.runGen(job, gen, job.loopP)
      .catch((e) => this.fail(job, gen, e))
      .catch(() => {});
    this.persistence.schedulePersist(true);
    this.host.changed();
    return gen;
  }

  /**
   * 一次运行的外壳：等上一代收尾（有上限）→ 等工作区名额 → 计时 → 跑 loop；loop 意外抛错时按出错结束，名额总会归还
   */
  private async runGen(job: Job, gen: Gen, prev: Promise<void>): Promise<void> {
    const queued = beginSpan('delegate.queue', DLG_RE.test(job.conversationId) ? { operationId: job.conversationId } : undefined);
    // 上一代的 prompt 可能还在收尾（被停止后等后端返回）：等它退出再发新 prompt，免得会话还在忙；
    // 后端一直不理会取消时不能把续跑也卡死
    let waitTimer: ReturnType<typeof setTimeout> | null = null;
    await Promise.race([
      prev,
      new Promise<void>((r) => {
        waitTimer = setTimeout(r, this.o.prevRunWaitMs);
        waitTimer.unref?.();
      }),
    ]);
    if (waitTimer) clearTimeout(waitTimer);
    if (!this.canContinue(job, gen)) return;
    // 后端退场可以超时跳过，已开始的浏览器清理须先结束。
    await job.browserRelease;
    if (!this.canContinue(job, gen)) return;
    const rec0 = this.persistence.getId(job.conversationId) ?? (await this.persistence.resolveIdRecord(job.conversationId));
    if (!this.canContinue(job, gen)) return;
    const remoteMachine = gen.binding?.backend.id === 'remote' ? gen.binding.accountId
      : gen.backendId === 'remote' ? rec0?.accountId : undefined;
    if (gen.backendId === 'remote' && !remoteMachine?.trim()) throw new Error('远端委派缺少机器名');
    let request: ReturnType<DelegateRouting['requestSlot']>;
    let acquired: typeof request.acquired;
    for (;;) {
      if (this.host.draining()) {
        job.queuedForSlot = true;
        const ok = await this.host.waitDrainRelease(job, gen);
        if (!ok || !this.host.live(job, gen)) {
          if (this.host.closing() && job.gen === gen) this.host.stopJob(job, 'abort', true);
          return;
        }
        continue;
      }
      if (!this.persistence.owns(job.conversationId)) throw new Error('委派不存在');
      request = this.routing.requestSlot(job, gen, rec0, remoteMachine);
      acquired = request.acquired;
      if (!acquired) {
        job.queuedForSlot = true;
        const ac = new AbortController();
        job.slotAbort = ac;
        let pending = false;
        // 排队也有上限：名额一直被占着时按超时结束，不无限等
        const queueTimer = setTimeout(() => {
          if (this.host.live(job, gen)) this.host.stopJob(job, 'timeout');
        }, this.o.maxJobMs);
        queueTimer.unref?.();
        try {
          acquired = await request.wait(ac.signal, note => {
            if (job.slotAbort !== ac || job.queuedNote === note) return;
            job.tail = job.queuedNote = note;
            if (pending) return;
            pending = true;
            queueMicrotask(() => {
              pending = false;
              if (job.slotAbort === ac) this.host.changed();
            });
          });
        } finally {
          clearTimeout(queueTimer);
        }
        if (job.slotAbort === ac) job.slotAbort = null;
        if (!acquired) {
          if (this.host.closing() && job.gen === gen) this.host.stopJob(job, 'abort', true);
          return;
        }
        if (!this.host.live(job, gen)) {
          acquired.release();
          if (this.host.closing() && job.gen === gen) this.host.stopJob(job, 'abort', true);
          return;
        }
        if (this.host.draining()) {
          acquired.release();
          clearSlotQueue(job);
          this.host.changed();
          continue;
        }
      }
      break;
    }
    const previousTail = job.tail;
    clearSlotQueue(job);
    queued?.();
    const release = this.routing.hold(job, acquired);
    let executed: ReturnType<typeof beginSpan>;
    try {
      if (!this.persistence.owns(job.conversationId)) throw new Error('委派不存在');
      request.activate?.(acquired);
      if (!this.canContinue(job, gen)) return;
      if (job.tail !== previousTail) this.host.changed();
      // 排队或自动恢复期间账号可能被移除、登出或耗尽额度。仍按派发时的路线检查。
      if (gen.requestedAccountId && job.ctx) {
        const choice = gen.initialRouted ?? job.ctx.route?.(job.agent.name) ?? null;
        const checked = this.routing.selectAccount(job.ctx, job.agent, choice, gen.requestedAccountId);
        if ('error' in checked) throw new Error(`account_id=${gen.requestedAccountId}：${checked.error}`);
        if (gen.hasInitialRouted) gen.initialRouted = checked;
      }
      if (!this.canContinue(job, gen)) return;
      this.installTimers(job, gen, !!remoteMachine);
      executed = beginSpan('delegate.execute', DLG_RE.test(job.conversationId) ? { operationId: job.conversationId } : undefined);
      await this.host.loop(job, gen);
    } catch (e) {
      this.fail(job, gen, e);
    } finally {
      executed?.(job.state === 'error' ? 'error' : job.state === 'stopped' ? 'cancelled' : 'ok');
      release();
    }
  }

  /** 意外抛错的统一收尾（含读会话记录、取名额这些还没进循环的步骤），不让任务一直停在运行中 */
  private fail(job: Job, gen: Gen, e: unknown): void {
    if (job.gen !== gen) return;
    if (this.host.closing()) {
      this.host.stopJob(job, 'abort', true);
    } else {
      this.host.endGen(job, gen, { state: 'error', response: '', error: errMsg(e), conv: job.conversationId || null });
    }
  }

  private canContinue(job: Job, gen: Gen): boolean {
    if (this.host.live(job, gen)) return true;
    if (this.host.closing() && job.gen === gen) this.host.stopJob(job, 'abort', true);
    return false;
  }

  async sleepAbortable(job: Job, gen: Gen, ms: number): Promise<boolean> {
    if (ms <= 0) return this.host.live(job, gen);
    if (!this.host.live(job, gen)) return false;
    const ac = new AbortController();
    job.retryAbort = ac;
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        ac.signal.removeEventListener('abort', onAbort);
        if (job.retryAbort === ac) job.retryAbort = null;
        resolve(ok && this.host.live(job, gen));
      };
      const onAbort = () => finish(false);
      const timer = setTimeout(() => finish(true), ms);
      timer.unref?.();
      ac.signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  private installTimers(job: Job, gen: Gen, remote: boolean): void {
    if (!remote) {
      job.maxTimer = setTimeout(() => {
        if (this.host.live(job, gen)) this.host.stopJob(job, 'timeout');
      }, this.o.maxJobMs);
      job.maxTimer.unref?.();
    }
    job.watchdogObservation = `delegate.job.watchdog:${job.toolUseId}`;
    scheduler.observe({
      id: job.watchdogObservation,
      owner: `delegate:${job.conversationId || job.toolUseId}`,
      title: '委派任务运行与收尾看门狗',
      group: 'delegate',
      note: '运行时限、无输出告警和收尾倒计时在停服排空期间继续生效',
    });
    job.runningSince = this.o.now();
    job.warnTimer = setTimeout(() => {
      if (!this.host.live(job, gen)) return;
      job.warnTimer = null;
      this.host.warn(job, 'time');
    }, this.o.warnAfterMs);
    job.warnTimer.unref?.();
    job.longJobTimer = setTimeout(() => {
      if (!this.host.live(job, gen)) return;
      job.longJobTimer = null;
      this.host.reportLongRun(job, gen, 'long_job');
    }, this.o.longJobMs);
    job.longJobTimer.unref?.();
    job.silentTimer = setTimeout(() => {
      if (!this.host.live(job, gen)) return;
      job.silentTimer = null;
      // 一直没有工具调用、没有输出 token、也没有文字：多半卡在后端或启动阶段
      const silent = job.toolCalls === 0 && !(job.usageSum?.output ?? 0) && !job.turnText.trim() && !job.responses.some((r) => r.trim());
      if (silent) this.host.reportLongRun(job, gen, 'silent');
    }, this.o.silentJobMs);
    job.silentTimer.unref?.();
  }
}
