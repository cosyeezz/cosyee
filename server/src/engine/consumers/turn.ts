import { consumedSteerId, turnHasMessage } from '@cosyee/shared';
import type { EngineEvent, EngineMessage, EngineTurnEnd, EventCursor, SendResult } from '@cosyee/shared';
import { fault, type EngineSession } from '../contract.js';
import type { Binding } from './session.js';

export type StopEvidence = NonNullable<import('@cosyee/shared').DelegateJobInfo['stopEvidence']>;
export interface TurnOptions {
  onStopEvidence?: (value: StopEvidence) => void;
  signal?: AbortSignal;
  onEvent?: (event: EngineEvent) => void;
  /** session.send 即将执行或已完成时的通知，用于区分发送前失败、发送抛错与已投递。 */
  onSendState?: (state: 'sending' | 'sent') => void;
  /** 中断时是否走急停宽限（仅对支持该属性的引擎生效）。 */
  fastCancel?: boolean | (() => boolean);
}

export type TurnResult = EngineTurnEnd & { turnId: string };

/** 不能用无条件 interrupt，出队和中断之间可能已经轮到下一条。 */
async function requestStop(session: EngineSession, id: string, fastCancel?: boolean) {
  if (await session.unqueue(id)) return 'withdrawn';
  const { turn } = session.state();
  if (!turn || !turnHasMessage(turn, id)) return false;
  return session.interrupt({ turnId: turn.turnId, ...(fastCancel ? { fastCancel: true } : {}) });
}

export async function stopMessage(session: EngineSession, messageId: string): Promise<import('../../session/types.js').StopDisposition> {
  const action = await requestStop(session, messageId);
  if (action === 'withdrawn') return 'unqueued';
  if (action) return 'interrupted';
  const { lastTurn, turn } = session.state();
  if (turnHasMessage(lastTurn, messageId)) return 'ended';
  return turn && !turnHasMessage(turn, messageId) ? 'other-turn' : 'unknown';
}

export async function cancelMessage(session: EngineSession, messageId: string) {
  const action = await stopMessage(session, messageId);
  return action === 'unqueued' || action === 'interrupted';
}

async function stopTracked(session: EngineSession, id: string, track: boolean, fastCancel?: boolean): Promise<StopEvidence> {
  const action = await requestStop(session, id, fastCancel);
  if (action === 'withdrawn') return action;
  const result = stoppedOutcome(session, id);
  if (!track || !action || result !== 'unknown') return result;
  // 控制应答可能先于终态。用新快照补订阅间隙，只等原消息，不重发控制。
  let target: string | undefined;
  for await (const event of session.events(undefined, { signal: AbortSignal.timeout(1500) })) {
    if (event.kind === 'closed') break;
    if (event.kind === 'snapshot') {
      const { lastTurn, turn } = event.data.state;
      if (lastTurn && turnHasMessage(lastTurn, id)) return outcomeEvidence(lastTurn.outcome);
      if (!turn || !turnHasMessage(turn, id)) break;
      target = turn.turnId;
    }
    if (event.kind === 'turn.end' && target && event.turnId === target) {
      return outcomeEvidence(event.data.outcome);
    }
  }
  return 'unknown';
}

function stoppedOutcome(session: EngineSession, id: string): StopEvidence {
  const last = session.state().lastTurn;
  if (!last || !turnHasMessage(last, id)) return 'unknown';
  return outcomeEvidence(last.outcome);
}

function outcomeEvidence(outcome: EngineTurnEnd['outcome']): StopEvidence {
  switch (outcome) {
    case 'interrupted': return 'interrupted';
    case 'ok': return 'completed';
    case 'error': return 'failed';
    default: return 'unknown';
  }
}

/** 先记发送前的水位，短回合可能在 send 返回前已经结束。只认消息所属回合的 turn.end。 */
export async function runTurn(
  binding: Binding, message: EngineMessage, options: TurnOptions = {},
): Promise<TurnResult> {
  return observeTurn(binding, message.messageId, () => binding.session.send(message), options);
}

