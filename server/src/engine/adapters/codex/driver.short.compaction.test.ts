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

const origin = 'same-turn';
const marker = 'same-item';
const complete = () => [{ id: origin, status: 'completed', error: null,
  items: [{ type: 'contextCompaction', id: marker }] }];

function replay(a: Session, full: boolean) {
  if (full) a.item(origin, marker, 'started');
  a.item(origin, marker);
  a.end(origin);
}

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

async function finish(f: Lab, keep: Session, ...sessions: Session[]) {
  const w = keep.w;
  for (const s of sessions) await s.s.close();
  await keep.s.close();
  await f.driver.dispose();
  return { workers: f.workers.length, stops: w.stops, interrupts: w.calls(interrupt).length,
    exit: w.stops === 1 ? await w.exited : undefined };
}
const clean = { workers: 1, stops: 1, interrupts: 0, exit: { code: 0, signal: null } };

for (const n of [15, 16, 17]) for (const listed of [false, true]) for (const full of [false, true]) {
  it('短历史归还 ' + n + ' listed=' + listed + ' full=' + full, async ({ task }) => {
    const f = fixture(), keep = await f.open('keeper');
    const first = await resume(f, keep, 'owner', complete());
    await first.s.close();
    for (let i = 0; i < n; i++) {
      const x = await resume(f, keep, 'released-' + i, past('finished-' + i, 1));
      await x.s.close();
    }
    const a = await resume(f, keep, 'owner', listed ? complete() : []);
    const b = await resume(f, keep, 'neighbor', []);
    expect(a.threadId).toBe(first.threadId);
    expect(a.threadId).not.toBe(b.threadId);
    const releases = a.w.calls('thread/unsubscribe').length;
    if (full) a.start(origin);
    const early = starts(a);
    const gap = full ? await deliver(a, 'gap') : undefined;
    const beforeEnd = a.ends().length;
    replay(a, full);
    const oldEnds = a.ends().length - beforeEnd;
    const oldPhases = a.phases().map(e => e.data.trigger + '/' + e.data.phase);
    const after = await deliver(a, 'after');
    b.start(origin);
    replay(b, true);
    const peer = { starts: starts(b), ends: b.ends().length,
      phases: b.phases().map(e => e.data.trigger + '/' + e.data.phase), input: await deliver(b, 'peer') };
    const shutdown = await finish(f, keep, a, b);
    const observed = { releases, early, gap, oldEnds, oldPhases, after, peer, shutdown };
    Object.assign(task.meta, observed);
    expect(shutdown).toEqual(clean);
    expect(releases).toBe(n + 1);
    expect(peer).toEqual({ starts: [origin], ends: 1, phases: ['auto/running', 'auto/done'], input: 'ok' });
    expect({ early, gap, oldEnds, oldPhases, after }).toEqual({
      early: [], gap: full ? 'ok' : undefined, oldEnds: 0, oldPhases: [], after: 'ok' });
  });
}

for (const source of ['usage', 'item/started', 'item/completed', 'inProgress', 'completed']) {
  it('短历史自发轮 ' + source, async ({ task }) => {
    const f = fixture(), keep = await f.open('keeper');
    const listed = source === 'inProgress' || source === 'completed';
    const a = await resume(f, keep, 'control', listed ? [{ id: origin, status: source, items: [], error: null }] : []);
    if (source === 'usage') a.usage(origin, 7);
    if (source === 'item/started') a.item(origin, marker, 'started');
    if (source === 'item/completed') a.item(origin, marker);
    const prior = starts(a);
    a.start(origin);
    const first = starts(a);
    a.end(origin);
    const ends = a.ends().length;
    a.start('independent');
    const fresh = starts(a).at(-1);
    a.end('independent');
    const freshEnds = a.ends().length - ends;
    const input = await deliver(a, 'ordinary');
    const shutdown = await finish(f, keep, a);
    const observed = { prior, first, ends, fresh, freshEnds, input, shutdown };
    Object.assign(task.meta, observed);
    expect(shutdown).toEqual(clean);
    expect({ prior, fresh, freshEnds, input }).toEqual({ prior: [], fresh: 'independent', freshEnds: 1, input: 'ok' });
    const active = source !== 'completed';
    expect({ first, ends }).toEqual({ first: active ? [origin] : [], ends: active ? 1 : 0 });
  });
}
