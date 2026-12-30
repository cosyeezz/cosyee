import { consumedSteerId, turnHasMessage } from '@cosyee/shared';
import type { EngineEvent, EngineMessage, EngineTurnEnd, EventCursor, SendResult } from '@cosyee/shared';
import { fault, type EngineSession } from '../contract.js';
import type { Binding } from './session.js';

export type StopEvidence = NonNullable<import('@cosyee/shared').DelegateJobInfo['stopEvidence']>;
export interface TurnOptions {
  /** 引擎回合状态或撤队结果；interrupted 也可能来自 finishExit，不是驱动 ACK。 */
  onStopEvidence?: (value: StopEvidence) => void;
  signal?: AbortSignal;
  /** 仅隔离单轮启用：取消后沿原游标读到本轮终态，不再推送正文。 */
  drainUsage?: boolean;
  /** 原回合结束后启动隔离会话关闭，原订阅继续排空到 closed。 */
  closeAfterTurn?: () => Promise<void>;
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

/** 只结束本地等待；不把中止等待当成底层调用已撤销。 */
export function waitOrAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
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
  options: TurnOptions = {},
): Promise<TurnResult> {
  const { session, info } = binding;
  const { signal, onStopEvidence, onSendState, fastCancel } = options;
  const drain = options.drainUsage && signal ? new AbortController() : undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sent = false;
  let runningTurn: string | undefined;
  let interrupting = false;
  let observing = true;
  let receipt: Awaited<ReturnType<EngineSession['send']>> | undefined;
  let evidence: StopEvidence = 'unknown';
  let ended: TurnResult | undefined;
  signal?.throwIfAborted();
  let pending: Promise<StopEvidence> | undefined;
  const accepted = () => {
    if (sent) return;
    sent = true;
    onSendState?.('sent');
  };
  // prompt 可能等 interrupt 才返回。匹配到本轮后走 prompting 控制通道，不排在 send 后面。
  const started = (turnId: string) => {
    runningTurn = turnId;
    accepted();
    if (!signal?.aborted || interrupting || ended || drain?.signal.aborted) return;
    interrupting = true;
    const fast = typeof fastCancel === 'function' ? fastCancel() : Boolean(fastCancel);
    void session.interrupt({ turnId, ...(fast ? { fastCancel: true } : {}) }).catch(() => {});
  };
  const stopReceived = () => {
    if (!receipt || ended || interrupting) return;
    if (runningTurn) return started(runningTurn);
    if (receipt.turnId && receipt.state === 'started') return started(receipt.turnId);
    // 撤队失败可能已转为运行，仍由原游标的 start/snapshot 按消息号中断。
    void session.unqueue(id).then(withdrawn => {
      if (withdrawn && observing && !ended) {
        evidence = 'withdrawn';
        drain!.abort();
      }
    }, () => { /* 控制失败仍可从原流查证自然完成 */ });
  };
  const abort = () => {
    if (drain) {
      timer ??= setTimeout(() => drain.abort(), 1500);
      onStopEvidence?.('pending');
      stopReceived();
      return;
    }
    if (pending) return;
    const fast = typeof fastCancel === 'function' ? fastCancel() : Boolean(fastCancel);
    pending = stopTracked(session, id, !!onStopEvidence, fast).catch(() => 'unknown' as const);
    onStopEvidence?.('pending');
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    onSendState?.('sending');
    signal?.throwIfAborted();
    const sending = accept();
    if (drain && signal) {
      // 取消只切换到排空，不放弃在途发送。迟到回执和原流共用一次受理通知与中断。
      const received = sending.then(result => {
        if (!observing || drain.signal.aborted) return;
        receipt = result;
        const cancelled = signal.aborted;
        accepted();
        if (cancelled) stopReceived();
      });
      try { await waitOrAbort(received, signal); }
      catch (error) { if (!signal.aborted) throw error; }
    } else {
      receipt = await sending;
      accepted();
    }
    const close = options.closeAfterTurn;
    const drainEnd = drain && close ? (end: TurnResult) => {
      ended = end;
      accepted();
      evidence = outcomeEvidence(end.outcome);
      timer ??= setTimeout(() => drain.abort(), 1500);
      // close 的原始拒绝仍由 runner.stop 等待。不能在这里等 close 再读事件。
      void close().catch(() => drain.abort());
    } : undefined;
    const end = await observeAccepted({ session, info }, id, receipt, drain?.signal ?? signal, options.onEvent,
      drain && signal, drainEnd, drain ? started : undefined);
    if (drain) {
      accepted();
      evidence = outcomeEvidence(end.outcome);
      signal?.throwIfAborted();
    }
    return end;
  } catch (error) {
    if (signal?.aborted) {
      if (drain) {
        if (evidence === 'unknown') {
          try { evidence = stoppedOutcome(session, id); } catch { /* released */ }
        }
        onStopEvidence?.(evidence);
        signal.throwIfAborted();
      }
      abort();
      let observed = await pending!;
      if (observed === 'unknown') {
        try { observed = stoppedOutcome(session, id); } catch { /* released */ }
      }
      onStopEvidence?.(observed);
      signal.throwIfAborted();
    }
    if (ended && drain?.signal.aborted) return ended;
    throw error;
  } finally {
    observing = false;
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export function waitForTurn(binding: Binding, id: string, sent: SendResult, { signal, onEvent }: Pick<TurnOptions, 'signal' | 'onEvent'> = {}) {
  return observeAccepted(binding, id, sent, signal, onEvent);
}

async function observeAccepted(
  { session, info }: Binding, id: string, sent: Awaited<ReturnType<EngineSession['send']>> | undefined,
  signal: AbortSignal | undefined, onEvent: TurnOptions['onEvent'], cancelled?: AbortSignal,
  drainEnd?: (end: TurnResult) => void, started?: (turnId: string) => void,
): Promise<TurnResult> {
  const after: EventCursor | undefined = sent?.state === 'duplicate'
    ? undefined : { epoch: info.epoch, seq: info.lastSeq };
  let turnId = sent?.turnId;
  let terminal: TurnResult | undefined;
  signal?.throwIfAborted();
  for await (const e of session.events(after, { signal })) {
    if (terminal) {
      if (e.kind === 'closed') break;
      if (e.kind === 'usage' && e.turnId === terminal.turnId) onEvent?.(e);
      continue;
    }
    signal?.throwIfAborted();
    if (e.kind === 'snapshot') {
      const { turn, lastTurn, queue } = e.data.state;
      if (turnHasMessage(lastTurn, id)) {
        if (!drainEnd) return lastTurn!;
        terminal = lastTurn!;
        drainEnd(terminal);
        continue;
      }
      if (turnHasMessage(turn, id)) {
        turnId = turn!.turnId;
        started?.(turnId);
        if (!cancelled?.aborted) onEvent?.(e);
        continue;
      }
      if (!sent || queue.some((m) => m.messageId === id)) continue;
      // 过期游标或重复投递，不能把别人的最后一轮当作结果，也不再次发送。
      cancelled?.throwIfAborted();
      const history = session.history({ locate: id });
      const page = cancelled ? await waitOrAbort(history, cancelled) : await history;
      const ended = page.turns?.find((t) => turnHasMessage(t, id));
      if (ended?.outcome) {
        terminal = { ...ended, outcome: ended.outcome };
        if (!drainEnd) return terminal;
        drainEnd(terminal);
        continue;
      }
      throw fault('TRANSPORT_LOST', '无法确认这条消息的回合结果', { retryable: true });
    }
    if (e.kind === 'closed') throw fault('SESSION_CLOSED', e.data.error?.message ?? '回合结束前会话已关闭');
    if (e.kind === 'turn.start' && turnHasMessage(e.data, id)) {
      turnId = e.data.turnId;
      started?.(turnId);
    }
    if (!turnId && e.kind === 'message' && consumedSteerId(e.data) === id) {
      turnId = e.turnId;
      if (turnId) started?.(turnId);
    }
    if (!turnId || e.turnId !== turnId) continue;
    if (!cancelled?.aborted || e.kind === 'usage') onEvent?.(e);
    if (e.kind === 'turn.end') {
      terminal = { turnId, ...e.data };
      if (!drainEnd) return terminal;
      drainEnd(terminal);
    }
  }
  if (terminal) return terminal;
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
