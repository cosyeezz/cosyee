import { PassThrough } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { EngineEvent, SessionKind } from '@cosyee/shared';
import type { DriverContext, DriverEvent, DriverProcess, DriverStart } from '../../contract.js';
import { testDriverStart } from '../../testing/specFixture.js';
import { createHostTestRegistry } from '../../runtime/testing.js';
import type { Json } from './common/rpc.js';
import type { Limits } from './common/session.js';
import { createCodexDriver } from './driver.js';
import { createCodexAdapter } from '../../host/codexFamily.js';

const compact = 'thread/compact/start';
const inject = 'thread/inject_items';
const interrupt = 'turn/interrupt';

// 只替换 CLI 的标准流。应答和通知可在同一调用栈内任意交错。
function worker(pid: number) {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const child = Object.assign(new PassThrough(), { stdin, stdout }) as unknown as DriverProcess['child'];
  let exit!: () => void;
  const exited: DriverProcess['exited'] = new Promise(resolve => {
    exit = () => resolve({ code: 0, signal: null });
  });
  const wire: Json[] = [];
  const calls = (method: string) => wire.filter(m => m.method === method);
  const hold = new Set([compact]);
  const send = (m: Json) => stdout.write(JSON.stringify(m) + '\n');
  const reply = (m: Json, result: Json = {}) => send({ id: m.id, result });
  const reject = (m: Json) => send({ id: m.id, error: { code: -32602, message: 'rejected' } });
  let threads = 0, turns = 0;
  stdin.on('data', chunk => {
    const m = JSON.parse(chunk.toString());
    wire.push(m);
    if (m.id == null || hold.has(m.method)) return;
    switch (m.method) {
      case 'initialize': return reply(m, { userAgent: 'fixture/0.175.0' });
      case 'thread/start': return reply(m, { thread: { id: 'thread-' + ++threads } });
      case 'thread/resume': return reply(m, { thread: { id: m.params.threadId, turns: [{ id: 'history-turn' }] } });
      case 'turn/start': return reply(m, { turn: { id: 'prompt-' + ++turns } });
      case 'model/list': return reply(m, { data: [{ model: 'base', inputModalities: ['text'],
        supportedReasoningEfforts: ['low'], defaultReasoningEffort: 'low' }] });
      default: return reply(m);
    }
  });
  return { pid, child, exited, exit, wire, calls, send, reply, reject, hold, stops: 0,
    async stop() { this.stops++; exit(); await exited; } };
}

function cli() {
  const workers: ReturnType<typeof worker>[] = [];
  const spawn: DriverContext['spawn'] = () => {
    const w = worker(workers.length + 1);
    workers.push(w);
    return w;
  };
  return { workers, spawn };
}

function thread(w: ReturnType<typeof worker>, threadId: string) {
  const notify = (method: string, params: Json) => w.send({ method, params: { threadId, ...params } });
  const start = (id: string) => notify('turn/started', { turn: { id, status: 'inProgress', items: [] } });
  const item = (turnId?: string, id?: string, phase = 'completed', extra: Json = {}) =>
    notify('item/' + phase, { turnId, item: { type: 'contextCompaction', id, ...extra } });
  const end = (id?: string, status = 'completed', error?: Json) => notify('turn/completed', { turn: { id, status, error } });
  const usage = (turnId: string, totalTokens: number) => notify('thread/tokenUsage/updated',
    { turnId, tokenUsage: { last: { totalTokens }, modelContextWindow: 400000 } });
  const request = () => w.calls(compact).filter(m => m.params.threadId === threadId).at(-1)!;
  const ack = () => w.reply(request());
  return { w, threadId, notify, start, item, end, usage, request, ack };
}

function fixture(limits?: Limits) {
  const { workers, spawn } = cli();
  const cwd = process.env.COSYEE_HOME!;
  const ctx: DriverContext = {
    workDir: cwd, machine: 'local', platform: process.platform, log() {}, spawn, cli: { command: 'fake-codex', version: '0.175.0' },
    host: { async call() { return []; }, async api() { throw Error(); }, async callTool() { throw Error(); } },
    async fetch() { throw Error('unexpected fetch'); },
  };
  const driver = createCodexDriver(ctx, { limits });
  const open = async (sessionId = 'a', kind: SessionKind = 'delegate', native?: DriverStart['native']) => {
    const events: DriverEvent[] = [];
    const s = await driver.start(testDriverStart('codex', {
      cwd, sessionId, kind, native, account: { accountId: 'a', home: cwd, env: {} }, systemPrompt: '',
      unattended: false, ephemeral: false, resources: { revision: '1', skills: [], mcp: [], tools: {}, cosyeeTools: [] },
    }), e => events.push(e));
    const phases = () => events.filter(e => e.kind === 'compaction');
    const ends = () => events.filter(e => e.kind === 'turn.end');
    return { s, events, phases, ends, ...thread(workers.at(-1)!, s.native!.id) };
  };
  onTestFinished(async () => {
    for (const w of workers) w.exit();
    await driver.dispose();
    vi.useRealTimers();
  });
  return { driver, open, workers };
}

it('旧 CLI 仅 item/completed 时需同一原生回合，无标记调用保持原形状', async () => {
  const a = await fixture().open();
  await a.s.compact!({});
  a.ack();
  a.start('c');
  a.item('c', 'i');
  a.end('c');
  await tick();
  expect(a.phases().map(e => e.data.phase)).toEqual(['running', 'done']);
  for (const e of a.phases()) expect(e).not.toHaveProperty('operationId');
  expect(a.ends().map(e => e.data.compacted)).toEqual([true]);
});

