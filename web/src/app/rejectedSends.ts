import type { ServerMsg, SessionConfig } from '@cosyee/shared';

interface Entry {
  sessionId: string;
  id: string;
  /** 输入框里的可编辑原文，不是改写后发给引擎的正文 */
  text: string;
  cwd: string;
  account?: string;
  config?: SessionConfig;
}

const keyOf = (sessionId: string, id: string) => sessionId + '\0' + id;

/** 只保留未确认的发送。断线和执行失败都不能作为拒发，否则用户可能重复发送。 */
export function createRejectedSends() {
  const pending = new Map<string, Entry>();
  return {
    record(entry: Entry): void {
      if (entry.text.trim()) pending.set(keyOf(entry.sessionId, entry.id), entry);
    },
    handle(m: ServerMsg): Entry | undefined {
      if (!pending.size) return;
      if (m.t === 'send.rejected' || m.t === 'send.settled' || (m.t === 'queue.cancelled' && m.ok)) {
        const key = keyOf(m.sessionId, m.id);
        const entry = pending.get(key);
        pending.delete(key);
        return m.t === 'send.rejected' ? entry : undefined;
      }
      if (m.t === 'event' || m.t === 'replay') {
        for (const event of m.t === 'event' ? [m.e] : m.events) {
          const v = event as { type?: unknown; id?: unknown } | null;
          if (v?.type === 'cosyee_user' && typeof v.id === 'string') pending.delete(keyOf(m.sessionId, v.id));
        }
      }
    },
    disconnect(queued: ReadonlySet<string>) {
      for (const [key, entry] of pending) if (!queued.has(entry.id)) pending.delete(key);
    },
    forget(ids: ReadonlySet<string>) {
      for (const [key, entry] of pending) if (ids.has(entry.sessionId)) pending.delete(key);
    },
    get size() { return pending.size; },
  };
}
