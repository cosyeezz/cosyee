import { turnHasMessage } from '@cosyee/shared';
import { raceAbort, trackCleanup } from '../../engine/runtime/cancellation.js';
import { withOpenSignal } from '../../engine/runtime/openSignal.js';
import type { HostSessions } from '../types.js';
import { EngineFault, fault, type EngineRegistry, type EngineSession } from '../../engine/contract.js';
import {
  appendReadOnlyNote, checkBinding, configure, openSession, READ_ONLY_PROMPT, restoreReadOnlyOnFailure,
  restrictedResources, resumeSession, WRITABLE_RELEASE_PROMPT, type ReadOnlySendState,
} from '../../engine/consumers/session.js';
import { observeTurn, type StopEvidence, type TurnOptions } from '../../engine/consumers/turn.js';

function unconfirmed(state: ReadOnlySendState, error: unknown) {
  return state === 'sent' || (state === 'sending' && error instanceof EngineFault &&
    ['TRANSPORT_LOST', 'TIMEOUT', 'CANCELLED', 'SESSION_CLOSED'].includes(error.code));
}

export function hostSessions(registry: EngineRegistry, observer: TurnOptions = {}): Pick<HostSessions, 'run' | 'tell'> {
  return {
    run: (spec, text, options) => execute(registry, observer, spec, text, options),
    async tell(sessionId, text, messageId) {
      const session = await registry.session(sessionId);
      if ((await session.info()).kind !== 'automation') throw fault('CONFLICT', '不是自动化会话');
      const result = await session.send({ messageId, source: 'system', mode: 'queue', content: [{ type: 'text', text }] });
      return { messageId, duplicate: result.state === 'duplicate' };
    },
  };
}

async function execute(registry: EngineRegistry, observer: TurnOptions,
  ...[payload, basePrompt, options]: Parameters<HostSessions['run']>
): ReturnType<HostSessions['run']> {
  const { messageId: id, signal = new AbortController().signal, trigger } = options;
  const reuse = payload.sessionId;
  const target = payload.account;
  const nextReadOnly = !!payload.policy.readOnly;
  const task = 'kind' in payload ? payload : undefined;
  const resources = restrictedResources(undefined, nextReadOnly, undefined, undefined, !!reuse);
  const settings = { model: payload.model || undefined, effort: payload.effort, resources };
  let sessionId = reuse;
  let session: EngineSession | undefined;
  let prevReadOnly: boolean | undefined;
  let readOnlyChanged = false;
  let turnStarted = false;
  let sendState: ReadOnlySendState = 'not-sent';
  let stopEvidence: StopEvidence | undefined;
  try {
    signal.throwIfAborted();
    const opening = withOpenSignal(signal, () => reuse
      ? resumeSession(registry, reuse, target, 'automation')
      : openSession(registry, {
          ...target, ...settings, cwd: payload.cwd, title: task?.title,
        }, 'automation'));
    const cleanup = (bound: EngineSession) => reuse ? bound.close() : removeCancelledSession(bound);
    const binding = await raceAbort(opening, signal, () => signal.reason, () => {
      trackCleanup(registry, opening.then(({ session }) => cleanup(session)));
    });
    session = binding.session;
    const { info } = binding;
    if (signal.aborted) {
      // 调度器取消后会忽略 onSession，只删除本次新建且尚未投递的空会话。
      trackCleanup(registry, cleanup(session));
      signal.throwIfAborted();
    }
    const wasReadOnly = reuse ? info.resources?.readOnly === true : false;
    prevReadOnly = reuse ? info.resources?.readOnly : undefined;
    if (reuse) {
      checkBinding(info, { accountId: task?.boundAccount });
      if (info.cwd !== payload.cwd) throw fault('CONFLICT', '复用会话与任务的工作目录不一致');
      const patch = {
        ...(settings.model && settings.model !== info.model ? { model: settings.model } : {}),
        ...(settings.effort && settings.effort !== info.effort ? { effort: settings.effort } : {}),
        ...(resources ? { resources } : {}),
      };
      // 标记写入后仍可能因取消或其他字段报错而退出，先记下再配置，失败时才能还原。
      readOnlyChanged = (prevReadOnly === true) !== nextReadOnly;
      if (Object.keys(patch).length) {
        await configure(session, patch);
        signal.throwIfAborted();
        binding.info = await session.info();
      }
    } else {
      readOnlyChanged = nextReadOnly;
    }
    sessionId = session.sessionId;
    await options.onSession?.(sessionId, info.account.accountId);
    const prompt = nextReadOnly
      ? appendReadOnlyNote(basePrompt, READ_ONLY_PROMPT)
      : wasReadOnly
        ? appendReadOnlyNote(basePrompt, WRITABLE_RELEASE_PROMPT)
        : basePrompt;
    const end = await observeTurn(binding, id, () => binding.session.send({
      messageId: id, mode: 'queue', source: 'system', content: [{ type: 'text', text: prompt }],
      meta: task && trigger.by === 'schedule' ? { runId: id, taskName: task.title, number: task.number } : undefined,
    }), {
      ...observer, signal,
      onSendState: (state) => { sendState = state; },
      onStopEvidence: (evidence) => {
        stopEvidence = evidence;
        observer.onStopEvidence?.(evidence);
      },
      onEvent: (event) => {
        if (event.kind === 'turn.start' || (event.kind === 'snapshot' && turnHasMessage(event.data.state.turn, id))) turnStarted = true;
        observer.onEvent?.(event);
      },
    });
    const lastText = end.text;
    if (end.outcome === 'ok') return { sessionId, result: { status: 'success', lastText } };
    if (end.outcome === 'interrupted') return { sessionId, result: { status: 'cancelled', lastText } };
    return { sessionId, result: { status: 'failed', lastText, error: end.error?.message ?? lastText ?? '任务被中断' } };
  } catch (error) {
    await restoreReadOnlyOnFailure({
      session, prevReadOnly, nextReadOnly, readOnlyChanged, turnStarted,
      messageId: id, sendState, stopEvidence, aborted: signal.aborted, error,
    });
    if (signal.aborted) return { sessionId, result: { status: 'cancelled' } };
    return { sessionId, result: unconfirmed(sendState, error)
      ? { status: 'unknown', error: '无法确认任务消息是否已送达，未自动补发，请到原会话核对' }
      : { status: 'failed', error: error instanceof EngineFault ? error.message : '自动化执行失败' } };
  }
}

async function removeCancelledSession(session: EngineSession) {
  function warn(action: string, error: unknown) {
    try {
      console.warn(`[automation] 取消后${action}新会话失败 (${session.sessionId.slice(0, 8)})`,
        error instanceof Error ? error.message : error);
    } catch { /* 告警失败不能阻止兜底关闭或掩盖取消原因 */ }
  }
  try {
    await session.remove();
    return;
  } catch (error) {
    warn('删除', error);
  }
  try {
    await session.close();
  } catch (error) {
    warn('关闭', error);
  }
}
