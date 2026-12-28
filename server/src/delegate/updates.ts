import { delegateCompactEvent, delegateRouteOf, type DelegateSendMode } from '@cosyee/shared';
import { delegateCompactTokens } from '../engine/shared/compact.js';
import type { Monitor } from '../evolve/monitor.js';
import { readGlobalInjection } from '../hello/global.js';
import { delegatePromptEvent } from '../systemPrompt/delegate.js';
import type { Json } from '../engine/shared/jsonLines.js';
import type { RunAttempt } from './attempt.js';
import type { BackendRunOptions } from './backend.js';
import type { DelegateJobsOptions, DelegateProgressNotice } from './jobs.js';
import { formatProgressText, FILE_CHANGE_KINDS, TAIL_MAX, TURN_TEXT_MAX } from './format.js';
import { type DelegateLongRunInfo, type DelegateWarnKind, isActiveState, type Gen, type Job, type QItem } from './jobTypes.js';
import { agentParamsEvent, delegateRouteEvent, delegateWarnEvent } from './mcp.js';
import type { DelegatePersistence } from './persistence.js';
import type { TurnRecovery } from './recovery.js';
import { execIssueText, systemNotesText } from './texts.js';
import { isRunInBackgroundInput, toolErrorFromUpdate, toolNameFromUpdate, toolSummaryFromUpdate } from './toolSummary.js';
import { handleUsage, type UsageHost } from './usage.js';

export function emitEvents(options: Pick<DelegateJobsOptions, 'onEvents'>, events: Json[]): void {
  if (!events.length) return;
  try { options.onEvents?.(events); }
  catch (e) { console.warn('[delegate] 发送事件失败:', e instanceof Error ? e.message : e); }
}

interface UpdateHost {
  persistence: Pick<DelegatePersistence, 'getId' | 'schedulePersist'>;
  monitor?: Pick<Monitor, 'start' | 'update' | 'end' | 'runningFor' | 'cancelOpen'>;
  steerWaitMs: number;
  longContextTokens: number;
  warnTokens: number;
  draining(): boolean;
  changed(): void;
  tailChanged(job: Job): void;
  normFilePath(raw: string, cwd: string): string;
  scheduleDrainCancel(job: Job, gen: Gen, ctl: AbortController): void;
  reportLongContext(job: Job, gen: Gen, tokens: number): void;
  warnTokensExceeded(job: Job): void;
}

/** 属于队列项，换号或重试不能重新允许压缩。 */
export interface ItemUpdates extends UsageHost {
  ctxCwd: string;
  compactPhase: QItem['compact'];
  compactFiredThisItem: boolean;
}

export function emitCompact(item: UsageHost, info: Parameters<typeof delegateCompactEvent>[1]): void {
  if (!item.toolUseId || !item.live()) return;
  item.emit([delegateCompactEvent(item.toolUseId, { ...info, at: item.now() })]);
}

export function emitWarn(item: UsageHost, message: string): void {
  if (item.toolUseId && item.live()) item.emit([delegateWarnEvent(item.toolUseId, message, item.now())]);
}

export function pushProgress(item: UsageHost, u: Json): boolean {
  if (!item.live()) return false;
  item.markRunning();
  if (item.progress) item.emit(item.progress.push(u));
  return true;
}

export class RunUpdates {
  constructor(private readonly host: UpdateHost) {}

  append(job: Job, text: string, mode: DelegateSendMode): DelegateSendMode {
    // 控制器已被停止或后端会话尚未建立时，只能排队。
    const canSteer = mode === 'steer' && !job.compacting && !!job.cur && !job.cur.signal.aborted && !!this.host.persistence.getId(job.conversationId)?.sessionId;
    if (!canSteer) {
      job.queue.push({ text, steer: false, visible: true });
      this.host.persistence.schedulePersist(false);
      this.host.changed();
      return 'queue';
    }
    let i = job.queue[0]?.initial ? 1 : 0;
    while (job.queue[i]?.steer) i++;
    job.queue.splice(i, 0, { text, steer: true, visible: true });
    if (job.inProgressTools.size === 0) {
      this.fireSteer(job);
    } else if (!job.pendingSteer) {
      job.pendingSteer = true;
      job.steerTimer = setTimeout(() => this.fireSteer(job), this.host.steerWaitMs);
      job.steerTimer.unref?.();
    }
    this.host.persistence.schedulePersist(false);
    this.host.changed();
    return 'steer';
  }

