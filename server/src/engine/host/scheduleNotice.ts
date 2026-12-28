import { noticeId, notifySession } from '../../session/coordinator/notice.js';
import type { Coordinator } from '../../session/types.js';
import type { NoticeSender } from '../../scheduler/notify.js';
import type { LocalDualRuntime } from './localTypes.js';

/** 先按持久归属分流。自动化已接受但回包失败时不得再向 Manager 投递。 */
export function scheduleNotice(local: () => Pick<LocalDualRuntime, 'store' | 'registry'>, main: Pick<Coordinator, 'run'>): NoticeSender {
  return {
    async sendNotice(sessionId, text, key) {
      try {
        const { store, registry } = local();
        const row = store.get(sessionId);
        if (!row || row.kind === 'chat') return await notifySession(main, sessionId, text, key, 'notification');
        if (row.kind !== 'automation') return false;
        const session = await registry.session(sessionId);
        if ((await session.info()).kind !== 'automation') return false;
        await session.send({ messageId: noticeId(key), source: 'system', mode: 'queue', content: [{ type: 'text', text }] });
        return true;
      } catch { return false; }
    },
  };
}
