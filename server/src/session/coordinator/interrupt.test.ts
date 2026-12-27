import { expect, it, vi } from 'vitest';
import { crashFixture, SID, until } from '../../engine/host/crashFixture.js';

it('停止命令直接到达运行中的引擎，不等待协调队列', async () => {
  const f = crashFixture();
  try {
    const h = f.boot();
    h.send('HOLD', undefined, true);
    await until(() => f.received().length);
    const runner = h.manager['runners'].get(SID)!;
    const interrupt = runner.interrupt.bind(runner);
    let received = 0;
    vi.spyOn(runner, 'interrupt').mockImplementation(accepted => {
      received = performance.now();
      interrupt(accepted);
    });
    const start = performance.now();
    h.manager.interruptSession(SID);
    expect(received).toBeGreaterThanOrEqual(start);
    console.log('interrupt-ms', received - start);
    await until(() => f.interrupts());
    expect(f.interrupts()).toBe(1);
  } finally { await f.dispose(); }
});