it('invoke 到 turn.end 走真实适配器，私有标记不进入 CLI、用户输入、实时事件、历史或重放', async () => {
  const { spawn, workers } = cli();
  const cwd = process.env.COSYEE_HOME!;
  const adapter = createCodexAdapter({ machine: 'local', cli: { command: 'fake-codex', version: '0.175.0' }, accounts: {
    list: () => ({ list: [{ id: 'a', label: 'fixture', active: true, loggedIn: true }] }),
    accountFor: () => ({ dir: cwd }),
  } });
  const registry = createHostTestRegistry([adapter], { spawn, workRoot: cwd, skills: [], mcp: [], cosyeeTools: [] });
  try {
    const session = await (await registry.get('codex')).open({ cwd });
    const { driver } = await registry.placement.driver((await session.info()).account);
    const start = driver.start.bind(driver);
    const events: DriverEvent[] = [];
    driver.start = (spec, emit) => start(spec, e => { events.push(e); emit(e); });
    const live = await session.start();
    const a = thread(workers.at(-1)!, live.native!.id);
    a.usage('baseline', 123);
    const { epoch, lastSeq: seq } = await session.info();
    await session.invoke('compact', 'start', { focus: ' 保留进度 ' });
    expect(session.state().turn).toMatchObject({ startedBy: 'engine', messageIds: [] });
    expect(session.state().compaction).toMatchObject({ trigger: 'manual', phase: 'running', beforeTokens: 123 });
    expect(a.w.calls(inject)[0].params).toEqual({ threadId: a.threadId, items: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '本次上下文压缩请重点保留以下内容\n保留进度' }] },
    ] });
    a.ack();
    a.start('first');
    a.item('first', 'c');
    a.usage('first', 24);
    expect(session.state().compaction?.phase).toBe('running');
    a.end('first');
    expect(session.state().lastTurn).toMatchObject({ outcome: 'ok', compacted: true });
    expect(session.state().compaction).toMatchObject({ phase: 'done', beforeTokens: 123, afterTokens: 24 });

    // 公开 invoke 的入参只有 focus。通过同一个运行时已持有的驱动验证内部关联字段。
    const cursor = { epoch, seq: (await session.info()).lastSeq };
    const monitor = (async () => {
      const liveEvents: EngineEvent[] = [];
      for await (const e of session.events(cursor)) {
        liveEvents.push(e);
        if (e.kind === 'turn.end') break;
      }
      return liveEvents;
    })();
    await live.compact!({ operationId: 'private-codex', focus: '重点' });
    a.ack();
    a.start('second');
    a.item('second', 'i', 'started');
    a.item('second', 'i');
    a.end('second');
    expect(session.state().lastTurn).toMatchObject({ outcome: 'ok', compacted: true });
    const visible = await monitor;
    expect(visible.filter(e => e.kind === 'compaction').map(e => e.data.phase)).toEqual(['running', 'done']);
    expect(events.filter(e => e.kind !== 'compaction').some(e => 'operationId' in e)).toBe(false);
    expect(events.filter(e => e.kind === 'compaction').slice(-2).map(e => e.operationId))
      .toEqual(['private-codex', 'private-codex']);
    expect(a.w.calls(compact).map(m => m.params)).toEqual([{ threadId: a.threadId }, { threadId: a.threadId }]);
    const replay: EngineEvent[] = [];
    const last = (await session.info()).lastSeq;
    for await (const e of session.events({ epoch, seq })) {
      replay.push(e);
      if (e.seq >= last) break;
    }
    expect(replay.filter(e => e.kind === 'compaction').map(e => e.data.phase)).toEqual(['running', 'done', 'running', 'done']);
    const snapshots = session.events()[Symbol.asyncIterator]();
    const snapshot = (await snapshots.next()).value;
    await snapshots.return?.(undefined);
    expect(snapshot).toMatchObject({ kind: 'snapshot' });
    await session.send({ messageId: 'm', content: [{ type: 'text', text: '普通提问' }] });
    expect(a.w.calls('turn/start').map(m => m.params.input)).toEqual([[{ type: 'text', text: '普通提问', text_elements: [] }]]);
    a.notify('item/agentMessage/delta', { turnId: 'prompt-1', itemId: 'answer', delta: '正常答复' });
    a.end('prompt-1');
    const history = await session.history();
    expect(JSON.stringify(history)).toContain('正常答复');
    const outward = JSON.stringify([events.map(e => e.data), a.w.wire, visible, replay, snapshot, session.state(), await session.info(), history]);
    expect(outward).not.toContain('operationId');
    expect(outward).not.toContain('private-codex');
  } finally {
    for (const w of workers) w.exit();
    await registry.dispose();
  }
});

it('同次标记与上下文快照跟到唯一终态，重复通知和迟到的旧用量不改结果', async () => {
  const a = await fixture().open();
  a.usage('before', 100);
  await a.s.compact!({ operationId: 'one' });
  expect(a.request().params).toEqual({ threadId: a.threadId });
  expect(a.phases()).toEqual([{ kind: 'compaction', operationId: 'one',
    data: { phase: 'running', trigger: 'manual', beforeTokens: 100 } }]);
  a.ack();
  a.start('first');
  a.item('first', 'i', 'started');
  a.item('first', 'i');
  a.item('first', 'i');
  a.item('first', 'i', 'started');
  a.usage('first', 45);
  expect(a.ends()).toHaveLength(0);
  a.end('first');
  a.end('first');
  expect(a.events.filter(e => ['turn.start', 'compaction', 'turn.end'].includes(e.kind))).toMatchObject([
    { kind: 'turn.start', data: { startedBy: 'engine', messageIds: [] } },
    { kind: 'compaction', operationId: 'one', data: { phase: 'running' } },
    { kind: 'compaction', operationId: 'one', data: { phase: 'done', trigger: 'manual', beforeTokens: 100, afterTokens: 45 } },
    { kind: 'turn.end', data: { outcome: 'ok', compacted: true } },
  ]);
  await a.s.compact!({ operationId: 'two' });
  a.ack();
  a.start('second');
  a.usage('second', 20);
  a.usage('first', 999);
  a.end('second');
  expect(a.phases().slice(-2)).toMatchObject([
    { operationId: 'two', data: { phase: 'running', beforeTokens: 45 } },
    { operationId: 'two', data: { phase: 'failed', trigger: 'manual', beforeTokens: 45, afterTokens: 20 } },
  ]);
  expect(a.ends().at(-1)?.data).toMatchObject({ outcome: 'error', compacted: false });
  expect(a.events.filter(e => e.kind === 'usage').at(-1)?.data.scope).toBe('compaction');
});

