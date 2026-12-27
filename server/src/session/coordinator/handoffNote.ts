import type { TurnEndInfo } from '../../claude/runnerTypes.js';
import type { HandoffRecord, HandoffStore } from './handoffStore.js';

type Turn = Pick<TurnEndInfo, 'ok' | 'interrupted' | 'turnEvents' | 'text'>;

/** 调用方先核对整理轮身份；版本不符时不能再投递。 */
export function saveHandoffNote(store: HandoffStore, writing: HandoffRecord, turn: TurnEndInfo,
  target: NonNullable<HandoffRecord['target']>, notifications: NonNullable<HandoffRecord['notifications']>) {
  const note = handoffNote(turn);
  if (!note.ok) return store.failWriting(writing, note.reason);
  if (!turn.turnId) return store.failWriting(writing, 'error');
  return store.prepare(writing, note.text, target, turn.turnId, notifications);
}

type Note = { ok: true; text: string } | { ok: false; reason: 'empty' | 'interrupted' | 'error' };
type Block = { type?: string; text?: string };
type Frame = {
  type?: string; parent_tool_use_id?: string; isApiErrorMessage?: boolean;
  message?: { id?: string; content?: Block[] };
  event?: { type?: string; message?: { id?: string }; delta?: Block; content_block?: Block };
  assistant_id?: string; assistant_start?: number;
  api_message_id?: string; result?: string; is_error?: boolean; stop_reason?: string;
};

/** 只传整理轮的 message.data 或对应投影行；text 是可选的 turn.end 全文。 */
export function handoffNote(turn: Turn): Note {
  if (turn.interrupted) return { ok: false, reason: 'interrupted' };
  if (!turn.ok) return { ok: false, reason: 'error' };
  let id: string | undefined;
  let body = '', delta = '', result = '';
  const earlier = new Set<string>();
  function remember(text: string) {
    const compact = text.replace(/\s/g, '');
    if (compact) earlier.add(compact);
  }
  let streamId: string | undefined;
  let explicitId = false;
  function select(assistantId?: string, fallback?: string, thinking = false) {
    // Codex、Agy 和无消息编号的 ACP 思考块只有 msg_<UUID> 显示编号。
    if (thinking && !assistantId && (explicitId || /^msg_[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(fallback ?? ''))) return;
    const next = assistantId ?? fallback;
    if (next && next !== id) {
      explicitId = !!assistantId;
      remember(body + delta);
      id = next;
      body = delta = '';
    }
  }
  function reset() {
    remember(body + delta);
    body = delta = result = '';
  }
  for (const value of turn.turnEvents ?? []) {
    const frame = value as Frame | null;
    if (!frame || frame.parent_tool_use_id) continue;
    if (frame.type === 'result') {
      if (frame.stop_reason === 'aborted' || frame.stop_reason === 'cancelled') return { ok: false, reason: 'interrupted' };
      if (frame.is_error) return { ok: false, reason: 'error' };
      if (typeof frame.result === 'string') result = frame.result;
    } else if (frame.type === 'stream_event') {
      const event = frame.event;
      if (event?.type === 'message_start') streamId = event.message?.id;
      if (event?.content_block?.type === 'tool_use') reset();
      if (event?.delta?.type === 'text_delta' && typeof event.delta.text === 'string') {
        select(frame.assistant_id, frame.api_message_id ?? streamId);
        delta += event.delta.text;
      } else if (event?.delta?.type === 'thinking_delta' || event?.content_block?.type === 'thinking') {
        select(frame.assistant_id, frame.api_message_id ?? streamId, true);
      }
    } else if (frame.type === 'assistant' || frame.type === 'user') {
      if (frame.isApiErrorMessage) return { ok: false, reason: 'error' };
      if (!Array.isArray(frame.message?.content)) continue;
      for (const block of frame.message.content) {
        if (block?.type === 'tool_use' || block?.type === 'tool_result') reset();
        if (frame.type !== 'assistant') continue;
        if (block?.type === 'thinking') select(frame.assistant_id, frame.message.id, true);
        if (block?.type !== 'text' || typeof block.text !== 'string') continue;
        select(frame.assistant_id, frame.message.id);
        // 投影块可能横跨原生消息；只结算末条的部分，不能再加流式副本。
        if (frame.assistant_start) remember(block.text.slice(0, frame.assistant_start));
        body += block.text.slice(frame.assistant_start);
        delta = '';
      }
    }
  }
  // 工具结束后有的驱动仍把过程话放进 result 和 turn.end，不能据此复活旧正文。
  let text = body + delta;
  candidates: for (const end of [turn.text, result]) {
    if (!end || end.length <= text.length || !end.startsWith(text)) continue;
    // 有些引擎的轮末全文是多条消息的拼接，即使首字相同也不能替换末条。
    const compact = end.replace(/\s/g, '');
    for (const old of earlier) if (compact.includes(old)) continue candidates;
    text = end;
  }
  return typeof text === 'string' && text.trim() ? { ok: true, text } : { ok: false, reason: 'empty' };
}
