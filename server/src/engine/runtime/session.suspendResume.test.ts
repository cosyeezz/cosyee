import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { EngineMessage } from '@cosyee/shared';
import { fixture } from './fake-adapter.js';
import type { Session } from './session.js';

const hosts: ReturnType<typeof fixture>[] = [];
afterEach(async () => {
  for (const f of hosts.splice(0)) await f.dispose();
});

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 5));
  expect(check()).toBe(true);
}

function setup() {
  const f = fixture(true, {
    database: join(process.env.COSYEE_HOME!, `cosyee-suspend-resume-${randomUUID()}.sqlite`),
  });
  hosts.push(f);
  let starts = 0;
  const create = f.adapter.createDriver;
  f.adapter.createDriver = async ctx => {
    const driver = await create(ctx);
    const start = driver.start;
    driver.start = async (spec, emit) => {
      starts++;
      const live = await start(spec, emit);
      // 模拟只能靠退出进程停止回合的驱动行为（如排空停下手动压缩）
      live.interrupt = async () => {
        emit({ kind: 'exit', data: { reason: 'closed' } });
      };
      return live;
    };
    return driver;
  };
  return { f, get starts() { return starts; } };
}

const msg = (id: string): EngineMessage => ({
  messageId: id,
  mode: 'queue',
  content: [{ type: 'text', text: id }],
});

it('suspended 期间中断退出且有压缩暂扣消息时，不触发 resuming，不再用旧账号多起进程', async () => {
  const h = setup();
  const engine = await h.f.registry.get(h.f.type);
  const s = (await engine.open({ sessionId: 's-suspend', cwd: h.f.cwd })) as Session;
  h.f.script([{ kind: 'gate', id: 'g' }, { kind: 'text', text: '不会走到' }]);
  await s.send(msg('turn-1'));
  await until(() => !!s.state().turn);
  expect(h.starts).toBe(1);

  await s.registry.mailbox.hold(s.sessionId, 'compact');
  expect(await s.send(msg('held-1'))).toEqual({ state: 'queued' });
  expect(s.state().queue[0]?.heldReason).toBe('compact');

  await s.suspend();
  await until(() => s.state().status === 'exited');
  await new Promise(r => setTimeout(r, 40));

  expect(s.resuming).toBe(false);
  expect(h.starts).toBe(1);
});

it('暂停退出后直发、预热和重试不启动；解除并换号后同号可继续', async () => {
  const h = setup();
  const engine = await h.f.registry.get(h.f.type);
  const s = (await engine.open({ sessionId: 's-direct', cwd: h.f.cwd })) as Session;
  h.f.script([{ kind: 'gate', id: 'old' }]);
  await s.send(msg('first'));
  await until(() => !!s.state().turn);
  await s.suspend();
  await until(() => s.state().status === 'exited');
  await s.interrupt();
  await expect(s.send(msg('next'))).rejects.toThrow('暂停');
  await expect(s.warm()).rejects.toThrow('暂停');
  expect(await s.send(msg('retry'), () => true)).toBeUndefined();
  expect(s.accepted('next')).toBe(false);
  expect(h.starts).toBe(1);
  s.unsuspend();
  const switched = await s.configure({ account: { ...s.describe().account, accountId: 'b' } });
  expect(switched.fields.account?.actual).toBe('b');
  h.f.script([{ kind: 'text', text: 'new' }]);
  await s.send(msg('next'));
  await until(() => s.state().status === 'idle');
  expect(s.accepted('next')).toBe(true);
  expect(h.starts).toBe(2);
});

it('非 suspended 的普通中断退出且有压缩暂扣消息时，仍正常触发 resuming 重启进程', async () => {
  const h = setup();
  const engine = await h.f.registry.get(h.f.type);
  const s = (await engine.open({ sessionId: 's-normal', cwd: h.f.cwd })) as Session;
  h.f.script([{ kind: 'gate', id: 'g' }, { kind: 'text', text: '不会走到' }]);
  await s.send(msg('turn-1'));
  await until(() => !!s.state().turn);
  expect(h.starts).toBe(1);

  await s.registry.mailbox.hold(s.sessionId, 'compact');
  expect(await s.send(msg('held-1'))).toEqual({ state: 'queued' });
  await s.interrupt();
  await until(() => h.starts === 2);
  expect(h.starts).toBe(2);
});
