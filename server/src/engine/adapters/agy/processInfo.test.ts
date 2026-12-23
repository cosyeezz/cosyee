import { expect, it } from 'vitest';
import type { DriverSession } from '../../contract.js';
import { fixture } from '../codex/common/fixture.js';

it('agy chat 与 delegate 会话各自独占进程并上报正确 PID', async () => {
  const f = await fixture('agy');
  const chat = await f.start({ sessionId: 'agy-chat', kind: 'chat' }) as DriverSession;
  const chatPid = [...f.processes][0];
  expect(chat.processInfo?.()).toEqual({ pid: chatPid, activeSessions: 1, exclusive: true });

  const d1 = await f.start({ sessionId: 'agy-d1', kind: 'delegate' }) as DriverSession;
  const d2 = await f.start({ sessionId: 'agy-d2', kind: 'delegate' }) as DriverSession;
  const i1 = d1.processInfo?.();
  const i2 = d2.processInfo?.();
  expect(i1).toMatchObject({ activeSessions: 1, exclusive: true });
  expect(i2).toMatchObject({ activeSessions: 1, exclusive: true });
  expect(i1!.pid).not.toBe(chatPid);
  expect(i2!.pid).not.toBe(chatPid);
  expect(i1!.pid).not.toBe(i2!.pid);
  expect(f.processes.has(i1!.pid)).toBe(true);
  expect(f.processes.has(i2!.pid)).toBe(true);

  await d1.close();
  await d2.close();
  await chat.close();
});

it('agy rpc PID 无效或缺失时 processInfo 返回 null', async () => {
  const f = await fixture('agy');
  const s = await f.start({ sessionId: 'agy-invalid', kind: 'delegate' }) as DriverSession & { rpc?: { proc: { pid?: number } } };
  const originalPid = s.rpc!.proc.pid;

  s.rpc!.proc.pid = 0;
  expect(s.processInfo?.()).toBeNull();

  s.rpc!.proc.pid = undefined;
  expect(s.processInfo?.()).toBeNull();

  s.rpc!.proc.pid = originalPid;
  expect(s.processInfo?.()).toEqual({ pid: originalPid, activeSessions: 1, exclusive: true });

  const savedRpc = s.rpc;
  s.rpc = undefined;
  expect(s.processInfo?.()).toBeNull();
  s.rpc = savedRpc;

  await s.close();
});