  private fireSteer(job: Job): void {
    if (job.steerTimer) {
      clearTimeout(job.steerTimer);
      job.steerTimer = null;
    }
    job.pendingSteer = false;
    if (job.pendingCompact) {
      this.fireCompactInterrupt(job);
      return;
    }
    if (isActiveState(job.state) && job.cur && !job.cur.signal.aborted) {
      job.steered.add(job.cur);
      job.cur.abort();
    }
  }

  private scheduleCompactInterrupt(job: Job): void {
    if (job.inProgressTools.size === 0) {
      this.fireCompactInterrupt(job);
    } else if (!job.pendingCompact) {
      job.pendingCompact = true;
      job.compactTimer = setTimeout(() => this.fireCompactInterrupt(job), this.host.steerWaitMs);
      job.compactTimer.unref?.();
    }
  }

  private fireCompactInterrupt(job: Job): void {
    if (job.compactTimer) {
      clearTimeout(job.compactTimer);
      job.compactTimer = null;
    }
    job.pendingCompact = false;
    if (this.host.draining()) return;
    if (isActiveState(job.state) && job.cur && !job.cur.signal.aborted) {
      if (job.steerTimer) {
        clearTimeout(job.steerTimer);
        job.steerTimer = null;
      }
      job.pendingSteer = false;
      job.compactAborted.add(job.cur);
      job.cur.abort();
    }
  }

  route(item: ItemUpdates, tried: RunAttempt, fallback: TurnRecovery['fallback']): void {
    const { job, gen, toolUseId } = item;
    if (!toolUseId || !item.live()) return;
    const ev = delegateRouteEvent(toolUseId, {
      backend: tried.backendId, accountId: tried.accountId, model: tried.routeModel,
      effort: tried.effort, ...(fallback ? { fallback } : {}),
    });
    const key = JSON.stringify(ev);
    if (key === gen.lastRouteKey) return;
    gen.lastRouteKey = key;
    const rr = delegateRouteOf(ev);
    if (rr) {
      job.runRoute = rr;
      this.host.persistence.schedulePersist(false);
    }
    item.emit([ev]);
  }

  recordPrompt(item: ItemUpdates, backend: string, context: string, evolveCli: string | null, hideBody: boolean): void {
    const { job, toolUseId } = item;
    if (!toolUseId || job.promptRecorded || !item.live()) return;
    job.promptRecorded = true;
    try {
      item.emit([delegatePromptEvent(toolUseId, {
        backend, agentName: job.agent.name, agentPrompt: job.agent.prompt,
        notes: systemNotesText(), global: readGlobalInjection('sub').trim(),
        ...(evolveCli ? { report: execIssueText('sub', evolveCli) } : {}),
        context, skills: job.skills.map(sk => ({ name: sk.name, body: hideBody ? '' : sk.body })),
      })]);
    } catch { /* 存档失败不影响委派 */ }
  }

  callbacks(item: ItemUpdates, tried: RunAttempt, emitRoute: () => void, session: (accountId?: string) => void):
    Pick<BackendRunOptions, 'onStopEvidence' | 'onPid' | 'onSession' | 'onUpdate' | 'onModel' | 'onUsage' | 'onWarn'> {
    const { job, gen, progress, toolUseId } = item;
    const { ctl } = tried;
    const binding = gen.binding;
    // 停止不换绑，仍接收迟到的会话和停止确认；换绑在提交时立即撤销旧回调。
    const writable = () => job.gen === gen && !gen.retired && gen.binding === binding;
    const onRequest = (tokens?: number) => this.request(item, tried, tokens);
    return {
      onStopEvidence: value => {
        // 取消后这一轮会先返回（cur 已清空），引擎的停止确认随后才到。
        if (!writable() || (job.cur && job.cur !== ctl) || !ctl.signal.aborted || job.state !== 'stopped') return;
        if (gen.stopEvidence && gen.stopEvidence !== 'pending') return;
        gen.stopEvidence = value;
        this.host.changed();
      },
      onPid: pid => {
        if (writable() && item.live() && Number.isInteger(pid) && pid > 0) {
          gen.activePid = pid;
          item.markRunning();
        }
      },
      onSession: (backendSessionId, accountId) => {
        if (!writable()) return;
        if (gen.attach) accountId = binding?.accountId;
        tried.sessionId = backendSessionId;
        if (accountId) tried.accountId = accountId;
        gen.activeBackendSessionId = backendSessionId;
        if (accountId) gen.activeAccountId = accountId;
        session(accountId);
      },
      onUpdate: u => { if (writable()) this.update(item, tried, u); },
      onModel: m => {
        if (!writable()) return;
        if (m.effort !== undefined) tried.effort = m.effort ?? null;
        if (m.model) tried.actualModel = m.model;
        item.markRunning();
        emitRoute();
        if (!progress || !item.live()) return;
        progress.model = m.model;
        item.emit([agentParamsEvent(toolUseId, m.model, m.effort)]);
      },
      onUsage: (point, win, extra) => {
        tried.usagePoints++;
        handleUsage(item, tried, point, win, onRequest, extra, writable);
      },
      onWarn: message => { if (writable()) emitWarn(item, message); },
    };
  }

