import { describe, expect, it, vi } from 'vitest';
import { createMockFixture } from '../testing/mock-engine.js';
import { runEngineConformance } from './suite.js';

runEngineConformance('模拟引擎', createMockFixture);
runEngineConformance('模拟引擎（仅必备能力）', () => createMockFixture({ caps: [] }));

describe('模拟引擎边界', () => {
  it('环形缓冲只淘汰最旧事件，水位越界回退到有截断标记的快照', async () => {
    const f = createMockFixture({ eventLimit: 3 });
    try {
      const s = await (await f.registry.get(f.type)).open({ cwd: f.cwd });
      await f.script([
        ...Array.from({ length: 5 }, (_, i) => ({ kind: 'text' as const, text: String(i) })),
        { kind: 'gate', id: 'hold' },
      ]);
      await s.send({ messageId: 'm', content: [{ type: 'text', text: '开始' }] });
      const { epoch, lastSeq } = await s.info();
      const expired = s.events({ epoch, seq: lastSeq - 4 })[Symbol.asyncIterator]();
      expect((await expired.next()).value).toMatchObject({
        kind: 'snapshot', seq: lastSeq, data: { truncated: true, turnMessages: [
          { message: { content: [{ text: '2' }] } },
          { message: { content: [{ text: '3' }] } },
          { message: { content: [{ text: '4' }] } },
        ] },
      });
      await expired.return?.();
      const oldest = s.events({ epoch, seq: lastSeq - 3 })[Symbol.asyncIterator]();
      for (let i = lastSeq - 2; i <= lastSeq; i++) {
        expect((await oldest.next()).value).toMatchObject({ kind: 'message', seq: i });
      }
      await oldest.return?.();
    } finally {
      await f.dispose();
    }
  });

  it('注销期间全部会话收尾前，监听者仍可读已关闭会话的镜像', async () => {
    const f = createMockFixture();
    try {
      const engine = await f.registry.get(f.type);
      const sessions = [await engine.open({ cwd: f.cwd }), await engine.open({ cwd: f.cwd })];
      for (const s of sessions) await s.warm();
      const closed: string[] = [];
      const unwatch = f.registry.watch((change) => {
        if (change.kind !== 'session' || change.info.status !== 'exited') return;
        closed.push(change.info.sessionId);
        for (const s of sessions) {
          if (closed.includes(s.sessionId)) expect(s.state().status).toBe('exited');
        }
      });
      await f.disposeEngine();
      unwatch();
      expect(closed.sort()).toEqual(sessions.map((s) => s.sessionId).sort());
      for (const s of sessions) expect(() => s.state()).toThrow(expect.objectContaining({ code: 'SESSION_CLOSED' }));
    } finally {
      await f.dispose();
    }
  });

  it.each(['registry.dispose', 'unregister'])('drain 等待 gate，%s 唤醒订阅且不遗留定时器', async (owner) => {
    vi.useFakeTimers();
    const f = createMockFixture();
    try {
      const s = await (await f.registry.get(f.type)).open({ cwd: f.cwd });
      await f.script([{ kind: 'gate', id: 'hold' }]);
      await s.send({ messageId: 'm', content: [{ type: 'text', text: '开始' }] });
      const closing = s.close({ drain: true });
      await f.release('hold');
      await closing;
      expect(s.state()).toMatchObject({ status: 'exited', lastTurn: { outcome: 'ok' } });
      const { epoch, lastSeq } = await s.info();
      const controller = new AbortController();
      const cursor = { epoch, seq: lastSeq };
      const cancelled = s.events(cursor, { signal: controller.signal })[Symbol.asyncIterator]().next();
      controller.abort();
      expect((await cancelled).done).toBe(true);
      const pending = s.events(cursor)[Symbol.asyncIterator]().next();
      const active = await (await f.registry.get(f.type)).open({ cwd: f.cwd });
      await f.script([{ kind: 'gate', id: 'blocked' }]);
      await active.send({ messageId: 'other', content: [{ type: 'text', text: '暂停' }] });
      if (owner === 'unregister') await f.disposeEngine();
      else await f.registry.dispose();
      expect((await pending).done).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await f.dispose();
      vi.useRealTimers();
    }
  });
});
