import { compactResumePrompt } from '../engine/shared/compact.js';
import type { BackendCompactResult, DelegateBackend } from './backend.js';
import { COMPACT_INSTRUCTIONS, errMsg } from './format.js';
import type { DelegateCtx } from './jobTypes.js';
import type { DelegatePersistence } from './persistence.js';
import type { DelegateIdRecord } from './record.js';
import type { DelegateRouting } from './routing.js';
import { emitCompact, emitWarn, pushProgress } from './updates.js';
import { handleUsage, type UsageHost } from './usage.js';

export interface Handoff {
  runner: DelegateBackend;
  backendId: string;
  accountId: string;
  sessionId: string;
  effort: string | null;
}

interface CompactHost {
  ctx: DelegateCtx;
  cwd: string;
  persistence: Pick<DelegatePersistence, 'getId' | 'schedulePersist'>;
  routing: Pick<DelegateRouting, 'checkUse' | 'checkResumeAccount'>;
  closing(): boolean;
  draining(): boolean;
  changed(): void;
  stopSilently(): void;
  pause(): void;
  unavailable(): void;
}

function verifyBinding(item: UsageHost, done: Handoff, host: CompactHost, bound?: DelegateIdRecord): void {
  const { runner, backendId, accountId, sessionId } = done;
  const { job, gen } = item;
  const { ctx, routing } = host;
  const current = ctx.backendFor ? ctx.backendFor(backendId)
    : ctx.backend.id === backendId ? ctx.backend : ctx.routeDeps?.backendFor(backendId);
  if (gen.activeRunner !== runner || runner.id !== backendId || bound?.backend !== backendId ||
      (bound.accountId ?? 'default') !== accountId || bound.sessionId !== sessionId || current !== runner) {
    throw new Error('委派交接会话已变化');
  }
  routing.checkUse(job, backendId, accountId);
  const status = routing.checkResumeAccount(runner, accountId) ?? runner.availability?.();
  if (!(status?.ok ?? runner.available())) throw new Error('委派账号不可用');
}

type Completion = { result: BackendCompactResult } | { error: unknown };

/** 无需等后端时同步收尾；只有已把续接项插到队首时才返回 true。 */
export function beginCompact(item: UsageHost, done: Handoff, host: CompactHost): boolean | {
  pending: Promise<BackendCompactResult>;
  finish(outcome: Completion): boolean;
} {
  const { job, progress } = item;
  const interrupted = (ctl?: AbortController) => {
    if (!item.live()) {
      if (host.closing()) host.stopSilently();
      return true;
    }
    if ((ctl && job.drainAborted.has(ctl)) || host.draining()) {
      host.pause();
      return true;
    }
    return false;
  };
  if (interrupted()) return false;
  const ctl = new AbortController();
  job.cur = ctl;
  job.compacting = true;
  job.compactRunning = true;
  job.tail = '正在压缩上下文…';
  host.changed();
  emitCompact(item, { phase: 'compacting' });
  let immediate: Completion | null = null;
  try {
    if (!done.runner.compact || !done.sessionId) {
      immediate = { result: { ok: false, detail: !done.sessionId ? 'missing sessionId' : 'backend does not support compact' } };
    } else {
      const bound = host.persistence.getId(job.conversationId);
      let ready = false;
      try {
        if (item.live()) {
          verifyBinding(item, done, host, bound);
          if (host.ctx.assignment && !host.ctx.assignment.authority.check({ step: 'compact',
            conversationId: item.job.conversationId, cwd: host.cwd, backend: done.backendId,
            accountId: done.accountId, readOnly: host.ctx.readOnly })) throw new Error('委派未获授权');
          ready = true;
        }
      } catch {
        host.unavailable();
      }
      if (ready) {
        const pending = done.runner.compact({
          taskId: job.conversationId, parentSessionId: item.options.sessionId,
          cwd: host.cwd, sessionId: done.sessionId, accountId: done.accountId,
          instructions: COMPACT_INSTRUCTIONS, signal: ctl.signal,
          onUpdate: u => { pushProgress(item, u); },
          onUsage: (point, win) => handleUsage(item, done, point, win),
          onWarn: message => emitWarn(item, message),
        });
        return { pending, finish };
      }
    }
  } catch (error) {
    immediate = { error };
  }
  return finish(immediate);

  function finish(outcome: Completion | null): boolean {
    let result: BackendCompactResult;
    try {
      if (!outcome) return false;
      if ('error' in outcome) {
        if (interrupted(ctl) || ctl.signal.aborted) return false;
        result = { ok: false, detail: errMsg(outcome.error) };
      } else result = outcome.result;
    } finally {
      if (job.gen === item.gen) {
        job.compactRunning = false;
        job.compacting = false;
      }
      if (job.cur === ctl) job.cur = null;
      if (item.live() && progress) item.emit(progress.finish());
    }
    if (interrupted(ctl)) return false;
    return enqueueResume(item, host, result);
  }
}

function enqueueResume(item: UsageHost, host: CompactHost, result: BackendCompactResult): boolean {
  const { job } = item;
  const note = job.compactNote ?? '';
  if (!result.ok) job.compactDisabled = true;
  emitCompact(item, {
    phase: result.ok ? 'compacted' : 'failed',
    ...(result.before !== undefined ? { before: result.before } : {}),
    ...(result.after !== undefined ? { after: result.after } : {}),
    ...(result.detail ? { detail: result.detail } : {}),
  });
  job.queue.unshift({ text: compactResumePrompt(note, result.ok), steer: false, compact: 'resume' });
  emitCompact(item, { phase: 'resumed', detail: result.ok ? '已压缩并续接' : '压缩未完成，带交接笔记续接' });
  host.persistence.schedulePersist(false);
  return true;
}
