// 回退中途断电：重启后要么补完、要么保持原样，不能停在一半。
import { afterEach, beforeEach, expect, it } from 'vitest';
import { crashFixture, CONFIG, SID, until, type Host } from './crashFixture.js';

let f: ReturnType<typeof crashFixture>;
beforeEach(() => { f = crashFixture(); });
afterEach(async c => { if (c.task.result?.state === 'fail') console.log(JSON.stringify(f.dump(), null, 1)); await f.dispose(); });

const M = (n: number) => `${n}0000000-0000-4000-8000-000000000000`;
const idle = (h: Host) => until(() => !h.dual.local.mailbox.hasOutstanding(SID)
  && h.manager['runners'].get(SID)?.status === 'idle', '会话没有回到空闲');
const users = (h: Host) => h.store.page(SID, { turns: 'all' }).turns!.flatMap(t => (t as { messageIds: string[] }).messageIds);
const rewind = (h: Host, n: number) => h.manager.rewindSession(SID, f.cwd, M(n), CONFIG);
async function talk(count = 3) {
  const h = f.boot();
  for (let n = 1; n <= count; n++) {
    h.send('第' + n, M(n), n === 1);
    await until(() => f.received().length === n);
    await idle(h);
  }
  f.clear();
  return h;
}
async function recover(home: string) {
  f.clear();
  const h = f.boot(home);
  h.manager.coordinator.recovery.startRecovery();
  return h;
}

it.each([
  ['已记意图、还没告诉引擎', 'intent', false],
  ['引擎已回退、结果没落盘', 'branch', true],
] as const)('%s时断电：重启后补完', async (_name, method, before) => {
  const h = await talk();
  const copy = f.crashAt(h.store, method, { before });
  const first = rewind(h, 2);
  const home = await copy;
  expect(await first).toMatchObject({ rewound: true, prefillText: '第2' });
  await h.close();
  const next = await recover(home);
  expect(users(next)).toEqual([M(1), M(2), M(3)]);
  await until(() => !next.store.intents('rewind').length, '意图没有结清');
  expect(users(next)).toEqual([M(1)]);
  expect(f.rewinds()).toEqual([M(2)]);
  next.send('继续', M(4));
  await until(() => f.received().includes('继续'));
  await idle(next);
  expect(users(next)).toEqual([M(1), M(4)]);
});

it('记录已提交、还没答复用户时断电：重启后不再回退一次', async () => {
  const h = await talk();
  await rewind(h, 2);
  const home = f.crash();
  await h.close();
  const next = await recover(home);
  next.send('继续', M(4));
  await until(() => f.received().includes('继续'));
  await idle(next);
  expect(f.rewinds()).toEqual([]);
  expect(users(next)).toEqual([M(1), M(4)]);
});

it('运行中回退：先停下当前回合，排队的消息一起作废', async () => {
  const h = await talk(1);
  h.send('第2 HOLD', M(2));
  await until(() => f.received().length === 1);
  h.send('排队', M(3));
  await until(() => h.dual.local.mailbox.queue(SID).length === 1);
  expect(await rewind(h, 2)).toMatchObject({ rewound: true, prefillText: '第2 HOLD' });
  await idle(h);
  expect(users(h)).toEqual([M(1)]);
  expect(h.dual.local.mailbox.queue(SID)).toEqual([]);
  expect(h.dual.local.store.pending(SID, true)).toEqual([]);
  h.send('继续', M(4));
  await until(() => f.received().includes('继续'));
  await idle(h);
  expect(f.received()).toEqual(['第2 HOLD', '继续']);
});

it('回退开始后新受理的消息保留，解扣后只发送一次', async () => {
  const h = await talk();
  const runner = h.manager['runners'].get(SID)!;
  const apply = runner.rewind.bind(runner);
  runner.rewind = async target => {
    h.send('回退后继续', M(4));
    await until(() => h.dual.local.mailbox.messageState(SID, M(4)) === 'held');
    return apply(target);
  };
  expect(await rewind(h, 2)).toMatchObject({ rewound: true });
  await until(() => f.received().includes('回退后继续'));
  await idle(h);
  expect(users(h)).toEqual([M(1), M(4)]);
  expect(f.received()).toEqual(['回退后继续']);
});

it('目标无效时不打断正在跑的回合', async () => {
  const h = await talk(1);
  h.send('第2 HOLD', M(2));
  await until(() => f.received().length === 1);
  await expect(rewind(h, 7)).rejects.toThrow('找不到该回合的起始消息');
  expect(h.manager['runners'].get(SID)?.status).toBe('running');
  expect(users(h)).toEqual([M(1), M(2)]);
  expect(h.store.intents('rewind')).toEqual([]);
});

it('回退期间不接受第二次回退、换号、交接和永久删除', async () => {
  const h = await talk();
  const first = rewind(h, 2);
  await expect(rewind(h, 1)).rejects.toThrow('会话正在回退');
  expect(await h.manager.switchSessionAccount(SID, 'b')).toMatchObject({ ok: false, code: 409, error: '会话正在回退' });
  expect(await h.manager.handoffSession(SID, { organize: { account: 'a' }, target: { account: 'a' } } as never))
    .toMatchObject({ ok: false, code: 409, error: '会话正在回退' });
  await expect(h.manager.preparePurge([SID])).rejects.toThrow('无法永久删除');
  expect(await first).toMatchObject({ rewound: true });
  expect(users(h)).toEqual([M(1)]);
});