it.each([true, false])('通知先于命令应答，必须等待应答且拒绝优先 (accepted=%s)', async accepted => {
  const a = await fixture().open();
  await a.s.compact!({ operationId: 'early' });
  a.start('t');
  a.item('t', 'c');
  a.end('t');
  expect(a.ends()).toHaveLength(0);
  expect(a.phases()).toHaveLength(1);
  a.item('t', 'c', 'completed', { error: { message: 'late' } });
  a.end('t', 'failed');
  if (accepted) a.ack();
  else a.w.reject(a.request());
  await tick();
  expect(a.phases().map(e => [e.operationId, e.data.phase])).toEqual([
    ['early', 'running'], ['early', accepted ? 'done' : 'failed'],
  ]);
  if (!accepted) expect(a.phases()[1].data.error?.code).toBe('INVALID_ARGUMENT');
  expect(a.ends().map(e => e.data.compacted)).toEqual([accepted]);
});

type Active = Awaited<ReturnType<ReturnType<typeof fixture>['open']>>;

it.each<[string, (a: Active) => void]>([
  ['缺少条目', () => {}],
  ['只有 started', a => a.item('t', 'i', 'started')],
  ['别轮条目', a => a.item('other', 'i')],
  ['缺轮号的孤立 completed', a => a.item(undefined, 'i')],
  ['两端都没有轮号', a => { a.item(undefined, 'i', 'started'); a.item(undefined, 'i'); }],
  ['条目编号冲突', a => { a.item('t', 'i', 'started'); a.item('t', 'old'); }],
  ['缺轮号且编号冲突', a => { a.item('t', 'i', 'started'); a.item(undefined, 'old'); }],
  ['已知条目不能由匿名通知结束', a => { a.item('t', 'i', 'started'); a.item('t'); }],
  ['旧版 thread/compacted', a => a.notify('thread/compacted', { turnId: 't' })],
  ['拒绝后重复成功', a => { a.item('t', 'i', 'completed', { status: 'declined' }); a.item('t', 'i'); }],
  ['条目失败', a => a.item('t', 'i', 'completed', { status: 'failed' })],
  ['条目错误', a => a.item('t', 'i', 'completed', { error: { message: 'broken' } })],
  ['最终错误', a => { a.item('t', 'i'); a.notify('error', { turnId: 't', willRetry: false, error: {} }); }],
  ['只有文本增量的普通轮', a => {
    a.notify('item/agentMessage/delta', { turnId: 't', itemId: 'm', delta: 'hello' });
    a.item('t', 'i');
  }],
  ['用户普通轮混入压缩', a => {
    a.notify('item/started', { turnId: 't', item: { type: 'userMessage', id: 'u' } });
    a.item('t', 'i');
  }],
])('不能确认本次压缩时只发一次失败：%s', async (_, send) => {
  const a = await fixture().open();
  await a.s.compact!({ operationId: 'bad' });
  a.ack();
  a.start('t');
  send(a);
  a.end('t');
  a.item('t', 'i');
  a.end('t');
  expect(a.phases().map(e => [e.operationId, e.data.phase])).toEqual([['bad', 'running'], ['bad', 'failed']]);
  expect(a.ends().map(e => e.data.outcome)).toEqual(['error']);
  expect(a.ends()[0].data.compacted).toBe(false);
  expect(JSON.stringify(a.events)).not.toContain('compact_boundary');
});

it.each<[string, (a: Active) => void]>([
  ['条目始末同号，缺少完成通知轮号', a => { a.start('t'); a.item('t', 'i', 'started'); a.item(undefined, 'i'); }],
  ['明确轮号的匿名旧条目', a => { a.start('t'); a.item('t'); }],
  ['条目先到再绑定回合', a => { a.item('t', 'i', 'started'); a.start('t'); a.item('t', 'i'); }],
  ['只有明确关联的始末条目和回合终态', a => { a.item('t', 'i', 'started'); a.item('t', 'i'); }],
  ['迟到的外轮 started 不占用本轮条目', a => { a.item('old', 'j', 'started'); a.start('t'); a.item('t', 'i'); }],
  ['另一个条目先结束', a => { a.start('t'); a.item('t', 'i', 'started'); a.item('t', 'j'); a.item('t', 'i'); }],
])('有原生关联证据时兼容：%s', async (_, send) => {
  const a = await fixture().open();
  await a.s.compact!({ operationId: 'ok' });
  a.ack();
  send(a);
  a.end('t');
  expect(a.phases().map(e => [e.operationId, e.data.phase])).toEqual([['ok', 'running'], ['ok', 'done']]);
  expect(a.ends().map(e => e.data.compacted)).toEqual([true]);
});

it('无号、冲突或外轮终态都不能关闭本轮，来晚的成功条目不能翻转失败', async () => {
  const a = await fixture().open();
  await a.s.compact!({ operationId: 'terminal' });
  a.ack();
  a.start('t');
  a.item('t', 'i');
  a.end();
  a.end('other');
  a.notify('turn/completed', { turnId: 't', turn: { id: 'other', status: 'completed' } });
  expect(a.ends()).toHaveLength(0);
  a.end('t', 'failed');
  a.end('t');
  expect(a.ends().map(e => e.data.outcome)).toEqual(['error']);
  expect(a.phases()[1]).toMatchObject({ operationId: 'terminal', data: { phase: 'failed' } });
});

