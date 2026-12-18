// 会话纪要的同步：首载 / 切会话 / 轮结束 / 断线重连时读一次，之后跟随 WebSocket { t: 'decisions' } 的完整快照。
// 写入 core/decisions 的按会话缓存供输入框上方的纪要横条读取；轮开始不拉。
import { useEffect, useRef } from 'react';
import { socket } from '../core/api';
import {
  ensureDecisions, hasDecisions, peekDecisions, refreshDecisions, setActiveDecisionSession, setDecisions,
} from '../core/decisions';
import { scheduleIdle } from '../core/idle';

export function useDecisionsSync(args: {
  boot: boolean;
  /** 当前会话 id（草稿会话为 null） */
  selKey: string | null;
  running: boolean;
  reconnectEpoch: number;
}): void {
  const { boot, selKey, running, reconnectEpoch } = args;
  const prev = useRef<{ selKey: string | null; running: boolean; reconnectEpoch: number; fetched: boolean }>(
    { selKey: null, running: false, reconnectEpoch: 0, fetched: false },
  );

  // 活动指针：给不传 id 的调用方（useDecisions()）读当前会话
  useEffect(() => {
    setActiveDecisionSession(selKey);
  }, [selKey]);

  // 跟随服务端推送：只写已缓存的会话或当前会话，避免把别的会话的推送塞满 LRU
  useEffect(() => {
    return socket.on((m) => {
      if (m.t !== 'decisions') return;
      if (peekDecisions(m.sessionId) === null && m.sessionId !== selKey) return;
      setDecisions(m.sessionId, m.items, m.archived);
    });
  }, [selKey]);

  useEffect(() => {
    if (!selKey) {
      prev.current = { selKey: null, running, reconnectEpoch, fetched: false };
      return;
    }
    if (!boot) return;

    const p = prev.current;
    const sessionChanged = p.selKey !== selKey;
    if (sessionChanged) prev.current = { selKey, running, reconnectEpoch, fetched: false };
    const cur = prev.current;
    const turnEnded = !sessionChanged && p.running && !running;
    const reconnected = !sessionChanged && p.reconnectEpoch !== reconnectEpoch;
    const needInitialFetch = !cur.fetched;

    if (!sessionChanged && !needInitialFetch && !turnEnded && !reconnected) {
      prev.current = { ...cur, running };
      return;
    }
    cur.running = running;
    cur.reconnectEpoch = reconnectEpoch;

    const id = selKey;
    const force = reconnected || turnEnded;
    const delayMs = hasDecisions(id) ? 50 : 150;
    return scheduleIdle(() => {
      prev.current.fetched = true;
      const run = force ? refreshDecisions(id) : ensureDecisions(id);
      run.catch(() => { /* 读不到时横条留空，等下一次推送 */ });
    }, { delayMs, timeoutMs: 1200 });
  }, [boot, selKey, running, reconnectEpoch]);
}
