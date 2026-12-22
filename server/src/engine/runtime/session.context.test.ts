import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { DriverEvent } from '../contract.js';
import { fixture } from './fake-adapter.js';

it('回合结束保存上下文占用，重启后引擎未上报前仍能读到，不保存明细', async () => {
  const database = join(process.env.COSYEE_HOME!, randomUUID() + '.sqlite');
  const first = fixture(true, { database });
  const usage = { usedTokens: 120_000, windowTokens: 200_000, percent: 60, estimated: false, asOf: 1, compactAt: 180_000 };
  try {
    const s = await (await first.registry.get(first.type)).open({ sessionId: 's', cwd: first.cwd });
    const { driver } = await first.registry.placement.driver(s.record.account);
    const start = driver.start;
    let emit!: (event: DriverEvent) => void;
    driver.start = async (spec, callback) => {
      emit = callback;
      return { ...await start(spec, callback), async prompt() {} };
    };
    const { turnId } = await s.send({ messageId: 'm', content: [{ type: 'text', text: 'm' }] });
    emit({ kind: 'turn.start', data: { turnId: turnId!, messageIds: ['m'], startedBy: 'message', startedAt: 1 } });
    emit({ kind: 'context', data: { ...usage, detail: { categories: [] } as never } });
    emit({ kind: 'turn.end', data: { turnId: turnId!, outcome: 'ok', endedAt: 2 } as never });
    await expect.poll(() => s.state().turn).toBeNull();
  } finally { await first.dispose(); }

  const second = fixture(true, { database });
  try {
    const s = (await second.registry.session('s'))!;
    expect(await s.context()).toEqual(usage);
  } finally { await second.dispose(); }
});
