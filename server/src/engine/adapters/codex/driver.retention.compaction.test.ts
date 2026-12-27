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

type Lab = ReturnType<typeof fixture>;
type Session = Awaited<ReturnType<Lab['open']>>;
const past = (id: string, length: number) => Array.from({ length }, (_, i) =>
  ({ id: i ? id + '-' + i : id, status: 'completed', error: null, items: [] as Json[] }));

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
async function idle(a: Session, id: string) {
  const offset = starts(a).length;
  a.start(id);
  const unexpected = starts(a).slice(offset);
  let prompt = 'accepted';
  try {
    await a.s.prompt({ turnId: 'input', messages: [{ messageId: 'm', source: 'user',
      content: [{ type: 'text', text: 'ordinary' }] }] });
  } catch (error: any) { prompt = error?.code ?? error?.error?.code ?? String(error); }
  const sent = a.w.calls('turn/start').filter(m => m.params.threadId === a.threadId).length;
  a.end(sent ? 'prompt-1' : id);
  return { unexpected, prompt, sent };
}
const free = { unexpected: [], prompt: 'accepted', sent: 1 };

for (const count of [1024, 1025]) it('续接完整历史后迟到首轮不能占用输入 ' + count, async ({ task }) => {
  const f = fixture(), keep = await f.open();
  const turns = past('first', count);
  turns[0]!.items.push({ type: 'agentMessage', id: 'reply', text: 'finished' });
  const a = await resume(f, keep, 'idle', turns);
  const observed = await idle(a, 'first');
  Object.assign(task.meta, observed);
  expect(observed).toEqual(free);
});

for (const fresh of [true, false]) it('空闲自动压缩区分自发与过期通知 fresh=' + fresh, async ({ task }) => {
  const f = fixture(), keep = await f.open();
  const turns = past('first', 1025);
  turns[0]!.items.push({ type: 'contextCompaction', id: 'prior-auto' });
  const a = await resume(f, keep, 'automatic', turns);
  const id = fresh ? 'unseen' : 'first';
  if (fresh) a.usage(id, 100);
  a.start(id);
  const item = fresh ? 'new-auto' : 'prior-auto';
  a.item(id, item, 'started');
  a.item(id, item);
  a.end(id);
  const observed = { starts: starts(a), phases: a.phases().map(e => e.data.trigger + '/' + e.data.phase),
    ends: a.ends().length, tagged: a.phases().some(e => 'operationId' in e) };
  Object.assign(task.meta, observed);
  expect(observed).toEqual({ starts: fresh ? [id] : [], phases: fresh ? ['auto/running', 'auto/done'] : [],
    ends: fresh ? 1 : 0, tagged: false });
});

async function begin(a: Session, operationId: string) {
  await a.s.compact!({ operationId });
  a.ack();
  await tick();
}
function batch(a: Session, id: string, item: string) {
  a.item(id, item, 'started');
  a.item(id, item);
  a.end(id);
}

async function retired() {
  const f = fixture(), keep = await f.open('keep');
  const turns = past('old', 1025);
  turns[0]!.items.push({ type: 'contextCompaction', id: 'same' });
  const peer = await resume(f, keep, 'earlier', past('other', 1025));
  await peer.s.close();
  const prior = await resume(f, keep, 'owner', turns);
  await prior.s.close();
  for (let i = 0; i < 16; i++) {
    const t = await resume(f, keep, 'released-' + i, past('closed-' + i, 1));
    await t.s.close();
  }
  const a = await resume(f, keep, 'owner', []);
  return { f, keep, a };
}

it('另十六线程归还后原线程仍排旧，新线程合法压缩不受影响', async ({ task }) => {
  const { f, keep, a } = await retired();
  const b = await resume(f, keep, 'independent', []);
  expect(a.threadId).not.toBe(b.threadId);
  await begin(a, 'owner-now');
  await begin(b, 'peer-now');
  batch(a, 'old', 'same');
  const oldEnds = a.ends().length;
  batch(b, 'peer-new', 'peer-item');
  batch(a, 'owner-new', 'same');
  const observed = { oldEnds, own: a.ends().map(e => e.data.compacted), peer: b.ends().map(e => e.data.compacted),
    workers: f.workers.length, interrupts: a.w.calls(interrupt).length };
  Object.assign(task.meta, observed);
  expect(observed).toEqual({ oldEnds: 0, own: [true], peer: [true], workers: 1, interrupts: 0 });
  expect(a.phases()[1]).toMatchObject({ operationId: 'owner-now', data: { phase: 'done' } });
  expect(b.phases()[1]).toMatchObject({ operationId: 'peer-now', data: { phase: 'done' } });
});

it('另十六线程归还后空闲重放也不能占用正常输入', async ({ task }) => {
  const { a } = await retired();
  const observed = await idle(a, 'old');
  Object.assign(task.meta, observed);
  expect(observed).toEqual(free);
});

for (const listed of [true, false]) it('更换 RPC 后区分旧管道与新管道同号通知 listed=' + listed, async ({ task }) => {
  const f = fixture(), keep = await f.open('keep');
  const a = await resume(f, keep, 'returning', []);
  await begin(a, 'previous');
  batch(a, 'prior', 'old-item');
  expect(a.ends()[0]!.data.compacted).toBe(true);
  await a.s.close();
  keep.w.exit();
  await tick();
  const next = await f.open('next');
  expect(next.w).not.toBe(keep.w);
  const b = await resume(f, next, 'returning', listed ? past('prior', 1) : []);
  await begin(b, 'current');
  batch(a, 'prior', 'old-item');
  const oldPipe = b.ends().length;
  batch(b, 'prior', 'old-item');
  const newPipe = b.phases().map(e => e.data.phase);
  if (!b.ends().length) batch(b, 'actual-new', 'actual-item');
  Object.assign(task.meta, { listed, oldPipe, newPipe, workers: f.workers.length });
  expect(oldPipe).toBe(0);
  // 新进程未给历史时仅记录同号帧的实际表现，不能凭此判断它是新压缩或重放。
  if (listed) expect(newPipe).toEqual(['running']);
  expect(b.ends()).toHaveLength(1);
});