it.each([null, undefined, 0, 99])('普通轮 tokenUsage.last.totalTokens=%s 透传到原生压缩帧', async totalTokens => {
  const a = await fixture().open();
  await a.s.prompt({ turnId: 'p', messages: [{ messageId: 'm', source: 'user', content: [{ type: 'text', text: '普通' }] }] });
  a.notify('thread/tokenUsage/updated', { turnId: 'prompt-1', tokenUsage: { last: { totalTokens }, modelContextWindow: 400000 } });
  a.item('prompt-1', 'auto', 'started');
  a.item('prompt-1', 'auto');
  a.end('prompt-1');
  const frames = a.events.filter(e => e.kind === 'message').map(e => e.data as Json);
  const boundary = frames.find(f => f.subtype === 'compact_boundary');
  expect(boundary).toBeDefined();
  if (totalTokens == null) expect(boundary!.compact_metadata).not.toHaveProperty('pre_tokens');
  else expect(boundary!.compact_metadata.pre_tokens).toBe(totalTokens);
});

it('普通轮自动压缩不带标记，隔轮旧通知不能冒充新的手动命令或自发轮', async () => {
  const a = await fixture().open();
  await a.s.compact!({ operationId: 'old' });
  a.ack();
  a.start('old');
  a.item('old', 'i');
  a.end('old');
  await a.s.prompt({ turnId: 'p', messages: [{ messageId: 'm', source: 'user', content: [{ type: 'text', text: '普通' }] }] });
  a.item('prompt-1', 'auto', 'started');
  a.item('prompt-1', 'auto');
  a.end('prompt-1');
  a.start('old');
  expect(a.events.filter(e => e.kind === 'turn.start')).toHaveLength(2);
  expect(a.phases().slice(2)).toEqual([
    { kind: 'compaction', data: { trigger: 'auto', phase: 'running' } },
    { kind: 'compaction', data: { trigger: 'auto', phase: 'done' } },
  ]);
  await a.s.compact!({ operationId: 'new' });
  a.ack();
  a.start('old');
  a.item('old', 'i');
  a.end('old');
  a.item('prompt-1', 'auto');
  a.end('prompt-1');
  expect(a.ends()).toHaveLength(2);
  a.start('new');
  a.item('old', 'i');
  a.end('old');
  a.end('new');
  expect(a.phases().at(-1)).toMatchObject({ operationId: 'new', data: { phase: 'failed' } });
  expect(a.ends().map(e => e.data.compacted)).toEqual([true, false, false]);
});

it('focus 注入期间的通知不能绑定，此时拒绝不发压缩命令', async () => {
  const a = await fixture().open();
  a.w.hold.add(inject);
  await a.s.compact!({ operationId: 'inject', focus: '保留' });
  a.usage('previous', 80);
  a.start('late');
  a.item('late', 'c');
  a.end('late');
  expect(a.ends()).toHaveLength(0);
  a.w.reject(a.w.calls(inject)[0]);
  await tick();
  expect(a.w.calls(compact)).toHaveLength(0);
  expect(a.phases()[1]).toMatchObject({ operationId: 'inject', data: { phase: 'failed', error: { code: 'INVALID_ARGUMENT' } } });
});

it('ack 不等于成功，拒绝同栈的成功通知不能绕过拒绝', async () => {
  const a = await fixture().open();
  await a.s.compact!({ operationId: 'reject' });
  a.w.reject(a.request());
  a.start('late');
  a.item('late', 'c');
  a.end('late');
  await tick();
  expect(a.ends()).toHaveLength(1);
  expect(a.phases()[1]).toMatchObject({ operationId: 'reject', data: { phase: 'failed', error: { code: 'INVALID_ARGUMENT' } } });
});

it('池内两个租户使用相同回合和条目编号，子线程或另一租户的成功不能补齐本轮', async () => {
  const f = fixture();
  const [a, b] = await Promise.all([f.open('a'), f.open('b')]);
  expect(f.workers).toHaveLength(1);
  expect(a.threadId).not.toBe(b.threadId);
  await a.s.compact!({ operationId: 'tenant-a' });
  await b.s.compact!({ operationId: 'tenant-b' });
  b.ack();
  a.ack();
  a.start('t');
  b.start('t');
  a.item('t', 'i', 'started');
  const sub = thread(a.w, 'subagent');
  sub.item('t', 'i');
  sub.end('t');
  b.item('t', 'i');
  b.end('t');
  expect(a.ends()).toHaveLength(0);
  expect(b.phases()[1]).toMatchObject({ operationId: 'tenant-b', data: { phase: 'done' } });
  a.end('t');
  expect(a.phases()[1]).toMatchObject({ operationId: 'tenant-a', data: { phase: 'failed' } });
  expect(a.w.calls(interrupt)).toHaveLength(0);
});

it('池内同名轮号和条目号先后出现时各自独立，不能跨线程判为重放', async () => {
  const f = fixture();
  const a = await f.open('a'), b = await f.open('b');
  expect(a.w).toBe(b.w);
  for (const ref of [a, b]) {
    await ref.s.compact!({ operationId: ref.threadId });
    ref.ack();
    ref.start('t');
    ref.item('t', 'i', 'started');
    ref.item(undefined, 'i');
    ref.end('t');
    expect(ref.phases()[1]).toMatchObject({ operationId: ref.threadId, data: { phase: 'done' } });
  }
});

it('共享池取消只等待和中断本线程晚到的回合号，另一租户仍能完成', async () => {
  const f = fixture();
  const a = await f.open('a'), b = await f.open('b');
  await a.s.compact!({ operationId: 'cancel' });
  await b.s.compact!({ operationId: 'keep' });
  a.ack();
  b.ack();
  b.start('b');
  await a.s.interrupt();
  await a.s.interrupt();
  expect(a.w.calls(interrupt)).toHaveLength(0);
  a.start('a');
  a.start('a');
  expect(a.w.calls(interrupt).map(m => m.params)).toEqual([{ threadId: a.threadId, turnId: 'a' }]);
  a.item('a', 'i');
  a.end('a');
  expect(a.phases()[1]).toMatchObject({ operationId: 'cancel', data: { phase: 'failed' } });
  expect(a.ends()[0].data).toMatchObject({ outcome: 'interrupted', compacted: false });
  await a.s.close();
  expect(a.w.calls('thread/unsubscribe').map(m => m.params.threadId)).toEqual([a.threadId]);
  expect(a.w.stops).toBe(0);
  b.item('b', 'i');
  b.end('b');
  expect(b.phases()[1]).toMatchObject({ operationId: 'keep', data: { phase: 'done' } });
  expect(b.w).toBe(a.w);
});

