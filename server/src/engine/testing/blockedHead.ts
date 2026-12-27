import { randomUUID } from 'node:crypto';
import type { EngineQueueItem } from '@cosyee/shared';
import type { Store } from '../runtime/store.js';
import { accountKey } from '../runtime/common.js';

/** 在打开句柄前模拟上一代投递后未开轮。结清此项时，原队列成为生产恢复批次。 */
export function seedBlockedHead(store: Store, id: string) {
  const { account, cwd } = store.get(id)!;
  const head: EngineQueueItem = { messageId: randomUUID(), at: 1, mode: 'queue', content: [{ type: 'text', text: '上轮未确认' }] };
  store.enqueue(id, head, 'head');
  if (!store.receipts.reserve(id, randomUUID(), [head], 'prompt', { binding: JSON.stringify([accountKey(account), cwd]) })) {
    throw new Error('未能建立待结清回执');
  }
  return head.messageId;
}
