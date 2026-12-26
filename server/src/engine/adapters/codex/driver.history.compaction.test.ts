import { PassThrough } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { SessionKind } from '@cosyee/shared';
import type { DriverContext, DriverEvent, DriverProcess, DriverStart } from '../../contract.js';
import { testDriverStart } from '../../testing/specFixture.js';
import type { Json } from './common/rpc.js';
import type { Limits } from './common/session.js';
import { createCodexDriver } from './driver.js';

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
  const historyWarnings: Parameters<DriverContext['log']>[] = [];
  const ctx: DriverContext = {
    workDir: cwd, machine: 'local', platform: process.platform, spawn, cli: { command: 'fake-codex', version: '0.175.0' },
    log(...entry) {
      const [level, message] = entry;
      if (level === 'warn' && typeof message === 'string' && message.includes('归属缓存')) historyWarnings.push(entry);
    },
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
  return { driver, open, workers, historyWarnings };
}

type Lab = ReturnType<typeof fixture>;
type Session = Awaited<ReturnType<Lab['open']>>;

async function resume(f: Lab, keep: Session, id: string, turns: Json[]) {
  const w = keep.w, name = 'thread/resume';
  const n = w.calls(name).length;
  w.hold.add(name);
  const opening = f.open('session-' + id, 'delegate', { kind: 'thread', id });
  await tick();
  const request = w.calls(name)[n];
  expect(request?.params.threadId).toBe(id);
  w.reply(request!, { thread: { id, turns } });
  const a = await opening;
  expect(a.w).toBe(w);
  return a;
}

const starts = (a: Session) => a.events.filter(e => e.kind === 'turn.start').map(e => e.data.anchor);

async function deliver(a: Session, key: string) {
  const index = a.w.calls('turn/start').length;
  try {
    await a.s.prompt({ turnId: key, messages: [{ messageId: key, source: 'user',
      content: [{ type: 'text', text: key }] }] });
  } catch (e: any) { return e?.code ?? e?.error?.code ?? String(e); }
  const calls = a.w.calls('turn/start');
  if (calls.length !== index + 1 || calls[index]?.params.threadId !== a.threadId ||
      calls[index]?.params.clientUserMessageId !== key) return 'wire-mismatch';
  const anchor = 'prompt-' + (index + 1);
  if (starts(a).at(-1) !== anchor) return 'anchor-mismatch';
  a.end(anchor);
  return a.ends().at(-1)?.data.outcome;
}

it('续接仅有未结束候选时不占用输入，也不能领走手动命令', async () => {
  const f = fixture(), keep = await f.open();
  const a = await resume(f, keep, 'pending', [{ id: 'prior', status: 'inProgress', items: [] }]);
  expect(starts(a)).toEqual([]);
  expect(await deliver(a, 'first')).toBe('ok');
  await a.s.compact!({ operationId: 'requested' });
  a.ack();
  a.start('prior');
  a.item('prior', 'i');
  a.end('prior');
  expect(a.ends()).toHaveLength(1);
  a.start('fresh');
  a.item('fresh', 'i');
  a.end('fresh');
  expect(a.ends().map(e => e.data.compacted)).toEqual([false, true]);
});

it('实时终态优先于后到的续接快照，不能因同号未结束记录复活', async () => {
  const f = fixture(), keep = await f.open();
  const first = await resume(f, keep, 'owner', []);
  first.usage('past', 8);
  first.end('past');
  await first.s.close();
  const a = await resume(f, keep, 'owner', [{ id: 'past', status: 'inProgress', items: [] }]);
  a.start('past');
  expect(starts(a)).toEqual([]);
  a.start('current');
  a.end('current');
  expect(starts(a)).toEqual(['current']);
  expect(await deliver(a, 'ordinary')).toBe('ok');
});

it('用户输入已发出而应答未到，迟到旧开始仍不能抢占原生轮号', async () => {
  const a = await fixture().open();
  a.end('closed');
  a.w.hold.add('turn/start');
  const pending = a.s.prompt({ turnId: 'user', messages: [{ messageId: 'm', source: 'user',
    content: [{ type: 'text', text: 'now' }] }] });
  await tick();
  const request = a.w.calls('turn/start')[0]!;
  a.start('closed');
  a.end('closed');
  a.w.reply(request, { turn: { id: 'real' } });
  await pending;
  a.end('real');
  expect(starts(a)).toEqual(['real']);
  expect(a.ends()).toHaveLength(1);
});