it('压缩超时只回收本租户，超时后的迟到通知不能翻转结果或清理同池等待者', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = fixture({ compact: 40, cancel: 10 });
  const a = await f.open('a'), b = await f.open('b');
  await a.s.compact!({ operationId: 'timeout' });
  a.ack();
  a.start('a');
  a.item('a', 'i');
  await vi.advanceTimersByTimeAsync(20);
  await b.s.compact!({ operationId: 'keep' });
  b.ack();
  b.start('b');
  await vi.advanceTimersByTimeAsync(20);
  expect(a.w.calls(interrupt).map(m => m.params)).toEqual([{ threadId: a.threadId, turnId: 'a' }]);
  expect(a.ends()).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(10);
  expect(a.phases()[1]).toMatchObject({ operationId: 'timeout', data: { phase: 'failed', error: { code: 'TIMEOUT' } } });
  expect(a.ends()[0].data).toMatchObject({ outcome: 'error', compacted: false });
  expect(a.w.calls('thread/unsubscribe').map(m => m.params.threadId)).toEqual([a.threadId]);
  expect(a.w.stops).toBe(0);
  a.end('a');
  expect(a.ends()).toHaveLength(1);
  b.item('b', 'i');
  b.end('b');
  expect(b.phases()[1]).toMatchObject({ operationId: 'keep', data: { phase: 'done' } });
});

it('进程退出时未应答的压缩也失败，重启后旧管道不能结束同名线程', async () => {
  const f = fixture();
  const a = await f.open();
  await a.s.compact!({ operationId: 'crash' });
  a.start('old');
  a.item('old', 'i');
  a.w.exit();
  await tick();
  expect(a.phases()[1]).toMatchObject({ operationId: 'crash', data: { phase: 'failed', error: { code: 'ENGINE_UNAVAILABLE' } } });
  expect(a.events.slice(-2)).toMatchObject([
    { kind: 'turn.end', data: { outcome: 'error', compacted: false } },
    { kind: 'exit', data: { reason: 'crashed' } },
  ]);
  const b = await f.open('a', 'delegate', a.s.native!);
  expect(f.workers).toHaveLength(2);
  expect(b.threadId).toBe(a.threadId);
  await b.s.compact!({ operationId: 'restart' });
  b.ack();
  b.start('new');
  a.ack();
  a.item('new', 'i');
  a.end('new');
  expect(b.ends()).toHaveLength(0);
  b.item('new', 'i');
  b.end('new');
  expect(b.phases()[1]).toMatchObject({ operationId: 'restart', data: { phase: 'done' } });
  expect(a.ends()).toHaveLength(1);
});

it.each(['failed', 'interrupted', 'inProgress', 'turn-error'])('条目已完成但原生终态为 %s 时不能成功', async status => {
  const a = await fixture().open();
  await a.s.compact!({ operationId: 'end' });
  a.ack();
  a.start('t');
  a.item('t', 'i');
  if (status === 'turn-error') a.end('t', 'completed', { message: 'quota' });
  else a.end('t', status);
  expect(a.phases()[1]).toMatchObject({ operationId: 'end', data: { phase: 'failed' } });
  expect(a.ends()[0].data).toMatchObject({ compacted: false, outcome: status === 'interrupted' ? 'interrupted' : 'error' });
  if (status === 'turn-error') expect(a.phases()[1].data.error?.code).toBe('QUOTA_EXCEEDED');
});

it('早到的缺项终态不能覆盖真实 RPC 拒绝原因', async () => {
  const a = await fixture().open();
  await a.s.compact!({ operationId: 'reject' });
  a.start('t');
  a.end('t');
  a.w.reject(a.request());
  await tick();
  expect(a.phases()[1]).toMatchObject({ operationId: 'reject', data: { phase: 'failed', error: { code: 'INVALID_ARGUMENT' } } });
});

it('同一线程复用条目号时，无轮号的晚到 completed 不足以判成功', async () => {
  const a = await fixture().open();
  for (const id of ['one', 'two', 'three']) {
    await a.s.compact!({ operationId: id });
    a.ack();
    a.start(id);
    a.item(id, 'reused', 'started');
    a.item(id === 'two' ? undefined : id, 'reused');
    a.end(id);
  }
  expect(a.ends().map(e => e.data.compacted)).toEqual([true, false, true]);
});

it('注入期间已出现的旧回合重发整组通知，不能成为新命令的回合', async () => {
  const a = await fixture().open();
  a.w.hold.add(inject);
  await a.s.compact!({ operationId: 'fresh', focus: '保留' });
  a.start('old');
  a.end('old');
  a.w.reply(a.w.calls(inject)[0]);
  await tick();
  a.ack();
  a.start('old');
  a.item('old', 'c');
  a.end('old');
  expect(a.ends()).toHaveLength(0);
  a.start('fresh');
  a.end('fresh');
  expect(a.phases()[1]).toMatchObject({ operationId: 'fresh', data: { phase: 'failed' } });
});

it('同一池进程热续接同一线程，旧轮重复通知不能抢占新命令', async () => {
  const f = fixture();
  const a = await f.open();
  await a.s.compact!({ operationId: 'old' });
  a.ack();
  a.start('past');
  a.item('past', 'c');
  a.end('past');
  await a.s.close();
  const b = await f.open('b', 'delegate', a.s.native!);
  expect(b.w).toBe(a.w);
  await b.s.compact!({ operationId: 'new' });
  b.ack();
  a.start('past');
  a.item('past', 'c');
  a.end('past');
  expect(b.ends()).toHaveLength(0);
  b.start('fresh');
  b.item('fresh', 'c');
  b.end('fresh');
  expect(b.phases()[1]).toMatchObject({ operationId: 'new', data: { phase: 'done' } });
});

