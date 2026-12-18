import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { EngineMessage } from '@cosyee/shared';
import { fault, type DriverEvent } from '../contract.js';
import { SessionEvents } from './events.js';
import { fixture } from './fake-adapter.js';

const msg = (messageId: string): EngineMessage => ({ messageId, content: [{ type: 'text', text: messageId }] });

async function persisted(test: (database: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'engine-history-'));
  try { await test(join(root, 'test.sqlite')); }
  finally { await rm(root, { force: true, recursive: true }); }
}

it('排队在关闭及重开后保留，撤回与已交付均保留去重记录，旧游标先拿快照', () => persisted(async (database) => {
  const f = fixture(true, { database });
  const s = await (await f.registry.get(f.type)).open({ cwd: f.cwd, systemPrompt: '指令' });
  try {
    f.script([{ kind: 'gate', id: 'hold' }]);
    await s.send(msg('first'));
    await s.send(msg('later'));
    await s.send(msg('drop'));
    await s.unqueue('drop');
    await s.close();
  } finally { f.release('hold'); await f.dispose(); }
  const g = fixture(true, { database });
  try {
    const resumed = await g.registry.session(s.sessionId);
    expect(resumed.state().queue.map((q) => q.messageId)).toEqual(['later']);
    expect((await resumed.history()).turns?.[0].outcome).toBe('interrupted');
    expect(g.requests).toHaveLength(0);
    const iter = resumed.events({ epoch: s.stream.epoch, seq: 1 });
    const result = await iter.next();
    expect(result.value).toMatchObject({ kind: 'snapshot', seq: 0 });
    await iter.return(undefined);
    for (const id of ['first', 'drop', 'later']) expect(await resumed.send(msg(id))).toEqual({ state: 'duplicate' });
    await resumed.warm();
    expect(g.requests).toHaveLength(1);
    expect(g.lastRequest()).toMatchObject({ systemPrompt: '指令', messages: [{ messageId: 'later' }] });
    expect((await resumed.history()).entries[0]).toMatchObject({ mode: 'later', uuid: 'later' });
    expect(resumed.state().queue).toEqual([]);
  } finally { await g.dispose(); }
}));

it('失联早于交付确认时不合成用户帧，消息落盘等待续投', () => persisted(async (database) => {
  const f = fixture(true, { database });
  const s = await (await f.registry.get(f.type)).open({ cwd: f.cwd });
  try {
    const { driver } = await f.registry.placement.driver((await s.info()).account);
    const start = driver.start;
    driver.start = async (spec, emit) => ({
      ...await start(spec, emit),
      async prompt() {
        emit({ kind: 'exit', data: { reason: 'crashed' } });
        throw fault('TRANSPORT_LOST', '未确认');
      },
    });
    const lost = msg('lost');
    await expect(s.send(lost)).rejects.toMatchObject({ code: 'TRANSPORT_LOST' });
    expect(s.state().queue).toMatchObject([lost]);
    expect(s.state().lastTurn).toBeNull();
    expect((await s.history()).entries).toEqual([]);
    for await (const event of s.events({ epoch: s.stream.epoch, seq: 0 })) {
      expect(event.kind).not.toBe('message');
      if (event.kind === 'closed') break;
    }
  } finally { await f.dispose(); }
  const g = fixture(true, { database });
  try {
    const resumed = await g.registry.session(s.sessionId);
    expect(resumed.state().queue).toMatchObject([msg('lost')]);
    await resumed.warm();
    expect(await resumed.send(msg('lost'))).toEqual({ state: 'duplicate' });
    expect(g.requests).toHaveLength(1);
    expect((await resumed.history()).entries).toHaveLength(1);
  } finally { await g.dispose(); }
}));

it('请求在进程失联后保留，重开时答复一次作为新消息续接', () => persisted(async (database) => {
  const f = fixture(true, { database });
  const s = await (await f.registry.get(f.type)).open({ cwd: f.cwd });
  try {
    const { driver } = await f.registry.placement.driver((await s.info()).account);
    const start = driver.start;
    let exit!: (event: DriverEvent) => void;
    driver.start = async (spec, emit) => { exit = emit; return start(spec, emit); };
    f.script([{ kind: 'plan', plan: '安排' }]);
    await s.send(msg('start'));
    exit({ kind: 'exit', data: { reason: 'crashed' } });
    expect(s.state().requests[0]?.stale).toBe(true);
  } finally { await f.dispose(); }
  const g = fixture(true, { database });
  try {
    const resumed = await g.registry.session(s.sessionId);
    const [r] = resumed.state().requests;
    expect(r).toMatchObject({ stale: true, plan: '安排' });
    expect(await resumed.reply(r.requestId, { kind: 'approve' })).toEqual({ ok: true });
    expect(await resumed.reply(r.requestId, { kind: 'approve' })).toEqual({ ok: false, reason: 'stale' });
    expect(g.requests).toHaveLength(1);
    expect(resumed.state().requests).toEqual([]);
  } finally { await g.dispose(); }
}));

it.each([{ eventLimit: 1 }, { byteLimit: 400 }])('补发窗口 %o 淘汰最旧的帧，慢订阅先收截断快照', async (limits) => {
  const stream = new SessionEvents('s', {}, limits);
  stream.publish('turn.start', { turnId: 't', messageIds: [], startedBy: 'engine', startedAt: 1 });
  const iter = stream.events({ epoch: stream.epoch, seq: stream.seq });
  stream.publish('message', '字'.repeat(200));
  stream.publish('message', 'end');
  const snapshot = (await iter.next()).value;
  expect(snapshot).toMatchObject({ kind: 'snapshot', seq: 3, data: { truncated: true, turnMessages: ['end'] } });
  stream.publish('message', 'after');
  expect((await iter.next()).value).toMatchObject({ kind: 'message', seq: 4, data: 'after' });
  stream.finish();
  expect((await iter.next()).done).toBe(true);
});
