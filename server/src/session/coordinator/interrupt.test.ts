import { expect, it, vi } from 'vitest';
import { crashFixture, SID, until } from '../../engine/host/crashFixture.js';

it('停止命令直接到达运行中的引擎，不等待协调队列', async () => {
  const f = crashFixture();
  try {
    const h = f.boot();
    h.send('HOLD', undefined, true);
    await until(() => f.received().length);
    const driver = h.dual.local.registry.peekLocal(SID)!.live!;
    const interrupt = driver.interrupt.bind(driver);
    let received = 0;
    vi.spyOn(driver, 'interrupt').mockImplementation(options => {
      received = performance.now();
      return interrupt(options);
    });
    const start = performance.now();
    h.manager.interruptSession(SID);
    await until(() => f.interrupts());
    expect(received).toBeGreaterThanOrEqual(start);
    console.log('interrupt-driver-ms', received - start);
    expect(f.interrupts()).toBe(1);
  } finally { await f.dispose(); }
});
