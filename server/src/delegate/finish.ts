import { isNonWritingAgent } from './agents.js';
import type { DelegateDrain } from './drain.js';
import { DLG_RE, formatHandback, handbackFooter, staleBody, TASK_RE, TRUNCATED } from './format.js';
import { clearRun, collectPartialOutput, statsOf } from './job.js';
import type { DelegateJobResultInfo, DelegateJobsOptions } from './jobs.js';
import { type Gen, isActiveState, type Job, type Outcome, pendingFollowUps, type StopBy } from './jobTypes.js';
import type { DelegateNotifications } from './notifications.js';
import type { OrphanChecks } from './orphans.js';
import type { DelegatePersistence } from './persistence.js';
import type { DelegateRouting } from './routing.js';

interface FinishHost {
  now(): number;
  disposed(): boolean;
  changed(): void;
  prevRunWaitMs: number;
  persistence: Pick<DelegatePersistence, 'beginClosing' | 'schedulePersist' | 'getId'>;
  notifications: Pick<DelegateNotifications, 'notify'>;
  routing: Pick<DelegateRouting, 'releaseAfterGrace'>;
  drainControl: Pick<DelegateDrain, 'settled'>;
  orphans: Pick<OrphanChecks, 'prepare'>;
}

// 旧任务可能缺少有效编号，notify 会跳过它们，仍需单独保存终态。
function canNotify(job: Job): boolean {
  return TASK_RE.test(job.taskId ?? '') && DLG_RE.test(job.conversationId);
}

function clearSlotQueue(job: Job): void {
  job.queuedForSlot = false;
  job.slotAbort = null;
  if (job.queuedNote && job.tail === job.queuedNote) job.tail = '';
  job.queuedNote = null;
}

export class DelegateFinish {
  /** 服务正在关闭：此后任何 gen 以错误 / 退出 / 取消收尾都按 silent abort 处理，保留内存与磁盘上的 running 状态 */
  private closing = false;
  /** 已以 silent abort 方式收尾过的 gen，避免重复调用 stopJob */
  private readonly silentAborted = new WeakSet<Gen>();

  constructor(private readonly o: Pick<DelegateJobsOptions, 'sessionId' | 'monitor' | 'onJobResult'>, private readonly h: FinishHost) {}

  get isClosing(): boolean { return this.closing; }

  beginClosing(): void {
    if (this.closing) return;
    this.h.persistence.beginClosing();
    this.closing = true;
  }

  live(job: Job, gen: Gen): boolean {
    return !this.closing && job.gen === gen && !gen.retired && isActiveState(job.state);
  }

  /** 结束监控：先把运行中的调用标为 cancelled，再写且仅写一次 JobRecord；返回是否还有未结束的调用 */
  private finishMonitor(
    job: Job,
    gen: Gen,
    info: { state: 'done' | 'error' | 'stopped'; stopBy?: StopBy; endedAt: number; error?: string },
  ): boolean {
    if (gen.jobRecorded) return false;
    gen.jobRecorded = true;
    const mon = this.o.monitor;
    const hadOpen = !!mon?.runningFor(gen.jobId) || job.inProgressTools.size > 0;
    if (mon) {
      mon.cancelOpen({ jobId: gen.jobId });
      mon.jobEnd({
        kind: 'job',
        jobId: gen.jobId,
        sessionId: this.o.sessionId ?? '',
        agent: job.agent.name,
        backend: gen.backendId || job.ctx?.backend.id || 'unknown',
        state: info.state,
        ...(info.stopBy ? { stopBy: info.stopBy } : {}),
        startedAt: job.startedAt,
        durationMs: Math.max(0, info.endedAt - job.startedAt),
        retries: gen.retries,
        ...(gen.peakContextTokens !== undefined ? { peakContextTokens: gen.peakContextTokens } : {}),
        ...(info.error ? { error: info.error } : {}),
      });
    }
    return hadOpen;
  }