  private request(item: ItemUpdates, tried: RunAttempt, tokens?: number): void {
    const { job, gen, compactPhase } = item;
    if (!item.live()) return;
    if (tokens !== undefined) {
      if (tokens > this.host.longContextTokens) this.host.reportLongContext(job, gen, tokens);
      if (tokens < delegateCompactTokens()) {
        if (compactPhase !== 'handoff' && !item.compactFiredThisItem && job.compactAwaitDrop) job.compactAwaitDrop = false;
      } else if (item.live() && !this.host.draining() && compactPhase !== 'handoff' &&
          typeof tried.runner.compact === 'function' && !job.compactDisabled && !job.compactAwaitDrop &&
          !job.pendingCompact && !item.compactFiredThisItem) {
        item.compactFiredThisItem = true;
        job.compactAwaitDrop = true;
        emitCompact(item, { phase: 'triggered', tokens });
        this.scheduleCompactInterrupt(job);
      }
    }
    if (item.live() && job.lastContextTokens !== undefined && job.lastContextTokens > this.host.warnTokens) this.host.warnTokensExceeded(job);
  }

  private update(item: ItemUpdates, tried: RunAttempt, u: Json): void {
    if (!pushProgress(item, u)) return;
    const { job } = item;
    const su = u?.sessionUpdate;
    // 文字可能只是报错，结果判断时再决定能否回退。
    if (su === 'tool_call' || su === 'tool_call_update' || su === 'agent_thought_chunk') tried.started = true;
    else if (su === 'agent_message_chunk' && typeof u?.content?.text === 'string' && u.content.text.trim()) tried.sawText = true;
    if (su === 'tool_call' || su === 'tool_call_update') this.tool(item, tried, u);
    const t = u?.content?.type === 'text' && typeof u.content.text === 'string' ? u.content.text : '';
    if (su === 'agent_message_chunk' && t) {
      job.turnText += t;
      if (job.turnText.length > TURN_TEXT_MAX) job.turnText = job.turnText.slice(-TURN_TEXT_MAX);
      job.tail = job.turnText.slice(-TAIL_MAX);
      this.host.tailChanged(job);
    }
  }

  private tool(item: ItemUpdates, tried: RunAttempt, u: Json): void {
    const { job, gen } = item;
    const callId = u.toolCallId != null ? String(u.toolCallId) : '';
    if (callId && typeof u.kind === 'string') job.toolKinds.set(callId, u.kind);
    const kind = typeof u.kind === 'string' ? u.kind : (callId ? job.toolKinds.get(callId) : undefined);
    if (kind && FILE_CHANGE_KINDS.has(kind) && Array.isArray(u.locations)) {
      for (const loc of u.locations) {
        const rawPath = typeof loc?.path === 'string' ? loc.path.trim() : '';
        if (rawPath) job.filesChanged.add(this.host.normFilePath(rawPath, item.ctxCwd));
      }
    }
    if (!callId) return;
    if (isRunInBackgroundInput(u)) tried.monBgTools.add(callId);
    const cancelled = u.status === 'cancelled' || u.status === 'canceled';
    if (u.status === 'completed' || u.status === 'failed' || u.status === 'backgrounded' || cancelled) {
      job.inProgressTools.delete(callId);
      if (job.inProgressTools.size === 0) {
        if (this.host.draining() && job.drainPendingCancel) this.host.scheduleDrainCancel(job, gen, tried.ctl);
        else if (job.pendingCompact) this.fireCompactInterrupt(job);
        else if (job.pendingSteer) this.fireSteer(job);
      }
    } else {
      job.inProgressTools.add(callId);
      if (this.host.draining()) job.drainPendingCancel = true;
    }
    if (u.sessionUpdate === 'tool_call') {
      if (gen.firstToolAt === undefined) gen.firstToolAt = Date.now();
      if (!tried.seenTools.has(callId)) {
        tried.seenTools.add(callId);
        job.toolCalls += 1;
        this.host.persistence.schedulePersist(false);
      }
    }
    const background = u.status === 'backgrounded' || (u.status === 'completed' && tried.monBgTools.has(callId));
    if (background || cancelled) gen.hadCancelledOrBackgrounded = true;
    const mon = this.host.monitor;
    if (!mon) return;
    const id = `${gen.jobId}:${callId}`;
    const summary = toolSummaryFromUpdate(u);
    if (u.sessionUpdate === 'tool_call' && !tried.monStartedTools.has(callId)) {
      tried.monStartedTools.add(callId);
      mon.start({
        id, sessionId: item.options.sessionId ?? '', scope: 'delegate', jobId: gen.jobId,
        conversationId: job.conversationId, backend: tried.backendId, agent: job.agent.name,
        tool: toolNameFromUpdate(u), summary,
      });
    } else if (summary) mon.update(id, { summary });
    if (background) mon.end(id, 'backgrounded');
    else if (cancelled) mon.end(id, 'cancelled');
    else if (u.status === 'completed') mon.end(id, 'ok');
    else if (u.status === 'failed') mon.end(id, 'error', toolErrorFromUpdate(u));
  }

