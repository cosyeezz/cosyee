import { createHash } from 'node:crypto';
import type { Coordinator } from '../types.js';

/** 同一运行可以同时发提醒、结果和停止通知，不能只用运行编号。 */
export function noticeId(key: string) {
  const hex = createHash('sha256').update(`notice:${key}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function notifySession(coordinator: Pick<Coordinator, 'run'>, sessionId: string, text: string,
  key: string, reason: 'restart' | 'notification', fallbackCwd?: string): Promise<boolean> {
  const result = await coordinator.run({ type: 'send', sessionId, fallbackCwd,
    message: { messageId: noticeId(key), text, mode: 'next', source: 'system', external: true },
  }, { by: 'system', reason });
  return result.status === 'done' && !!result.accepted;
}
