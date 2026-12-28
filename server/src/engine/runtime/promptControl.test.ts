import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import type { DriverEvent, DriverSession, EngineAdapter } from '../contract.js';
import { createHostTestRegistry } from './testing.js';
import { fixture } from './fake-adapter.js';
import { openSession } from '../consumers/session.js';
import { openObservability } from '../../observability/host.js';
import { cancelMessage, stopMessage, waitForTurn } from '../consumers/turn.js';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(done => { release = done; });
  return { wait, release };
}

async function setup(mode?: 'late' | 'reject' | 'instant') {
  const entered = gate(), accept = gate(), start = gate(), control = gate();
  let id = '', calls = 0, starts = 0;
  let report!: (event: DriverEvent) => void;
  const end = () => report({ kind: 'turn.end', data: { outcome: 'ok', text: 'done' } });
  const ref = { type: 'pi', machine: 'local', accountId: 'test' };
  const adapter = {
    type: ref.type, label: 'test', icon: '', capabilities: [], history: 'runtime',
    accounts: async () => [{ ref, label: 'test', state: 'ready' }],
    site: async () => ({ home: tmpdir(), env: {}, mounts: [], loopback: [] }),
    createDriver: async () => ({
      probe: async () => ({ available: true }), models: async () => [{ id: 'm', efforts: [] }],
      release: async () => {}, dispose: async () => {},
      start: async (_spec: unknown, emit: typeof report) => {
        report = emit;
        return {
          native: null,
          prompt: async ({ turnId, messages }: Parameters<DriverSession['prompt']>[0]) => {
            id = turnId;
            entered.release();
            if (mode === 'reject') { await start.wait; throw Error('refused'); }
            const publish = () => {
              starts++;
              report({ kind: 'turn.start', data: { turnId, messageIds: messages.map(m => m.messageId),
                startedBy: 'message', startedAt: Date.now() } });
            };
            if (mode === 'late') { void start.wait.then(publish); return; }
            await start.wait;
            publish();
            if (mode === 'instant') end();
            await accept.wait;
          },
          interrupt: async () => { calls++; await control.wait; },
          close: async () => {},
        };
      },
    }),
  } as unknown as EngineAdapter;
  const registry = createHostTestRegistry([adapter]);
  const { session } = await openSession(registry, { type: 'pi', cwd: tmpdir(), accountId: 'test', model: 'm' }, 'oneshot');
  const send = (messageId: string) => session.send({ messageId, content: [{ type: 'text', text: 'test' }] });
  const first = send('one');
  await Promise.race([entered.wait, first]);
  return { session, send, first, start, accept, control, end, id, count: () => calls, starts: () => starts,
    async dispose() {
      start.release(); accept.release(); control.release();
      await first.catch(() => {});
      if (session.state().turn) end();
      await registry.dispose();
    } };
}

it.each([false, true])('stops only the original message before prompt resolves, started=%s', async started => {
  const x = await setup();
  try {
    if (started) { x.start.release(); await Promise.resolve(); }
    const stopped = cancelMessage(x.session, 'one');
    if (!started) { await Promise.resolve(); expect(x.count()).toBe(0); x.start.release(); }
    await vi.waitFor(() => expect(x.count()).toBe(1), { timeout: 500, interval: 5 });
    expect(x.session.state().turn?.turnId).toBe(x.id);
    x.control.release();
    expect(await stopped).toBe(true);
    x.end();
    expect(x.session.state().lastTurn?.outcome).toBe('ok');
  } finally { await x.dispose(); }
});

it('空闲时中断不生效，也不影响下一轮', async () => {
  const x = await setup('instant');
  try {
    x.start.release(); x.accept.release();
    await x.first;
    await vi.waitFor(() => expect(x.session.state().turn).toBeFalsy(), { timeout: 500, interval: 5 });
    const before = x.session.state();
    expect(await x.session.interrupt()).toBe(false);
    expect(x.count()).toBe(0);
    expect(x.session.state()).toEqual(before);
    await x.send('two');
    expect(x.starts()).toBe(2);
  } finally { await x.dispose(); }
});

it('counts concurrent cancellation only once after the driver accepts', async () => {
  const x = await setup();
  try {
    const app = await openObservability();
    try {
      const stops = [x.session.interrupt({ turnId: x.id }), x.session.interrupt({ turnId: x.id })];
      x.start.release();
      await vi.waitFor(() => expect(x.count()).toBe(1), { timeout: 500, interval: 5 });
      expect((await app.overview()).rows).toHaveLength(0);
      x.end(); x.accept.release();
      x.control.release();
      expect(await Promise.all(stops)).toEqual([true, true]);
      expect((await app.overview()).rows).toContainEqual(expect.objectContaining({ metric: 'runtime.cancelAccepted', n: 1 }));
    } finally { await app.close(); }
  } finally { await x.dispose(); }
});

it('shares an in-flight request and fences the next send until control settles', async () => {
  const x = await setup();
  try {
    const a = x.session.interrupt({ turnId: x.id }), b = x.session.interrupt({ turnId: x.id });
    x.start.release();
    await vi.waitFor(() => expect(x.count()).toBe(1), { timeout: 500, interval: 5 });
    x.end(); x.accept.release();
    const next = x.send('two');
    await new Promise<void>(r => setImmediate(r));
    expect(x.starts()).toBe(1);
    x.control.release();
    expect(await Promise.all([a, b])).toEqual([true, true]);
    await next;
    expect(await x.session.interrupt({ turnId: x.id })).toBe(false);
    expect(x.count()).toBe(1);
  } finally { await x.dispose(); }
});