  reconcileTools(job: Job, tried: RunAttempt, count: number): void {
    const extra = Math.max(0, count - tried.seenTools.size);
    if (extra > 0) job.toolCalls += extra;
  }

  finish(item: ItemUpdates): void {
    if (!item.live()) return;
    const { gen, progress } = item;
    if (this.host.monitor?.runningFor(gen.jobId)) {
      gen.hadCancelledOrBackgrounded = true;
      this.host.monitor.cancelOpen({ jobId: gen.jobId });
    }
    if (progress) item.emit(progress.finish());
  }
}

export class RunNotices {
  constructor(private readonly o: Pick<DelegateJobsOptions, 'onProgress' | 'monitor' | 'onLongRun' | 'sessionId'>, private readonly h: {
    now(): number;
    closed(): boolean;
    warnTokens: number;
    warnAfterMs: number;
    longContextTokens: number;
    longJobMs: number;
    silentJobMs: number;
  }) {}

  /** 超过阈值：后台任务给主代理推一次进度提醒。前台调用期间主代理在等工具结果，提醒送到了也没法处理，不发 */
  warn(job: Job, kind: DelegateWarnKind): void {
    if (!this.o.onProgress || this.h.closed() || !job.background || job.warned.has(kind)) return;
    job.warned.add(kind);
    const now = this.h.now();
    const contextTokens = job.lastContextTokens;
    const n: Omit<DelegateProgressNotice, 'text'> = {
      conversationId: job.conversationId,
      toolUseId: job.toolUseId,
      description: job.description,
      kind,
      ...(contextTokens !== undefined ? { contextTokens } : {}),
      elapsedMs: Math.max(0, now - job.runningSince),
    };
    const running = this.o.monitor?.runningFor(job.gen.jobId);
    const current = running
      ? { summary: running.summary || running.tool, runningMs: Math.max(0, now - running.startedAt) }
      : undefined;
    try {
      this.o.onProgress({ ...n, text: formatProgressText(n, kind === 'tokens' ? this.h.warnTokens : this.h.warnAfterMs, current) });
    } catch { /* 提醒失败不影响委派 */ }
  }

  /** 当前上下文占用超长或单次运行过久：每代每类最多上报一次，供自我优化分析 */
  reportLongRun(job: Job, gen: Gen, kind: DelegateLongRunInfo['kind'], contextTokens?: number): void {
    if (!this.o.onLongRun || this.h.closed() || gen.longRunReported.has(kind)) return;
    gen.longRunReported.add(kind);
    const now = this.h.now();
    try {
      this.o.onLongRun(
        {
          kind,
          sessionId: this.o.sessionId ?? '',
          jobId: gen.jobId,
          ...(job.conversationId ? { conversationId: job.conversationId } : {}),
          backend: gen.backendId || job.ctx?.backend.id || 'unknown',
          ...(contextTokens !== undefined ? { contextTokens } : {}),
          elapsedMs: Math.max(0, now - job.runningSince),
          threshold: kind === 'long_context' ? this.h.longContextTokens : kind === 'silent' ? this.h.silentJobMs : this.h.longJobMs,
          description: job.description,
          prompt: gen.prompt || job.originalPrompt,
          at: now,
        },
        job.agent.name,
      );
    } catch { /* 上报失败不影响委派 */ }
  }
}
