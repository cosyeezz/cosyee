import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { REQUIRED_CAPS, type EngineMessage, type HistoryQuery } from '@cosyee/shared';
import { fault, type DriverEvent, type EngineAdapter, type NativeSessionRef } from '../contract.js';
import { SessionEvents } from './events.js';
import { fixture } from './fake-adapter.js';
import { createHostTestRegistry } from './testing.js';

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

function nativeAdapter(entries: unknown[]) {
  const type = 'native-mock';
  const ref = { machine: 'local', type, accountId: 'a' };
  const native: NativeSessionRef = { kind: 'mock', id: 'native-1' };
  const views: { native: NativeSessionRef; cwd: string; q: HistoryQuery }[] = [];
  const adapter: EngineAdapter = {
    type, label: '原生模拟', icon: 'test', history: 'native',
    capabilities: [...REQUIRED_CAPS, 'steer'].map((id) => ({ id, version: 1 })),
    async accounts() { return [{ ref, label: 'a', state: 'ready', isDefault: true }]; },
    async defaultAccount() { return 'a'; },
    async site() { return { home: tmpdir(), env: {}, mounts: [] }; },
    async guestInstall() { throw fault('UNSUPPORTED', '不安装测试驱动'); },
    nativeHistory: {
      async page(nativeRef, cwd, q) {
        views.push({ native: nativeRef, cwd, q });
        return { version: 'native-v1', entries: structuredClone(entries) };
      },
      async toolDetail() { return null; },
      async remove() {},
    },
    async createDriver() {
      return {
        async probe() { return { available: true }; },
        async models() { return [{ id: 'one', label: 'one', efforts: [] }]; },
        async inventory() { return { tools: [], mcp: [] }; },
        async start(_spec, emit) {
          return {
            native,
            async prompt({ turnId, messages }) {
              emit({ kind: 'turn.start', data: { turnId, messageIds: messages.map((m) => m.messageId),
                startedBy: 'message', startedAt: Date.now() } });
            },
            async steer(message) {
              emit({ kind: 'steer.consumed', data: { messageId: message.messageId } });
            },
            async interrupt() {},
            async configure() { return {}; },
            async reply() { return { ok: true }; },
            async inventory() { return { tools: [], mcp: [] }; },
            async close() {},
          };
        },
        async release() {},
        async dispose() {},
      };
    },
  };
  return { adapter, registry: createHostTestRegistry([adapter]), views };
}

it('原生历史按消息 ID 批量合并 prompt 与 steer 的元数据，无关条目保持不变', async () => {
  const entries = [
    { type: 'user', uuid: 'prompt-1', message: { role: 'user', content: '提问' } },
    { type: 'assistant', uuid: 'answer-1', message: { role: 'assistant', content: [{ type: 'text', text: '回答' }] } },
    { type: 'attachment', uuid: 'attach-1',
      attachment: { type: 'queued_command', commandMode: 'prompt', prompt: '插话', source_uuid: 'steer-1' } },
    { type: 'user', uuid: 'native-only', message: { role: 'user', content: '原生消息' } },
  ];
  const { adapter, registry, views } = nativeAdapter(entries);
  try {
    const s = await (await registry.get(adapter.type)).open({ cwd: tmpdir() });
    await s.send({ messageId: 'prompt-1', content: [{ type: 'text', text: '提问' }], meta: { ref: 'prompt' } });
    expect(await s.send({ messageId: 'steer-1', content: [{ type: 'text', text: '插话' }],
      mode: 'steer', meta: { ref: 'steer' } })).toMatchObject({ state: 'steered' });
    await s.close();

    const stored = registry.store.page(s.sessionId, { turns: 'all' }).entries as
      { uuid?: string; meta?: unknown }[];
    expect(stored.find((e) => e.uuid === 'prompt-1')?.meta).toEqual({ ref: 'prompt' });
    expect(stored.find((e) => e.uuid === 'steer-1')?.meta).toEqual({ ref: 'steer' });

    const batch = vi.spyOn(registry.store, 'messageMetas');
    const page = await s.history({ turns: 'all' });
    expect(batch).toHaveBeenCalledOnce();
    expect(batch.mock.calls[0][1]).toEqual(['prompt-1', 'steer-1', 'native-only']);
    expect(views).toEqual([{ native: { kind: 'mock', id: 'native-1' }, cwd: tmpdir(), q: { turns: 'all' } }]);
    expect(page).toMatchObject({ version: 'native-v1' });
    expect(page.entries).toEqual([
      { ...entries[0], meta: { ref: 'prompt' } },
      entries[1],
      { ...entries[2], meta: { ref: 'steer' } },
      entries[3],
    ]);
    expect(page.entries[3]).not.toHaveProperty('meta');
  } finally { await registry.dispose(); }
});
