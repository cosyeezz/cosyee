import { randomUUID } from 'node:crypto';
import type { NoticeSender } from '../../scheduler/notify.js';
import type { LocalDualRuntime } from './localTypes.js';

/** 先按持久归属分流。自动化已接受但回包失败时不得再向 Manager 投递。 */
export function scheduleNotice(local: () => Pick<LocalDualRuntime, 'store' | 'registry'>, main: NoticeSender): NoticeSender {
  return {
    async sendNotice(sessionId, text, fallbackCwd) {
      try {
        const { store, registry } = local();
        const row = store.get(sessionId);
        if (!row || row.kind === 'chat') return await main.sendNotice(sessionId, text, fallbackCwd);
        if (row.kind !== 'automation') return false;
        const session = await registry.session(sessionId);
        if ((await session.info()).kind !== 'automation') return false;
        await session.send({ messageId: randomUUID(), source: 'system', mode: 'queue', content: [{ type: 'text', text }] });
        return true;
      } catch { return false; }
    },
  };
}
