import { expect, expectTypeOf, it, vi } from 'vitest';
import type { EngineCompaction, EngineEvent } from '@cosyee/shared';
import { FakeCli } from '../adapters/acp/fake.js';
import type { DriverEvent } from '../contract.js';
import { createHostTestRegistry } from './testing.js';

it('只有私有 compaction 事件顶层允许 operationId', () => {
  type Tagged = Extract<DriverEvent, { kind: 'compaction' }>;
  type WithId<T> = T extends unknown ? 'operationId' extends keyof T ? T : never : never;
  expectTypeOf<WithId<DriverEvent>>().toEqualTypeOf<Tagged>();
  expectTypeOf<Tagged['operationId']>().toEqualTypeOf<string | undefined>();
  expectTypeOf<WithId<EngineCompaction | EngineEvent>>().toBeNever();
});

it('真实 Pi 驱动的标记在运行时止步，实时、重放、快照、状态和历史均不含标记', async () => {
  const f = new FakeCli('pi');
  const registry = createHostTestRegistry([f.adapter], { workRoot: f.root, spawn: f.ctx.spawn, skills: [], mcp: [] });
  try {
    const session = await (await registry.get('pi')).open({ cwd: f.root });
    const { driver } = await registry.placement.driver((await session.info()).account);
    const start = driver.start.bind(driver);
    driver.start = (spec, receive) => start(spec, event => {
      f.events.push(event);
      receive(event);
    });
    const live = await session.start();
    const { epoch, lastSeq: seq } = await session.info();
    const stream = session.events({ epoch, seq })[Symbol.asyncIterator]();
    const running = stream.next();
    await live.compact!({ operationId: 'private-runtime', focus: '重点' });
    expect(f.events.filter(e => e.kind === 'compaction').map(e => e.operationId)).toEqual(['private-runtime', 'private-runtime']);
    const first = (await running).value;
    await stream.return?.(undefined);
    expect(first).toMatchObject({ kind: 'compaction', data: { phase: 'running', trigger: 'manual' } });
    const state = session.state();
    expect(state.compaction?.phase).toBe('done');
    const replay: EngineEvent[] = [];
    const end = (await session.info()).lastSeq;
    for await (const e of session.events({ epoch, seq })) {
      replay.push(e);
      if (e.seq >= end) break;
    }
    expect(replay.filter(e => e.kind === 'compaction').map(e => e.data.phase)).toEqual(['running', 'done']);
    const snapshots = session.events()[Symbol.asyncIterator]();
    const snapshot = (await snapshots.next()).value;
    await snapshots.return?.(undefined);
    expect(snapshot).toMatchObject({ kind: 'snapshot' });
    f.scripts.push([{ kind: 'text', text: '正常答复' }]);
    await session.send({ messageId: 'ordinary', content: [{ type: 'text', text: '普通提问' }] });
    await vi.waitFor(() => expect(session.state().lastTurn?.outcome).toBe('ok'), { interval: 5 });
    const history = await session.history();
    expect(JSON.stringify(history)).toContain('正常答复');
    const outward = JSON.stringify([first, replay, snapshot, state, await session.info(), history, f.requests, f.child.input]);
    expect(outward).not.toContain('private-runtime');
    expect(outward).not.toContain('operationId');
  } finally {
    await registry.dispose();
    f.cleanup();
  }
});
