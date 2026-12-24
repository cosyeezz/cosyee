import { expect, it } from 'vitest';
import type { DriverSession } from '../../contract.js';
import { fixture } from './common/fixture.js';
import { CodexPool } from './pool.js';

it('codex chat 会话独占进程，关闭后不再报告为独占', async () => {
  const f = await fixture('codex');
  const s = await f.start({ sessionId: 'codex-chat', kind: 'chat' }) as DriverSession;
  const pid = [...f.processes][0];
  expect(s.processInfo?.()).toEqual({ pid, activeSessions: 1, exclusive: true });

  await s.close();
  expect(s.processInfo?.()).toEqual({ pid, activeSessions: 0, exclusive: false });
});

it('codex delegate 单会话独占常驻池，关闭后不再报告为独占', async () => {
  const f = await fixture('codex');
  const s = await f.start({ sessionId: 'codex-d1', kind: 'delegate', parent: { sessionId: 'parent-1' } }) as DriverSession;
  const info = s.processInfo?.();
  expect(info).toMatchObject({ activeSessions: 1, exclusive: true });
  expect(f.processes.has(info!.pid)).toBe(true);

  await s.close();
  expect(s.processInfo?.()).toMatchObject({ pid: info!.pid, activeSessions: 0, exclusive: false });
  expect(info!.sole?.()).toBe(true);
});

it('CodexPool 常驻池：双会话共享、释放与复用不误判、监听器数与无效 PID 边界', async () => {
  const f = await fixture('codex');
  const pool = new CodexPool(f.ctx, f.ctx.cli, 60_000);
  try {
    // 1. 单会话独占常驻 worker
    const l1 = await pool.acquire(f.spec.account, f.spec.cwd, 'delegate');
    const pid = l1.rpc.proc.pid;
    expect(l1.processInfo()).toMatchObject({ pid, activeSessions: 1, exclusive: true });

    // 2. 第二租约共享同一常驻 worker：双方均不可报告为独占
    const sole1 = l1.processInfo()!.sole!;
    expect(sole1()).toBe(true);
    const l2 = await pool.acquire(f.spec.account, f.spec.cwd, 'delegate');
    expect(sole1()).toBe(false);
    expect(l2.processInfo()!.sole!()).toBe(false);
    expect(l2.rpc.proc.pid).toBe(pid);
    expect(l1.processInfo()).toMatchObject({ pid, activeSessions: 2, exclusive: false });
    expect(l2.processInfo()).toMatchObject({ pid, activeSessions: 2, exclusive: false });

    // 3. l1 释放后：l1 必须为 exclusive: false，l2 回到独占
    await l1.release();
    expect(l1.processInfo()).toMatchObject({ pid, activeSessions: 1, exclusive: false });
    expect(l2.processInfo()).toMatchObject({ pid, activeSessions: 1, exclusive: true });

    // 4. 模拟额外的监听器未摘除：即便 worker.refs === 1 也不得判为独占
    const dummy = { notify() {}, request() { return Promise.resolve({}); } };
    l2.rpc.listeners.set('t1', dummy as never);
    l2.rpc.listeners.set('t2', dummy as never);
    expect(l2.processInfo()).toMatchObject({ pid, activeSessions: 2, exclusive: false });
    l2.rpc.listeners.delete('t1');
    l2.rpc.listeners.delete('t2');
    expect(l2.processInfo()).toMatchObject({ pid, activeSessions: 1, exclusive: true });

    // 5. 无效 PID 返回 null
    const procRef = l2.rpc.proc as { pid?: number };
    procRef.pid = 0;
    expect(l2.processInfo()).toBeNull();
    procRef.pid = pid;

    // 6. l2 释放后再由 l3 复用同一 worker：l1/l2 旧租约仍不得误判为独占，l3 为独占
    await l2.release();
    expect(l1.processInfo()).toMatchObject({ pid, activeSessions: 0, exclusive: false });
    expect(l2.processInfo()).toMatchObject({ pid, activeSessions: 0, exclusive: false });

    const l3 = await pool.acquire(f.spec.account, f.spec.cwd, 'delegate');
    expect(l3.rpc.proc.pid).toBe(pid);
    expect(l3.processInfo()).toMatchObject({ pid, activeSessions: 1, exclusive: true });
    expect(l1.processInfo()).toMatchObject({ pid, activeSessions: 1, exclusive: false });
    expect(l2.processInfo()).toMatchObject({ pid, activeSessions: 1, exclusive: false });
    const sole3 = l3.processInfo()!.sole!;
    await l3.release();
    expect(sole3()).toBe(true);
    const l4 = await pool.acquire(f.spec.account, f.spec.cwd, 'delegate');
    expect(l4.rpc.proc.pid).toBe(pid);
    expect(sole3()).toBe(false);
    await l4.release();
  } finally {
    await pool.release();
  }
});
