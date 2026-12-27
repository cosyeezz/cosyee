import { applyEngineEvent, createEngineSessionState, type EngineEvent } from '@cosyee/shared';
import { SessionCards } from '../consumers/cards.js';
import type { Session } from './session.js';

// 从订阅独立还原卡片，不能用 session.state() 代替，否则看不出缺帧或乱序。
export function observeCards(session: Session, observed?: EngineEvent[], onError?: (error: unknown) => void) {
  const controller = new AbortController();
  const cards = new SessionCards(session, () => {}, { onError });
  let state = createEngineSessionState();
  const reader = (async () => {
    for await (const event of session.events(undefined, { signal: controller.signal })) {
      state = applyEngineEvent(state, event);
      if (event.kind === 'snapshot' || event.kind === 'request' || event.kind === 'request.closed') {
        cards.sync(state.requests);
      }
      observed?.push(event);
    }
  })().catch(onError);
  return {
    session, cards, get state() { return state; }, send: session.send.bind(session),
    async dispose() {
      controller.abort();
      try { await reader; } finally { cards.cancel(); }
    },
  };
}
