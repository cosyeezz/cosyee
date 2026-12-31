import type { QueueItem, Turn } from '@cosyee/shared';
import { makeTurn } from '../core/reducer/core';

export interface StartingSend { id: string; text: string; at: number }

/** 只投影到会话流，不写入历史、回退列表或 reducer 的执行簿。 */
export function projectStartingSend(turns: Turn[], queue: QueueItem[] | undefined, send: StartingSend | undefined, offset = 0) {
  if (!send) return { turns, queue, starting: false };
  const item = queue?.find(q => q.id === send.id);
  if (item?.held) return { turns, queue, starting: false };
  const visible = item ? queue?.filter(q => q !== item) : queue;
  if (turns.some(t => t.userId === send.id)) return { turns, queue: visible, starting: false };
  const turn = makeTurn(offset + turns.length, send.text, send.at, { userId: send.id });
  return { turns: [...turns, turn], queue: visible, starting: true };
}