it('新进程续接时排除 thread/resume 已返回的历史轮号', async () => {
  const a = await fixture().open('resume', 'chat', { kind: 'thread', id: 'resume' });
  await a.s.compact!({ operationId: 'fresh' });
  a.ack();
  a.start('history-turn');
  a.item('history-turn', 'old');
  a.end('history-turn');
  expect(a.ends()).toHaveLength(0);
  a.start('fresh');
  a.item('fresh', 'new');
  a.end('fresh');
  expect(a.phases()[1]).toMatchObject({ operationId: 'fresh', data: { phase: 'done' } });
});

it('孤立的 completed 不能建立新回合，显式轮号的兼容格式仍有效', async () => {
  const a = await fixture().open();
  await a.s.compact!({ operationId: 'explicit' });
  a.ack();
  a.item('old', 'i');
  a.end('old');
  expect(a.ends()).toHaveLength(0);
  a.notify('turn/started', { turnId: 't', turn: { status: 'inProgress' } });
  a.item('t', 'i');
  a.notify('turn/completed', { turnId: 't', turn: { status: 'completed' } });
  expect(a.ends().map(e => e.data.compacted)).toEqual([true]);
});

it('原生回合已被接受但命令被拒绝，隔轮重发也不能再接受该轮', async () => {
  const a = await fixture().open();
  await a.s.compact!({ operationId: 'old' });
  a.start('old');
  a.w.reject(a.request());
  await tick();
  await a.s.compact!({ operationId: 'middle' });
  a.ack();
  a.start('middle');
  a.end('middle');
  await a.s.compact!({ operationId: 'new' });
  a.ack();
  a.start('old');
  a.item('old', 'i');
  a.end('old');
  expect(a.ends()).toHaveLength(2);
  a.start('new');
  a.item('new', 'i');
  a.end('new');
  expect(a.phases().at(-1)).toMatchObject({ operationId: 'new', data: { phase: 'done' } });
});

it('普通轮中自动压缩的条目编号也不能被无轮号的手动完成复用', async () => {
  const a = await fixture().open();
  a.start('spontaneous');
  a.item('spontaneous', 'same');
  a.end('spontaneous');
  await a.s.compact!({ operationId: 'manual' });
  a.ack();
  a.start('t');
  a.item('t', 'same', 'started');
  a.item(undefined, 'same');
  a.end('t');
  expect(a.phases()[0]).toEqual({ kind: 'compaction', data: { trigger: 'auto', phase: 'done' } });
  expect(a.phases().at(-1)).toMatchObject({ operationId: 'manual', data: { phase: 'failed' } });
});

it('ACK 超时后的迟到响应不能替下一次命令应答', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const a = await fixture().open();
  await a.s.compact!({ operationId: 'old' });
  const previous = a.request();
  a.start('old');
  a.item('old', 'i');
  a.end('old');
  await vi.advanceTimersByTimeAsync(30000);
  expect(a.phases()[1]).toMatchObject({ operationId: 'old', data: { phase: 'failed', error: { code: 'TIMEOUT' } } });
  await a.s.compact!({ operationId: 'new' });
  a.start('new');
  a.item('new', 'i');
  a.end('new');
  a.w.reply(previous);
  expect(a.ends()).toHaveLength(1);
  a.ack();
  expect(a.phases()[3]).toMatchObject({ operationId: 'new', data: { phase: 'done' } });
});

it.each(['timeout', 'cancel'])('注入期间 %s 后不能再发压缩命令', async mode => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const a = await fixture({ compact: 10, cancel: 30 }).open();
  a.w.hold.add(inject);
  await a.s.compact!({ focus: '目标', operationId: 'pending' });
  if (mode === 'timeout') await vi.advanceTimersByTimeAsync(10);
  else await a.s.interrupt();
  a.w.reply(a.w.calls(inject)[0]);
  await tick();
  expect(a.w.calls(compact)).toHaveLength(0);
  expect(a.phases()[1]).toMatchObject({ operationId: 'pending', data: { phase: 'failed' } });
  expect(a.ends()[0].data.outcome).toBe(mode === 'timeout' ? 'error' : 'interrupted');
});

it('并发手动请求不能覆盖正在运行的标记，后续无标记调用不会继承', async () => {
  const a = await fixture().open();
  await a.s.compact!({ operationId: '' });
  await expect(a.s.compact!({ operationId: 'other' })).rejects.toMatchObject({ code: 'CONFLICT' });
  a.ack();
  a.start('one');
  a.item('one', 'c');
  a.end('one');
  expect(a.phases().map(e => e.operationId)).toEqual(['', '']);
  await a.s.compact!({});
  a.ack();
  a.start('two');
  a.end('two');
  for (const e of a.phases().slice(2)) expect(e).not.toHaveProperty('operationId');
  expect(a.ends().map(e => e.data.compacted)).toEqual([true, false]);
});

it.each(['item', 'usage'])('空闲时已收到的 %s 所属回合不能被新命令认领', async kind => {
  const a = await fixture().open();
  if (kind === 'item') a.item('old', 'old-item', 'started');
  else a.usage('old', 40);
  await a.s.compact!({ operationId: 'fresh' });
  a.ack();
  a.start('old');
  a.item('old', 'old-item');
  a.end('old');
  expect(a.ends()).toHaveLength(0);
  a.start('fresh');
  a.item('fresh', 'fresh-item');
  a.end('fresh');
  expect(a.phases()[1]).toMatchObject({ operationId: 'fresh', data: { phase: 'done' } });
});