  /** 交付质量检查回调：回调异常不影响主流程 */
  private emitJobResult(
    job: Job,
    gen: Gen,
    r: Pick<DelegateJobResultInfo, 'state' | 'stopBy' | 'error' | 'files' | 'response' | 'at'>,
  ): void {
    if (!this.o.onJobResult || this.h.disposed()) return;
    try {
      this.o.onJobResult(
        {
          ...r,
          sessionId: this.o.sessionId ?? '',
          jobId: gen.jobId,
          ...(job.conversationId ? { conversationId: job.conversationId } : {}),
          backend: gen.backendId || job.ctx?.backend.id || 'unknown',
          cwd: job.cwd || job.ctx?.cwd || '',
          readOnly: isNonWritingAgent(job.agent),
          toolCalls: job.toolCalls,
        },
        job.agent.name,
      );
    } catch { /* 上报异常不影响委派 */ }
  }

  /** 循环自然结束（队列清空 / 出错）：落定状态，后台任务发完成通知 */
  endGen(job: Job, gen: Gen, raw: Omit<Outcome, 'stats' | 'files' | 'state'> & { state: 'done' | 'error' | 'stopped' }): void {
    if (!this.live(job, gen)) return;
    const endedAt = this.h.now();
    const files = [...job.filesChanged];
    const response = raw.state === 'error' ? collectPartialOutput(job, raw.response) : raw.response;
    const o: Outcome = { ...raw, response, stats: statsOf(job, endedAt), files };
    // 账号中途失效：结果正文写全（失效类型、各账号报错、部分输出、已改文件、下一个可用类型、指引）；error 字段只放摘要
    const staleText = o.stale && o.error ? staleBody(o.stale, o.error.replace(/。详情见 result_id$/, ''), response, files) : null;
    const checkOrphans = this.h.orphans.prepare(job, gen);
    const hadOpen = this.finishMonitor(job, gen, {
      state: raw.state,
      endedAt,
      ...(raw.state === 'error' && o.error ? { error: o.error } : {}),
    });
    job.state = o.state;
    job.endedAt = endedAt;
    if (o.state === 'error') job.error = o.error;
    clearRun(job);
    clearSlotQueue(job);
    gen.resolve(o);
    // notify 同批保存终态、正文和待投通知，先于可能重入的回调。
    if (!canNotify(job)) {
      this.h.persistence.schedulePersist(true);
    } else if (o.state === 'done') {
      const body = o.stopReason && TRUNCATED.has(o.stopReason)
        ? `${o.response}\n\n（委派任务提前结束：${o.stopReason}）` : o.response;
      this.h.notifications.notify(job, 'done', formatHandback(body, o.conv, o.stats, o.files));
    } else {
      const errText = o.error ?? '未知错误';
      const body = staleText ?? (o.response ? `${errText}\n\n已有输出：\n${o.response}` : errText);
      const foot = handbackFooter(o.conv, o.stats, o.files);
      this.h.notifications.notify(job, 'error', `${body}${foot ? `\n${foot}` : ''}`, errText);
    }
    if (checkOrphans && (o.state === 'error' || hadOpen || gen.hadCancelledOrBackgrounded)) {
      checkOrphans();
    }
    this.h.changed();
    this.h.drainControl.settled(job, 'finished');
    this.emitJobResult(job, gen, { state: raw.state, ...(raw.state === 'error' && o.error ? { error: o.error } : {}), files, response, at: endedAt });
  }

