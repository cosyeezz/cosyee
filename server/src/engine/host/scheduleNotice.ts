import { hostSessions } from '../../session/coordinator/hostRun.js';
import { noticeId, notifySession } from '../../session/coordinator/notice.js';
import type { Coordinator } from '../../session/types.js';
import type { NoticeSender } from '../../scheduler/notify.js';
import type { LocalDualRuntime } from './localTypes.js';

/** 先按持久归属分流。自动化已接受但回包失败时不得再向聊天会话投递。 */
export function scheduleNotice(local: () => Pick<LocalDualRuntime, 'store' | 'registry'>, main: Pick<Coordinator, 'run'>): NoticeSender {
  return {
    async sendNotice(sessionId, text, key) {
      try {
        const { store, registry } = local();
        const row = store.get(sessionId);
        if (!row || row.kind === 'chat') return await notifySession(main, sessionId, text, key, 'notification');
        if (row.kind !== 'automation') return false;
        await hostSessions(registry).tell(sessionId, text, noticeId(key));
        return true;
      } catch { return false; }
    },
  };
}