it('waits for the original start even when prompt resolved first', async () => {
  const x = await setup('late');
  try {
    await x.first;
    const stop = cancelMessage(x.session, 'one');
    await new Promise<void>(r => setImmediate(r));
    expect(x.count()).toBe(0);
    x.control.release(); x.start.release();
    expect(await stop).toBe(true);
    expect(x.count()).toBe(1);
  } finally { await x.dispose(); }
});

it('a rejected submission releases its stop without dispatch', async () => {
  const x = await setup('reject');
  try {
    const stop = x.session.interrupt({ turnId: x.id });
    x.start.release();
    await expect(x.first).rejects.toBeDefined();
    expect(await stop).toBe(false);
    expect(x.count()).toBe(0);
  } finally { await x.dispose(); }
});

it('a completed turn wins over a waiting interrupt', async () => {
  const x = await setup('instant');
  try {
    const stop = x.session.interrupt({ turnId: x.id });
    x.start.release();
    expect(await stop).toBe(false);
    expect(x.count()).toBe(0);
    expect(x.session.state().lastTurn?.outcome).toBe('ok');
  } finally { await x.dispose(); }
});

it.each(['实时', '重启后', '按编号取消', '旧混合', '旧排队开轮', '旧帧不明', '旧帧错号', '旧帧不是用户'])('%s：已消费插话属于本轮，但不能当回退点或分叉点', async mode => {
  const database = join(process.env.COSYEE_HOME!, `cosyee-steer-${randomUUID()}.sqlite`);
  let f = fixture(true, { database });
  try {
    const { session: s } = await openSession(f.registry, { type: f.type, cwd: f.cwd, accountId: 'a', model: 'one' }, 'chat');
    f.script([{ kind: 'gate', id: 'g' }, { kind: 'text', text: 'done' }]);
    await s.send({ messageId: 'ask', content: [{ type: 'text', text: 'ask' }] });
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    expect(await s.send({ messageId: 'more', content: [{ type: 'text', text: 'more' }], mode: 'steer' }))
      .toMatchObject({ state: 'steered' });
    await expect(s.invoke('rewind', 'apply', { messageId: 'more', interrupt: true })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const members = { messageIds: ['ask'], consumedSteerIds: ['more'] };
    expect.soft(s.state().turn).toMatchObject(members);
    if (mode === '按编号取消') {
      const interrupt = vi.spyOn(s, 'interrupt');
      const turnId = s.state().turn!.turnId;
      expect(await cancelMessage(s, 'more')).toBe(true);
      expect(interrupt).toHaveBeenCalledWith({ turnId });
    }
    f.release('g');
    await vi.waitFor(() => expect(s.state().turn).toBeFalsy());
    let target = s;
    if (mode === '重启后' || mode.startsWith('旧')) {
      const id = (await s.info()).sessionId;
      if (mode.startsWith('旧')) {
        const db = (f.registry.store as unknown as { db: DatabaseSync }).db;
        db.exec(`UPDATE turns SET data=json_remove(json_set(data,'$.messageIds',json_array('ask','more')),'$.consumedSteerIds')`);
        if (mode === '旧排队开轮') db.exec(`UPDATE frames SET data=json_set(data,'$.mode','later') WHERE json_extract(data,'$.uuid')='ask'`);
        if (mode === '旧帧错号') db.exec(`UPDATE frames SET data=json_set(data,'$.uuid','wrong','$.mode','start') WHERE json_extract(data,'$.uuid')='more'`);
        if (mode === '旧帧不是用户') db.exec(`UPDATE frames SET data=json_set(data,'$.type','assistant','$.mode','start') WHERE json_extract(data,'$.uuid')='more'`);
        if (mode === '旧帧不明') db.exec(`UPDATE frames SET data=json_remove(data,'$.mode') WHERE json_extract(data,'$.uuid')='more'`);
      }
      await f.dispose();
      f = fixture(true, { database });
      target = await f.registry.session(id);
    }
    if (mode.startsWith('旧帧')) {
      await expect(target.invoke('fork', 'create', { messageId: 'more' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await expect(target.invoke('rewind', 'apply', { messageId: 'more' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      await target.invoke('rewind', 'apply', { messageId: 'ask' });
      return;
    }
    expect.soft(target.state().lastTurn).toMatchObject(members);
    expect.soft((await target.history({ locate: 'more' })).turns?.[0]).toMatchObject(members);
    expect(f.registry.store.turnOfMessage((await target.info()).sessionId, 'more')).toMatchObject(members);
    expect(await stopMessage(target, 'more')).toBe('ended');
    await expect(waitForTurn({ session: target, info: await target.info() }, 'more', { state: 'duplicate' })).resolves.toMatchObject(members);
    await expect(target.invoke('fork', 'create', { messageId: 'more' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(target.invoke('rewind', 'apply', { messageId: 'more' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await target.invoke('rewind', 'apply', { messageId: 'ask' });
  } finally { await f.dispose(); }
});