it.each(['interrupted', 'failed'])('续接历史明确终态 %s 排除旧自发轮', async status => {
  const f = fixture(), keep = await f.open();
  const a = await resume(f, keep, 'past', [{ id: 'closed', status, items: [] }]);
  a.start('closed');
  a.end('closed');
  expect(starts(a)).toEqual([]);
  expect(await deliver(a, 'next')).toBe('ok');
});

// 每次只用一个长标识触及计费边界，不构造大批回合。
const limit = 512 * 1024;

it('单线程历史超额明确失败，保留普通输入与同池租户', async () => {
  const f = fixture(), keep = await f.open();
  const a = await resume(f, keep, 'full', [{ id: 'x'.repeat(limit), status: 'completed', items: [] }]);
  a.start('uncertain');
  expect(starts(a)).toEqual([]);
  await a.s.compact!({ operationId: 'blocked', focus: 'test' });
  await tick();
  expect(a.w.calls(inject)).toHaveLength(0);
  expect(a.w.calls(compact)).toHaveLength(0);
  expect(a.phases()[1]).toMatchObject({ operationId: 'blocked', data: {
    phase: 'failed', error: { code: 'ENGINE_UNAVAILABLE', message: expect.stringContaining('归属缓存') } } });
  expect(a.ends()[0]?.data.compacted).toBe(false);
  expect(await deliver(a, 'unblocked')).toBe('ok');
  await a.s.close();
  expect(keep.w.stops).toBe(0);
  await keep.s.compact!({ operationId: 'peer' });
  keep.ack();
  keep.start('uncertain');
  keep.item('uncertain', 'own');
  keep.end('uncertain');
  expect(keep.ends()[0]?.data.compacted).toBe(true);
  expect(keep.w.calls(interrupt)).toHaveLength(0);
});

it.each(['accept', 'reject', 'early'])('命令期间历史超额只报一次，保留 RPC 结果 %s', async mode => {
  const a = await fixture().open();
  await a.s.compact!({ operationId: 'during' });
  if (mode === 'accept') a.ack();
  a.item('turn', 'x'.repeat(limit), 'started');
  if (mode !== 'accept') expect(a.ends()).toHaveLength(0);
  if (mode === 'reject') a.w.reject(a.request());
  if (mode === 'early') a.ack();
  await tick();
  a.item('turn', 'new');
  a.end('turn');
  expect(a.phases().map(e => e.data.phase)).toEqual(['running', 'failed']);
  expect(a.phases()[1]?.data.error?.code).toBe(mode === 'reject' ? 'INVALID_ARGUMENT' : 'ENGINE_UNAVAILABLE');
  expect(a.ends().map(e => e.data.compacted)).toEqual([false]);
  expect(a.w.calls(interrupt)).toHaveLength(0);
});

it('归还预算耗尽只退役连接，保留旧租户至最后归还', async () => {
  const f = fixture(), keep = await f.open();
  const long = 'x'.repeat(limit - 256);
  for (const name of ['one', 'two']) {
    const a = await resume(f, keep, name, [{ id: long, status: 'completed', items: [] }]);
    await a.s.close();
  }
  const b = await resume(f, keep, 'third', [{ id: 'y'.repeat(512), status: 'completed', items: [] }]);
  await b.s.close();
  keep.w.hold.delete('thread/resume');
  const c = await f.open('next', 'delegate', { kind: 'thread', id: 'new-thread' });
  expect(c.w === keep.w).toBe(false);
  expect(keep.w.stops).toBe(0);
  expect(await deliver(keep, 'incumbent')).toBe('ok');
  await keep.s.close();
  expect(keep.w.stops).toBe(1);
  expect(await keep.w.exited).toEqual({ code: 0, signal: null });
  expect(await deliver(c, 'successor')).toBe('ok');
});

