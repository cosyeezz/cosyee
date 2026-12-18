import type { EngineEvent, EngineMessage, EngineTurn, EngineTurnEnd, EventCursor } from '@cosyee/shared';
import { fault, type EngineSession } from '../contract.js';
import type { Binding } from './session.js';

export interface TurnOptions {
  signal?: AbortSignal;
  onEvent?: (event: EngineEvent) => void;
}

export type TurnResult = EngineTurnEnd & { turnId: string };

/** 不能用无条件 interrupt，出队和中断之间可能已经轮到下一条。 */
export async function cancelMessage(session: EngineSession, messageId: string) {
  if (await session.unqueue(messageId)) return true;
  const { turn } = session.state();
  if (!turn?.messageIds.includes(messageId)) return false;
  return session.interrupt({ turnId: turn.turnId });
}

function matches(turn: EngineTurn | null, id: string) {
  return turn?.messageIds.includes(id) === true;
}

/** 先记发送前的水位，短回合可能在 send 返回前已经结束。只认消息所属回合的 turn.end。 */
export async function runTurn(
  { session, info }: Binding, message: EngineMessage, { signal, onEvent }: TurnOptions = {},
): Promise<TurnResult> {
  signal?.throwIfAborted();
  const id = message.messageId;
  const sent = await session.send(message);
  const after: EventCursor | undefined = sent.state === 'duplicate'
    ? undefined : { epoch: info.epoch, seq: info.lastSeq };
  let turnId = sent.turnId;
  try {
    signal?.throwIfAborted();
    for await (const e of session.events(after, { signal })) {
      signal?.throwIfAborted();
      if (e.kind === 'snapshot') {
        const { turn, lastTurn, queue } = e.data.state;
        if (matches(lastTurn, id)) return lastTurn!;
        if (matches(turn, id)) {
          turnId = turn!.turnId;
          onEvent?.(e);
          continue;
        }
        if (queue.some((m) => m.messageId === id)) continue;
        // 过期游标或重复投递，不能把别人的最后一轮当作结果，也不再次发送。
        const page = await session.history({ locate: id });
        const ended = page.turns?.find((t) => matches(t, id));
        if (ended?.outcome) return { ...ended, outcome: ended.outcome };
        throw fault('TRANSPORT_LOST', '无法确认这条消息的回合结果', { retryable: true });
      }
      if (e.kind === 'closed') throw fault('SESSION_CLOSED', e.data.error?.message ?? '回合结束前会话已关闭');
      if (e.kind === 'turn.start' && matches(e.data, id)) turnId = e.turnId;
      if (!turnId || e.turnId !== turnId) continue;
      onEvent?.(e);
      if (e.kind === 'turn.end') return { turnId, ...e.data };
    }
    signal?.throwIfAborted();
    throw fault('TRANSPORT_LOST', '回合结束前事件流断开', { retryable: true });
  } catch (error) {
    if (signal?.aborted) {
      await cancelMessage(session, id).catch(() => {});
      signal.throwIfAborted();
    }
    throw error;
  }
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