it('用量早于自发轮开始不影响自动压缩', async () => {
  const a = await fixture().open();
  a.usage('spontaneous', 80);
  a.start('spontaneous');
  a.item('spontaneous', 'i');
  a.end('spontaneous');
  expect(a.phases()).toEqual([{ kind: 'compaction', data: { trigger: 'auto', phase: 'done' } }]);
});

it('只有条目始末和回合终态时，不得丢失其间的原生错误和用量', async () => {
  const a = await fixture().open();
  await a.s.compact!({ operationId: 'native-error' });
  a.ack();
  a.item('t', 'i', 'started');
  a.usage('t', 42);
  a.notify('error', { turnId: 't', willRetry: false, error: { message: 'quota' } });
  a.item('t', 'i');
  a.end('t');
  expect(a.phases()[1]).toMatchObject({ operationId: 'native-error',
    data: { phase: 'failed', afterTokens: 42, error: { code: 'QUOTA_EXCEEDED' } } });
});

it('有明确的压缩条目 started、无条目 completed，原生轮结束即失败', async () => {
  const a = await fixture().open();
  await a.s.compact!({ operationId: 'missing' });
  a.ack();
  a.item('t', 'i', 'started');
  a.end('t');
  a.item('t', 'i');
  a.end('t');
  expect(a.phases()[1]).toMatchObject({ operationId: 'missing', data: { phase: 'failed' } });
  expect(a.ends().map(e => e.data.compacted)).toEqual([false]);
});

it.each(['resume', 'idle', 'sibling'])('历史超窗 %s，旧轮无 turn/started 的整组重发不能充当新压缩', async source => {
  const f = fixture();
  const b = await f.open('b');
  b.w.hold.add('thread/resume');
  const opening = f.open('a', 'delegate', { kind: 'thread', id: 'resumed' });
  await tick();
  const turns = source === 'resume' ? Array.from({ length: 257 }, (_, i) => ({ id: i ? 'past-' + i : 'old' })) : [];
  b.w.reply(b.w.calls('thread/resume')[0], { thread: { id: 'resumed', turns } });
  const a = await opening;
  expect(a.w).toBe(b.w);
  if (source !== 'resume') a.usage('old', 100);
  if (source === 'idle') for (let i = 0; i < 1100; i++) a.usage('idle-' + i, 80);
  await a.s.compact!({ operationId: 'fresh' });
  a.ack();
  if (source === 'sibling') for (let i = 0; i < 1100; i++) b.usage('other-' + i, 80);
  a.item('old', 'old-item', 'started');
  a.item('old', 'old-item');
  a.end('old');
  expect(a.phases().map(e => e.data.phase)).toEqual(['running']);
  expect(a.ends()).toHaveLength(0);
  // 不要求 turn/started。真正属于这次操作的同号始末条目和轮终态仍须能成功。
  a.item('new', 'new-item', 'started');
  a.item('new', 'new-item');
  a.end('new');
  expect(a.phases()[1]).toMatchObject({ operationId: 'fresh', data: { phase: 'done' } });
  expect(a.ends().map(e => e.data.compacted)).toEqual([true]);
  expect(b.phases()).toHaveLength(0);
  expect(a.w.calls(interrupt)).toHaveLength(0);
});

it('超窗后重用旧条目编号，无轮号的 completed 仍不能确认本轮', async () => {
  const a = await fixture().open();
  a.item('old', 'same');
  for (let i = 0; i < 1100; i++) a.usage('prior-' + i, 1);
  await a.s.compact!({ operationId: 'fresh' });
  a.ack();
  a.start('new');
  a.item('new', 'same', 'started');
  a.item(undefined, 'same');
  a.end('new');
  expect(a.phases()[1]).toMatchObject({ operationId: 'fresh', data: { phase: 'failed' } });
  expect(a.ends().map(e => e.data.compacted)).toEqual([false]);
});

it.each(['interrupt', 'close'] as const)('%s 已知和未知回合号分别有界，只中断本线程', async action => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  for (const known of [true, false]) {
    const f = fixture({ compact: 40, cancel: 10 });
    const a = await f.open('a'), b = await f.open('b');
    expect(a.w).toBe(b.w);
    await a.s.compact!({ operationId: action });
    a.ack();
    if (known) a.start('a');
    await vi.advanceTimersByTimeAsync(5);
    const stopped = a.s[action]();
    const budget = known ? 10 : 35;
    await vi.advanceTimersByTimeAsync(budget - 1);
    expect(a.ends()).toHaveLength(0);
    await b.s.compact!({ operationId: 'keep' });
    b.ack();
    b.start('b');
    await vi.advanceTimersByTimeAsync(1);
    expect(a.phases()[1]).toMatchObject({ operationId: action, data: { phase: 'failed' } });
    expect(a.ends().map(e => e.data)).toMatchObject([{ outcome: 'interrupted', compacted: false }]);
    expect(a.w.calls(interrupt).map(m => m.params)).toEqual(known ? [{ threadId: a.threadId, turnId: 'a' }] : []);
    await stopped;
    await a.s.close();
    expect(a.w.calls('thread/unsubscribe').map(m => m.params.threadId)).toEqual([a.threadId]);
    expect(a.w.stops).toBe(0);
    a.start('too-late');
    a.end('too-late');
    expect(a.ends()).toHaveLength(1);
    b.item('b', 'i');
    b.end('b');
    expect(b.phases()[1]).toMatchObject({ operationId: 'keep', data: { phase: 'done' } });
    await b.s.close();
  }
});

it.each(['interrupt', 'close'] as const)('%s 等不到原生轮号时不等满默认压缩时限', async action => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const a = await fixture().open();
  await a.s.compact!({ operationId: 'bounded' });
  a.ack();
  const stopped = a.s[action]();
  await vi.advanceTimersByTimeAsync(4999);
  expect(a.ends()).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(a.ends().map(e => e.data.outcome)).toEqual(['interrupted']);
  expect(a.w.calls(interrupt)).toHaveLength(0);
  await stopped;
});