/** 在受理前挂上取消监听；实际等待只读取受理凭据，不再发送。 */
export async function observeTurn(
  binding: Binding, id: string, accept: () => Promise<SendResult>,
  { signal, onEvent, onStopEvidence, onSendState, fastCancel }: TurnOptions = {},
): Promise<TurnResult> {
  signal?.throwIfAborted();
  const { session } = binding;
  let pending: Promise<StopEvidence> | undefined;
  const abort = () => {
    if (pending) return;
    const fast = typeof fastCancel === 'function' ? fastCancel() : Boolean(fastCancel);
    pending = stopTracked(session, id, !!onStopEvidence, fast).catch(() => 'unknown' as const);
    onStopEvidence?.('pending');
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    onSendState?.('sending');
    const sent = await accept();
    onSendState?.('sent');
    return await waitForTurn(binding, id, sent, { signal, onEvent });
  } catch (error) {
    if (signal?.aborted) {
      abort();
      let observed = await pending!;
      if (observed === 'unknown') {
        try { observed = stoppedOutcome(session, id); } catch { /* released */ }
      }
      onStopEvidence?.(observed);
      signal.throwIfAborted();
    }
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

export async function waitForTurn(
  { session, info }: Binding, id: string, sent: SendResult, { signal, onEvent }: Pick<TurnOptions, 'signal' | 'onEvent'> = {},
): Promise<TurnResult> {
    const after: EventCursor | undefined = sent.state === 'duplicate'
      ? undefined : { epoch: info.epoch, seq: info.lastSeq };
    let turnId = sent.turnId;
    signal?.throwIfAborted();
    for await (const e of session.events(after, { signal })) {
      signal?.throwIfAborted();
      if (e.kind === 'snapshot') {
        const { turn, lastTurn, queue } = e.data.state;
        if (lastTurn && turnHasMessage(lastTurn, id)) return lastTurn;
        if (turn && turnHasMessage(turn, id)) {
          turnId = turn.turnId;
          onEvent?.(e);
          continue;
        }
        if (queue.some((m) => m.messageId === id)) continue;
        // 过期游标或重复投递，不能把别人的最后一轮当作结果，也不再次发送。
        const page = await session.history({ locate: id });
        const ended = page.turns?.find((t) => turnHasMessage(t, id));
        if (ended?.outcome) return { ...ended, outcome: ended.outcome };
        throw fault('TRANSPORT_LOST', '无法确认这条消息的回合结果', { retryable: true });
      }
      if (e.kind === 'closed') throw fault('SESSION_CLOSED', e.data.error?.message ?? '回合结束前会话已关闭');
      if (e.kind === 'turn.start' && turnHasMessage(e.data, id)) turnId = e.turnId;
      if (!turnId && e.kind === 'message' && consumedSteerId(e.data) === id) turnId = e.turnId;
      if (!turnId || e.turnId !== turnId) continue;
      onEvent?.(e);
      if (e.kind === 'turn.end') return { turnId, ...e.data };
    }
    signal?.throwIfAborted();
    throw fault('TRANSPORT_LOST', '回合结束前事件流断开', { retryable: true });
}

/** 只提取顶层回答，思考、工具结果和子代理文本不能混进翻译结果。 */
export function assistantText(frame: unknown): { text: string; delta: boolean } | undefined {
  if (!frame || typeof frame !== 'object') return;
  const f = frame as {
    type?: string; parent_tool_use_id?: string;
    event?: { type?: string; delta?: { type?: string; text?: string } };
    message?: { content?: { type?: string; text?: string }[] };
  };
  if (f.parent_tool_use_id) return;
  if (f.type === 'stream_event' && f.event?.type === 'content_block_delta'
    && f.event.delta?.type === 'text_delta' && typeof f.event.delta.text === 'string') {
    return { text: f.event.delta.text, delta: true };
  }
  if (f.type === 'assistant' && Array.isArray(f.message?.content)) {
    const text = f.message.content.filter((b) => b?.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text).join('');
    if (text) return { text, delta: false };
  }
}
