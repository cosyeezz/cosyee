import type { QueueItem } from '@cosyee/shared';
import type { QueuedMessage, QueueStore } from '../../claude/queueStore.js';
import type { Store } from '../runtime/store.js';

/** The old file is an outbox for host-held messages only. Once the runtime has
 * recorded an input, that row (including any reserved receipt) owns delivery. */
export class ApplicationQueue {
  // A call to MainEngine.send returns before EngineSession.send can journal
  // its input. During that gap cancellation must go through the same owner.
  private readonly transfers = new Map<string, Map<string, object>>();

  constructor(readonly store: Store) {}

  blocked(id: string) {
    return this.store.receipts.hasPending(id);
  }

  owns(id: string, messageId: string) {
    return !!this.transfers.get(id)?.has(messageId) ||
      this.store.seen(id, messageId) || this.store.receipts.protectedId(id, messageId);
  }

  canTransfer(id: string, legacy: QueueStore, expected: QueuedMessage) {
    if (this.owns(id, expected.id) || this.blocked(id)) return false;
    const current = legacy.read(id).find(m => m.id === expected.id);
    return !!current && current.state !== 'started' && current.state === expected.state &&
      current.createdAt === expected.createdAt && current.heldReason === expected.heldReason &&
      current.text === expected.text && current.mode === expected.mode && current.source === expected.source;
  }

  transferring(id: string, messageId: string, owner: object) {
    let messages = this.transfers.get(id);
    if (!messages) this.transfers.set(id, messages = new Map());
    messages.set(messageId, owner);
  }

  release(id: string, owner: object, messageId?: string) {
    const messages = this.transfers.get(id);
    if (!messages) return;
    if (messageId !== undefined) {
      if (messages.get(messageId) === owner) messages.delete(messageId);
    } else {
      for (const [key, sender] of messages) if (sender === owner) messages.delete(key);
    }
    if (!messages.size) this.transfers.delete(id);
  }

  /** 有消息正在交给引擎，或不知道引擎收到没有。只是排着队不算 */
  unsettled(id: string) {
    return this.transfers.has(id) || this.blocked(id);
  }

  outstanding(id: string) {
    return this.hasQueue(id) || this.store.hasAnyInflight(id);
  }

  hasQueue(id: string) {
    return this.transfers.has(id) || this.blocked(id) || this.store.pending(id, true).length > 0 || this.store.hasStaged(id);
  }

  interrupted(id: string): string | undefined {
    if (!this.store.hasAnyInflight(id)) return;
    for (const item of this.store.inflight()) if (item.sessionId === id) return item.turnId;
  }

  pending(id: string): QueueItem[] {
    return this.store.pending(id, true).map(item => ({
      id: item.messageId,
      text: typeof item.meta?.displayText === 'string' ? item.meta.displayText : item.content.map(part =>
        part.type === 'text' ? part.text : part.path ? '@"' + part.path + '"' : '[图片]').join(''),
      mode: item.mode === 'steer' ? 'next' : 'later',
      at: item.at,
      held: item.heldReason,
    }));
  }

  /** Reconcile a crash between the SQLite commit and removal of its old copy.
   * A reserved input must never be removed or resubmitted, even after restart. */
  unclaimed(id: string, legacy: QueueStore, entries: QueuedMessage[]) {
    if (!entries.length) return entries;
    const pending = new Set(this.store.pending(id, true).map(item => item.messageId));
    const confirmed = new Set<string>();
    const fresh = entries.filter(item => {
      if (pending.has(item.id) || this.store.receipts.protectedId(id, item.id)) return false;
      if (!this.store.seen(id, item.id)) return true;
      confirmed.add(item.id);
      return false;
    });
    if (confirmed.size) legacy.removeMany(id, confirmed);
    return fresh;
  }
}