it('取消时尚未拿到轮号，等号窗口内迟到的轮号只中断一次', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const a = await fixture({ compact: 600, cancel: 40 }).open();
  await a.s.compact!({ operationId: 'late' });
  a.ack();
  await a.s.interrupt();
  await vi.advanceTimersByTimeAsync(80);
  expect(a.ends()).toHaveLength(0);
  a.start('real');
  a.start('real');
  expect(a.w.calls(interrupt).map(m => m.params)).toEqual([{ threadId: a.threadId, turnId: 'real' }]);
  await vi.advanceTimersByTimeAsync(40);
  expect(a.ends().map(e => e.data.outcome)).toEqual(['interrupted']);
});

it('续接历史中的压缩条目号只能凭新轮的显式编号再次确认', async () => {
  const f = fixture();
  const b = await f.open('b');
  b.w.hold.add('thread/resume');
  const opening = f.open('a', 'delegate', { kind: 'thread', id: 'resumed' });
  await tick();
  const turns = [{ id: 'old', items: [{ type: 'contextCompaction', id: 'same' }] },
    ...Array.from({ length: 256 }, (_, i) => ({ id: 'past-' + i }))];
  b.w.reply(b.w.calls('thread/resume')[0], { thread: { id: 'resumed', turns } });
  const a = await opening;
  for (const id of ['ambiguous', 'explicit']) {
    await a.s.compact!({ operationId: id });
    a.ack();
    a.item(id, 'same', 'started');
    a.item(id === 'explicit' ? id : undefined, 'same');
    a.end(id);
  }
  expect(a.ends().map(e => e.data.compacted)).toEqual([false, true]);
});

it('热续接早于近期缓存的线程，其他租户归还后旧轮号仍不可认领', async () => {
  const f = fixture();
  const keeper = await f.open('keeper');
  const a = await f.open('a');
  a.usage('old', 100);
  await a.s.close();
  for (let i = 0; i < 20; i++) {
    const other = await f.open('other-' + i);
    expect(other.w).toBe(a.w);
    other.usage('fresh', 100);
    await other.s.close();
  }
  const resumed = await f.open('next', 'delegate', a.s.native!);
  expect(resumed.w).toBe(keeper.w);
  await resumed.s.compact!({ operationId: 'resumed' });
  resumed.ack();
  for (const id of ['old', 'fresh']) {
    resumed.item(id, id, 'started');
    resumed.item(id, id);
    resumed.end(id);
    expect(resumed.ends()).toHaveLength(id === 'old' ? 0 : 1);
  }
  expect(resumed.phases()[1]).toMatchObject({ operationId: 'resumed', data: { phase: 'done' } });
});

it('命令被拒绝前只见到条目开始，整组重发也不能绑定下一命令', async () => {
  const a = await fixture().open();
  await a.s.compact!({ operationId: 'rejected' });
  a.item('old', 'i', 'started');
  a.w.reject(a.request());
  await tick();
  expect(a.phases()[1].data.error?.code).toBe('INVALID_ARGUMENT');
  await a.s.compact!({ operationId: 'next' });
  a.ack();
  a.item('old', 'i', 'started');
  a.item('old', 'i');
  a.end('old');
  expect(a.ends()).toHaveLength(1);
  a.start('new');
  a.item('new', 'i');
  a.end('new');
  expect(a.ends().map(e => e.data.compacted)).toEqual([false, true]);
});

it.each([true, false])('同一条目号又出现于外轮，缺轮号的完成不能判成功 (先见外轮=%s)', async earlier => {
  const a = await fixture().open();
  await a.s.compact!({ operationId: 'ambiguous' });
  a.ack();
  a.start('new');
  a.item('new', 'shared', 'started');
  if (earlier) a.item('old', 'shared');
  a.item(undefined, 'shared');
  if (!earlier) a.item('old', 'shared');
  a.end('new');
  expect(a.phases()[1]).toMatchObject({ operationId: 'ambiguous', data: { phase: 'failed' } });
  expect(a.ends().map(e => e.data.compacted)).toEqual([false]);
});

it('未应答前已收齐终态，之后的外轮条目不改变冻结的结果', async () => {
  const a = await fixture().open();
  await a.s.compact!({ operationId: 'early' });
  a.start('new');
  a.item('new', 'shared', 'started');
  a.item(undefined, 'shared');
  a.end('new');
  a.item('other', 'shared');
  expect(a.ends()).toHaveLength(0);
  a.ack();
  expect(a.ends().map(e => e.data.compacted)).toEqual([true]);
});

it.each(['interrupt', 'close'] as const)('%s 在两个截止点前拿到轮号，完整保留中断时限', async action => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const a = await fixture({ compact: 5001, cancel: 40 }).open();
  await a.s.compact!({ operationId: action });
  a.ack();
  const stopped = a.s[action]();
  await vi.advanceTimersByTimeAsync(4999);
  a.start('late');
  a.start('late');
  expect(a.w.calls(interrupt).map(m => m.params)).toEqual([{ threadId: a.threadId, turnId: 'late' }]);
  await vi.advanceTimersByTimeAsync(39);
  expect(a.ends()).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(a.ends().map(e => e.data)).toMatchObject([{ outcome: 'interrupted', compacted: false }]);
  await stopped;
});

it('命令内孤立终态先到，随后重放不能成为中断目标', async () => {
  const a = await fixture().open();
  await a.s.compact!({ operationId: 'waiting' });
  a.ack();
  a.end('stale');
  await a.s.interrupt();
  a.item('stale', 'i', 'started');
  a.item('stale', 'i');
  a.end('stale');
  expect(a.w.calls(interrupt)).toHaveLength(0);
  expect(a.ends()).toHaveLength(0);
  a.start('real');
  expect(a.w.calls(interrupt).map(m => m.params)).toEqual([{ threadId: a.threadId, turnId: 'real' }]);
  a.end('real', 'interrupted');
  expect(a.ends().map(e => e.data.outcome)).toEqual(['interrupted']);
});