// 每个不同标识各计一次。用一个历史轮填满剩余单位，避免用大量轮次碰边界。
const units = (id: string) => 64 + id.length;
function fill(threadId: string, total: number) {
  const id = 'x'.repeat(total - units(threadId) - units(''));
  return [{ id, status: 'completed', items: [] }];
}

it.each([0, 1])('单线程计费边界 +%i', async extra => {
  const f = fixture(), keep = await f.open();
  const name = 'thread-🧭', turn = 'current', item = 'compact';
  const a = await resume(f, keep, name, fill(name, limit + extra - units(turn) - units(item)));
  await a.s.compact!({ operationId: 'edge' });
  a.ack();
  a.start(turn);
  const expectedWarnings = extra ? [['warn', 'Codex 线程历史超出归属缓存上限，无法确认自发回合或手动压缩']] : [];
  expect(f.historyWarnings).toStrictEqual([]);
  a.item(turn, item, 'started');
  expect(f.historyWarnings).toStrictEqual(expectedWarnings);
  a.item(turn, item);
  a.end(turn);
  expect(f.historyWarnings).toStrictEqual(expectedWarnings);
  expect(a.phases().map(e => e.data.phase)).toEqual(['running', extra ? 'failed' : 'done']);
  expect(a.ends().map(e => e.data.compacted)).toEqual([extra === 0]);
  if (extra) {
    expect(a.phases()[1]).toMatchObject({ operationId: 'edge', data: {
      error: { code: 'ENGINE_UNAVAILABLE', message: expect.stringContaining('归属缓存') } } });
    expect(await deliver(a, 'ordinary')).toBe('ok');
  }
  await a.s.close();
  keep.w.hold.delete('thread/resume');
  const next = await f.open('next', 'delegate', { kind: 'thread', id: 'next-thread' });
  expect(next.w === keep.w).toBe(extra === 0);
  expect(keep.w.stops).toBe(0);
  expect(await deliver(keep, 'incumbent')).toBe('ok');
  expect(await deliver(next, 'successor')).toBe('ok');
  expect(keep.w.calls(interrupt)).toHaveLength(0);
});

it.each([0, 1])('归还累计计费边界 +%i', async extra => {
  const f = fixture(), keep = await f.open();
  // 两份各少 512，再加 1024 或 1025，所有线程都低于各自上限。
  for (const id of ['first', 'second']) {
    const a = await resume(f, keep, id, fill(id, limit - 512));
    await a.s.close();
  }
  // 同一连接取回已有历史再归还，不能重复扣费。
  const again = await resume(f, keep, 'first', []);
  await again.s.close();
  const last = await resume(f, keep, 'last', fill('last', 1024 + extra));
  await last.s.close();
  keep.w.hold.delete('thread/resume');
  const next = await f.open('next', 'delegate', { kind: 'thread', id: 'after-return' });
  expect(next.w === keep.w).toBe(extra === 0);
  expect(keep.w.stops).toBe(0);
  expect(await deliver(keep, 'incumbent')).toBe('ok');
  await keep.s.close();
  expect(keep.w.stops).toBe(extra);
  expect(await deliver(next, 'successor')).toBe('ok');
  expect(keep.w.calls(interrupt)).toHaveLength(0);
});

it('注销回包前保留写锁，交接后排除旧终态', async () => {
  const f = fixture(), keep = await f.open(), id = 'handoff';
  const a = await resume(f, keep, id, []);
  a.end('past');
  const w = keep.w, unsubscribe = 'thread/unsubscribe';
  w.hold.delete('thread/resume');
  w.hold.add(unsubscribe);
  const closing = a.s.close();
  await tick();
  const request = w.calls(unsubscribe)[0];
  try {
    expect(request?.params.threadId).toBe(id);
    await expect(f.open('contender', 'delegate', { kind: 'thread', id })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(w.calls('thread/resume')).toHaveLength(1);
  } finally {
    w.hold.delete(unsubscribe);
    if (request) w.reply(request);
    await closing;
  }
  const b = await resume(f, keep, id, []);
  b.start('past');
  expect(starts(b)).toEqual([]);
  expect(await deliver(b, 'after-handoff')).toBe('ok');
  b.end('past');
  expect(b.ends()).toHaveLength(1);
  expect(w.calls(interrupt)).toHaveLength(0);
});