  /** 强制停止（用户 / 模型 / 调用被取消 / 超时 / 服务端关闭）。silent：不发 onChange / onFinish、不改内存与磁盘的 running/resuming 状态 */
  stopJob(job: Job, by: StopBy, silent = false, mode: 'shutdown' | 'forget' = 'shutdown'): boolean {
    if (!isActiveState(job.state)) return false;
    const gen = job.gen;
    const isSilent = silent || this.closing;
    if (isSilent && this.silentAborted.has(gen)) return false;
    if (isSilent) this.silentAborted.add(gen);
    const timeout = by === 'timeout';
    const endedAt = this.h.now();
    const stats = statsOf(job, endedAt, isSilent);
    const full = collectPartialOutput(job);
    const files = [...job.filesChanged];
    const nextState: 'error' | 'stopped' = timeout ? 'error' : 'stopped';
    const checkOrphans = !isSilent && by !== 'abort' ? this.h.orphans.prepare(job, gen) : null;
    this.finishMonitor(job, gen, {
      state: nextState,
      stopBy: by,
      endedAt,
      ...(timeout ? { error: '超时' } : {}),
    });
    checkOrphans?.();
    if (!isSilent) {
      job.state = nextState;
      if (timeout) job.error = '超时';
      job.endedAt = endedAt;
    }
    clearRun(job);
    const conv = job.conversationId || null;
    const slotAbort = job.slotAbort;
    clearSlotQueue(job);
    // abort 监听器可同步重入，先保存完整终态。
    if (!isSilent) {
      if ((by === 'user' || timeout || by === 'model') && canNotify(job)) {
        const foot = handbackFooter(conv, stats, files);
        const base = timeout ? (full ? `超时\n\n已有输出：\n${full}` : '超时') : full || '(no output)';
        this.h.notifications.notify(job, timeout ? 'error' : 'stopped', `${base}${foot ? `\n${foot}` : ''}`, timeout ? '超时' : undefined);
      } else {
        this.h.persistence.schedulePersist(true);
      }
    }
    job.cur?.abort(silent && by === 'abort' && mode === 'shutdown' ? 'shutdown' : undefined);
    slotAbort?.abort();
    job.retryAbort?.abort();
    job.retryAbort = null;
    this.h.routing.releaseAfterGrace(job, this.h.prevRunWaitMs);
    gen.resolve({ state: nextState, by, response: full, ...(timeout ? { error: '超时' } : {}), conv, stats, files });
    if (isSilent) return true;
    this.h.changed();
    this.h.drainControl.settled(job, 'finished');
    if (by !== 'user') {
      this.emitJobResult(job, gen, { state: nextState, stopBy: by, ...(timeout ? { error: '超时' } : {}), files, response: full, at: endedAt });
    }
    return true;
  }

  /** 将排空停下的任务置为 paused：立即落盘，不发错误/完成通知，不进失败分类与换号逻辑 */
  pauseJob(job: Job, gen: Gen, bucket: 'paused' | 'forced'): void {
    if (!this.live(job, gen)) return;
    this.pauseCurrent(job, bucket);
  }

  /** 排空控制器针对当前任务，即使它还在等恢复上下文、没有新的执行代。 */
  pauseCurrent(job: Job, bucket: 'paused' | 'forced'): void {
    if (this.closing || !isActiveState(job.state)) return;
    const gen = job.gen;
    gen.retired = true;
    const forced = bucket === 'forced';
    job.state = 'paused';
    // 显式暂停与冷启动使用相同的可恢复边界；远端入箱后不依赖会话回执。
    job.queue = pendingFollowUps(job, true);
    clearRun(job);
    if (forced) {
      if (job.cur && !job.cur.signal.aborted) {
        job.drainAborted.add(job.cur);
        job.cur.abort('drain-force');
      }
      job.slotAbort?.abort();
      job.slotAbort = null;
    }
    job.retryAbort?.abort();
    job.retryAbort = null;
    if (forced) this.h.routing.releaseAfterGrace(job, this.h.prevRunWaitMs);
    const conv = job.conversationId || null;
    const stats = statsOf(job, this.h.now());
    const files = [...job.filesChanged];
    gen.resolve({ state: 'paused', response: '', conv, stats, files });
    this.h.persistence.schedulePersist(true);
    this.h.changed();
    this.h.drainControl.settled(job, bucket);
  }
}
