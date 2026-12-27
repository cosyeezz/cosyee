import { fileAccountSites } from './claudeAccounts.js';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, getEventListeners } from 'node:events';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { clearTimeout as clearDeadline, setTimeout as deadline } from 'node:timers';
import { expect, it, vi } from 'vitest';
import type { EngineEvent, EngineQueueItem } from '@cosyee/shared';
import { createClaudeAdapter } from '../adapters/claude/index.js';
import { createConformanceDir } from '../conformance/fixture.js';
import { EngineSocketBridge } from '../consumers/bridge.js';
import type { DriverContext } from '../contract.js';
import { currentStartSignal, START_TIMEOUT_MS } from '../runtime/startAttempt.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { seedBlockedHead } from '../testing/blockedHead.js';
import { MainRuntime, type MainRuntimeOptions } from './mainRuntime.js';

// 不带 type 的回执只供测试观察；有 type 的行原样交给 ClaudeCli。
const script = String.raw`
const fs = require('node:fs'), path = require('node:path');
const cwd = process.cwd();
const lines = require('node:readline').createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = frame => process.stdout.write(JSON.stringify(frame) + '\n');
const ok = (request_id, response = {}) => send({ type: 'control_response',
  response: { request_id, subtype: 'success', response } });
const models = [{ value: 'sonnet', displayName: 'Sonnet', description: 'fixture' }];
const result = extra => send({ type: 'result', subtype: 'success', is_error: false, ...extra });
let config, init, active, fd, parentUuid = null;
function append(frame) {
  if (fd === undefined) {
    if (!config.session || !/^[a-f0-9-]{36}$/.test(config.session)) throw Error('unexpected user');
    const dir = path.join(cwd, 'claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    if (fs.realpathSync(dir) !== dir) throw Error('history directory');
    fd = fs.openSync(path.join(dir, config.session + '.jsonl'), 'wx', 0o600);
  }
  const uuid = frame.uuid || crypto.randomUUID();
  fs.writeFileSync(fd, JSON.stringify({ ...frame, uuid, parentUuid, sessionId: config.session, cwd }) + '\n');
  parentUuid = uuid;
}
function finish(aborted) {
  if (!active) throw Error('missing turn');
  if (!aborted) {
    const msg = { type: 'assistant', message: { role: 'assistant', id: crypto.randomUUID(), model: 'sonnet',
      content: [{ type: 'text', text: active.answer }], usage: { input_tokens: 2, output_tokens: 1 } } };
    append(msg);
    send(msg);
  }
  active = undefined;
  result(aborted ? { stop_reason: 'aborted' } : {});
}
// ClaudeCli 可先关闭 stdin；停止控制与协议输入相互独立。
process.once('disconnect', () => {
  lines.close();
  process.stdin.destroy();
  if (fd !== undefined) fs.closeSync(fd);
});
let heldInit;
function initialize({ request: r, request_id: id }) {
  if (!r.sdkMcpServers?.includes('cosyee')) return ok(id, { models });
  init = id;
  return send({ type: 'control_request', request_id: 'list', request: { subtype: 'mcp_message',
    server_name: 'cosyee', message: { id: 1, method: 'tools/list' } } });
}
process.on('message', f => {
  if (f.fixture === 'checkInit' || f.fixture === 'resumeInit') {
    if (!heldInit) throw Error('missing held initialize');
    if (f.fixture === 'checkInit') return send({ probe: 'initHeld' });
    const frame = heldInit;
    heldInit = undefined;
    return initialize(frame);
  }
  if (f.fixture === 'stop') { send({ probe: 'stopping' }); return; }
  if (f.fixture === 'exit') process.disconnect();
});
lines.on('line', line => {
  const f = JSON.parse(line);
  if (f.fixture === 'bind' && !config) { config = f; return; }
  if (f.fixture === 'finish' && active && active.id === f.id) return finish(false);
  if (f.type === 'control_response' && f.response.request_id === 'list' && init) {
    ok(init, { models }); init = undefined; return;
  }
  if (f.type === 'control_request') {
    const r = f.request, id = f.request_id;
    if (r.subtype === 'initialize') {
      send({ probe: 'initializing' });
      if (config.hold) { heldInit = f; return; }
      return initialize(f);
    }
    if (r.subtype === 'mcp_status') return ok(id, { mcpServers: [] });
    if (r.subtype === 'get_settings') return ok(id, { applied: { model: 'sonnet' } });
    ok(id);
    if (r.subtype === 'interrupt' && active) setImmediate(() => finish(true));
    return;
  }
  if (f.type !== 'user' || active || f.priority === 'next') throw Error('unexpected frame or concurrent turn');
  const content = f.message.content;
  send({ probe: 'received', messageId: f.uuid, content });
  append(f);
  active = { id: f.uuid, answer: '答：' + content[0].text };
  send({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta',
    index: 0, delta: { type: 'text_delta', text: active.answer } } });
});
`;

const account = { machine: 'local', type: 'claude', accountId: 'a' };
const message = (text: string) => ({ messageId: randomUUID() as string, content: [{ type: 'text' as const, text }] });
type Input = ReturnType<typeof message>;
const answer = (m: Input) => '答：' + m.content[0]!.text;

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

async function bounded<T>(task: Promise<T>, label: string) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      timer = deadline(() => reject(new Error('等待超时：' + label)), 4000);
    })]);
  } finally { clearDeadline(timer); }
}

function harness(cwd: string) {
  const id = randomUUID(), baseHome = path.join(cwd, 'claude'), workRoot = path.join(cwd, 'drivers');
  const database = path.join(cwd, 'delivery.sqlite');
  const changes = new EventEmitter();
  const received: Input[] = [], errors: string[] = [];
  const changed = () => changes.emit('change');
  const fail = (e: unknown) => { errors.push(String(e)); changed(); };
  const children: ReturnType<typeof createChild>[] = [];
  let current: (() => Promise<void>) | undefined, ending = false;

  async function until(label: string, ready: () => boolean) {
    let check!: () => void;
    try {
      await bounded(new Promise<void>((resolve, reject) => {
        check = () => {
          if (errors.length) reject(new Error(errors.join('; ')));
          else if (ready()) resolve();
        };
        changes.on('change', check);
        check();
      }), label + '；已收 ' + received.length + '；PID ' + children.map(p => p.pid).join(','));
    } finally { changes.off('change', check); }
  }

  function launch(target: boolean, hold: boolean, signal?: AbortSignal, versionProbe = false) {
    const owned = createChild(target, hold, signal, versionProbe);
    children.push(owned);
    if (!versionProbe) owned.write({ fixture: 'bind', session: target ? id : null, hold });
    return owned;
  }

  function createChild(target: boolean, hold: boolean, signal: AbortSignal | undefined, versionProbe: boolean) {
    if (ending || signal?.aborted) throw new Error('测试已取消');
    const source = versionProbe ? "console.log('2.1.351 (Claude Code)')" : script;
    const child = spawn(process.execPath, ['-e', source], {
      cwd, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      env: { SystemRoot: process.env.SystemRoot, TEMP: cwd, TMP: cwd, TMPDIR: cwd, HOME: cwd,
        USERPROFILE: cwd, COSYEE_HOME: cwd, NODE_V8_COVERAGE: '' },
    }) as ChildProcessWithoutNullStreams;
    child.on('error', fail);
    const pid = child.pid;
    if (!pid) throw new Error('无法启动协议夹具');
    const state = { initializing: false, initHeld: false, stopping: false, released: false, spawned: false, exited: false };
    const write = (frame: object) => child.stdin.write(JSON.stringify(frame) + '\n');
    const lines = versionProbe ? undefined : createInterface({ input: child.stdout, crlfDelay: Infinity });
    function observe(line: string) {
      try {
        const frame = JSON.parse(line);
        if (frame.probe === 'initializing') state.initializing = true;
        if (frame.probe === 'initHeld') state.initHeld = true;
        if (frame.probe === 'stopping') state.stopping = true;
        if (frame.probe === 'received') received.push({ messageId: frame.messageId, content: frame.content });
        changed();
      } catch (e) { fail(e); }
    }
    lines?.on('line', observe);
    if (lines) lines.on('error', fail);
    else child.stdout.on('error', fail);
    child.stderr.setEncoding('utf8').on('data', fail);
    child.stdin.on('error', fail);
    child.once('spawn', () => { state.spawned = true; });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
      child.once('exit', (code, reason) => {
        state.exited = true;
        signal?.removeEventListener('abort', abort);
        resolve({ code, signal: reason });
        if (code !== 0 || reason) fail('子进程 ' + pid + ' 异常退出 ' + (reason ?? code));
        changed();
      });
    });
    const closed = new Promise<void>(resolve => child.once('close', () => {
      lines?.off('line', observe).off('error', fail);
      if (lines) lines.close();
      else child.stdout.off('error', fail);
      child.off('error', fail);
      child.stdin.off('error', fail);
      child.stderr.off('data', fail);
      resolve();
    }));
    function control(fixture: 'stop' | 'exit' | 'checkInit' | 'resumeInit') {
      const sent = new Promise<void>((resolve, reject) => {
        child.send({ fixture }, error => error ? reject(error) : resolve());
      });
      void sent.catch(fail);
      return sent;
    }
    let releasing: Promise<void> | undefined;
    function release() {
      if (versionProbe || state.exited || state.released) return releasing;
      state.released = true;
      return releasing = control('exit');
    }
    let stopping: Promise<void> | undefined;
    function stop() {
      if (!stopping) {
        const sent = !state.exited && !state.released && hold ? control('stop') : release();
        stopping = bounded(Promise.all([sent, exited]), '原生 exit ' + pid).then(() => {});
      }
      return stopping;
    }
    function abort() { void stop().catch(fail); }
    signal?.addEventListener('abort', abort, { once: true });
    const proc = { child, pid, exited, stop };
    const owned = { pid, proc, target, state, release, closed, write, signal, abort,
      checkInit: () => control('checkInit'), resumeInit: () => control('resumeInit') };
    return owned;
  }

  async function boot(mode: 'open' | 'cold' | 'main', hold = false) {
    if (current || ending) throw new Error('前一代未关闭');
    const events: EngineEvent[] = [];
    const first = children.length;
    let targetStarts = 0;
    const adapter = createClaudeAdapter({ ...fileAccountSites(),
      machine: account.machine, baseHome, version: async () => '2.1.351',
      accounts: {
        listAsync: async () => ({ list: [{ id: 'a', label: 'A', name: null, plan: null,
          active: true, isDefault: true, loggedIn: true, disabled: false }] }),
        dirFor: key => key === 'a' ? baseHome : undefined,
        activeId: () => 'a', subagentClaudeId: () => 'a',
        sessionAccountState: () => ({ id: 'a', missing: false }),
      },
    });
    const spawnFake: DriverContext['spawn'] = (command, argv, options) => {
      if (command !== 'fake-claude') throw new Error('拒绝非夹具命令');
      if (argv.length === 1 && argv[0] === '--version') return launch(false, false, options?.signal, true).proc;
      const target = argv.includes(id);
      if (target) targetStarts++;
      return launch(target, target && hold, options?.signal).proc;
    };
    const registry = createHostTestRegistry([adapter], {
      machine: account.machine, database, workRoot, skills: [], mcp: [], cosyeeTools: [], spawn: spawnFake,
      async fetch() { throw new Error('禁止联网'); },
      onEvent(key, event) { if (key === id) { events.push(event); changed(); } },
    });
    let runtime: MainRuntime | undefined, bridge: EngineSocketBridge | undefined;
    let recovery: Promise<void> | undefined;
    let closing: Promise<void> | undefined;
    const close = () => closing ??= (async () => {
      if (runtime) await runtime.dispose();
      else await registry.dispose();
      expect(registry.gate.holders(account)).toEqual([]);
      current = undefined;
    })();
    current = close;
    if (mode === 'open') await (await registry.get('claude', account.machine)).open({ sessionId: id, cwd, account });
    const blocked = mode === 'main' && hold ? seedBlockedHead(registry.store, id) : undefined;
    const session = await registry.session(id);
    if (mode === 'main') {
      const options: MainRuntimeOptions = {
        registry, now: () => Date.now(), onError: fail, onChange() {}, markUnread() {}, canResume: () => true,
        optionsFor: () => ({ onEvent() {} }),
        scheduler: { register() {}, unregister: () => false, upsertKeyed: (job, key) => job.id + ':' + key },
        schedule: () => () => {}, shuttingDown: () => !!closing, draining: () => false, holding: () => false,
        hasBackground: () => false, hasRunningDelegateJobs: () => false, isQuotaCompactActive: () => false,
        isHostCompacting: () => false, driverOf: () => undefined,
        stopDelivery() { bridge?.dispose(); return recovery; },
      };
      runtime = new MainRuntime(options);
      await runtime.start();
      bridge = new EngineSocketBridge(runtime.mains);
    }
    async function subscribe() {
      if (!bridge) throw new Error('未启动主会话');
      await bridge.handle({ send() {} }, { t: 'subscribe', sessionId: id });
    }
    function recover() {
      return recovery = (async () => {
        if (!blocked) return session.warm();
        expect(await registry.mailbox.resolve(id, blocked, 'confirm')).toEqual({ ok: true });
        await session.resumeInterrupted(registry.store.inflightTurnId(id)!, '续接', () => !closing && registry.isCurrent(session));
      })();
    }
    const child = () => children.slice(first).find(p => p.target && !p.state.exited);
    const holders = () => registry.gate.holders(account).map(h => h.sessionId);
    const pending = () => registry.store.pending(id);
    const ends = () => events.filter(e => e.kind === 'turn.end');
    async function delta(m: Input) {
      await until('顶层增量 ' + m.messageId, () => events.some(e => {
        if (e.kind !== 'message') return false;
        const frame = e.data as { type?: string; parent_tool_use_id?: string; event?: { delta?: { type: string; text: string } } };
        const d = frame.event?.delta;
        return frame.type === 'stream_event' && !frame.parent_tool_use_id && d?.type === 'text_delta' && !!d.text && d.text === answer(m);
      }));
      expect(received.at(-1)).toEqual(m);
    }
    async function finish(m: Input) {
      await delta(m);
      const index = ends().length;
      child()!.write({ fixture: 'finish', id: m.messageId });
      await until('结束 ' + m.messageId, () => ends().length > index);
      expect(ends()[index]).toMatchObject({ data: { outcome: 'ok', text: answer(m) } });
    }
    async function delivered(expected: Input[]) {
      expect(pending()).toEqual([]);
      expect(session.state().queue).toEqual([]);
      expect(registry.store.receipts.blocked(id)).toEqual([]);
      expect(events.filter(e => e.kind === 'turn.start')).toMatchObject(expected.map(m => ({ data: { messageIds: [m.messageId] } })));
      expect((await session.history({ turns: 'all' })).entries).toMatchObject(expected.flatMap(m => [
        { type: 'user', uuid: m.messageId, message: { content: m.content } },
        { type: 'assistant', message: { content: [{ type: 'text', text: answer(m) }] } },
      ]));
      await bounded(close(), '关闭已交付会话');
      await bounded(Promise.all(children.map(p => p.closed)), '读完全部子进程回执');
      expect(received).toEqual(expected);
    }
    return { session, registry, pending, child, holders, subscribe, recover, close, delta, finish, delivered, targetStarts: () => targetStarts };
  }

  async function seed(items: Input[]) {
    const h = await boot('open');
    for (const [at, item] of items.entries()) {
      const queued: EngineQueueItem = { ...item, at: at + 1, source: 'user', mode: 'queue' };
      h.registry.store.enqueue(id, queued);
    }
    expect(h.pending()).toMatchObject(items);
    await bounded(h.close(), '首次写库');
  }

  async function dispose() {
    ending = true;
    try {
      for (const p of children) if (p.state.initializing && !p.state.exited && !p.state.released) p.release();
      if (current) await bounded(current(), '注销注册中心');
    } finally {
      const results = await Promise.allSettled(children.map(async p => {
        p.release();
        try { await bounded(p.closed, '关闭管道 ' + p.pid); }
        catch (e) {
          if (p.state.spawned && !p.state.exited && p.proc.child.pid === p.pid) p.proc.child.kill('SIGKILL');
          await bounded(p.closed, '兜底关闭 ' + p.pid);
          throw e;
        }
        expect(p.state.spawned && p.state.exited).toBe(true);
        expect(await p.proc.exited).toEqual({ code: 0, signal: null });
        if (p.signal) expect(getEventListeners(p.signal, 'abort')).not.toContain(p.abort);
        expect(p.proc.child.listenerCount('exit')).toBe(0);
        expect(p.proc.child.stdout.listenerCount('data')).toBe(0);
      }));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
      expect(changes.listenerCount('change')).toBe(0);
      expect(errors).toEqual([]);
    }
  }
  return { id, workRoot, baseHome, received, children, boot, seed, until, dispose };
}

function scenario(name: string, run: (h: ReturnType<typeof harness>) => Promise<void>) {
  it(name, async () => {
    const parent = await realpath(tmpdir());
    const { cwd, cleanup } = await createConformanceDir();
    const verify = async () => {
      if (path.dirname(cwd) !== parent || !path.basename(cwd).startsWith('cosyee-conformance-') || await realpath(cwd) !== cwd) {
        throw new Error('夹具路径越界');
      }
      for (let p = cwd; ; p = path.dirname(p)) {
        const stat = await lstat(p);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('夹具父链异常');
        if (p === path.dirname(p)) break;
      }
    };
    await verify();
    const h = harness(cwd);
    try {
      for (const key of ['TEMP', 'TMP', 'TMPDIR', 'COSYEE_HOME', 'HOME', 'USERPROFILE']) vi.stubEnv(key, cwd);
      vi.stubEnv('COSYEE_CLAUDE', 'fake-claude');
      await mkdir(h.workRoot);
      await mkdir(h.baseHome);
      const projects = path.join(h.baseHome, 'projects');
      await mkdir(projects);
      await mkdir(path.join(projects, cwd.replace(/[^a-zA-Z0-9]/g, '-')));
      await run(h);
    } finally {
      try { await h.dispose(); }
      finally { vi.unstubAllEnvs(); }
      await verify();
      await cleanup();
    }
  }, 30000);
}

scenario('Claude 流式首轮忙时撤回中项，子进程和历史只见有序原文', async h => {
  const r = await h.boot('open');
  const first = message('第一问'), a = message('甲'), cancelled = message('撤回'), b = message('乙');
  expect(await r.session.send(first)).toMatchObject({ state: 'started' });
  await r.delta(first);
  for (const m of [a, cancelled, b]) expect(await r.session.send({ ...m, mode: 'queue' })).toMatchObject({ state: 'queued' });
  expect(await r.session.unqueue(cancelled.messageId)).toBe(true);
  expect(r.pending()).toMatchObject([a, b]);
  expect(h.received).toEqual([first]);
  for (const m of [first, a, b]) await r.finish(m);
  await r.delivered([first, a, b]);
});

scenario('冷队列启动超时，释放启动占用再重开文件库，原输入逐条投递一次', async h => {
  const items = [message('保留\n换行'), message('第二条：原文')];
  await h.seed(items);
  const old = await h.boot('cold');
  const { driver } = await old.registry.placement.driver(account);
  const entered = latch(), release = latch();
  let signal: AbortSignal | undefined;
  let warm: Promise<unknown> | undefined;
  const spy = vi.spyOn(driver, 'start').mockImplementationOnce(async () => {
    const active = currentStartSignal();
    signal = active;
    if (!active) throw new Error('缺少启动信号');
    active.addEventListener('abort', release.release, { once: true });
    entered.release();
    try {
      if (!active.aborted) await release.wait;
      throw active.reason ?? new Error('测试结束，释放启动');
    } finally { active.removeEventListener('abort', release.release); }
  });
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    warm = old.session.warm().then(() => null, e => e);
    await bounded(Promise.race([entered.wait, warm]), '进入 driver.start');
    expect(spy).toHaveBeenCalledOnce();
    expect(START_TIMEOUT_MS).toBe(900_000);
    vi.advanceTimersByTime(899_999);
    expect(signal?.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(signal?.aborted).toBe(true);
    expect(await bounded(warm, '启动超时回执')).toMatchObject({ code: 'TIMEOUT' });
    expect(old.pending()).toMatchObject(items);
    expect(h.received).toEqual([]);
  } finally {
    vi.useRealTimers();
    release.release();
    try { if (warm) await bounded(warm, '等待启动结束'); }
    finally { spy.mockRestore(); }
  }
  await bounded(old.close(), '注销超时代');
  expect(old.targetStarts()).toBe(0);
  const fresh = await h.boot('cold');
  expect(fresh.pending()).toMatchObject(items);
  await fresh.session.sendNow(items[0]!.messageId);
  for (const m of items) await fresh.finish(m);
  await fresh.registry.mailbox.wakeHead(h.id);
  await fresh.delivered(items);
  expect(old.targetStarts()).toBe(0);
});

scenario('订阅只读，冷恢复卡在初始化时关停，未发送的队列由下一代接管', async h => {
  const items = [message('恢复甲'), message('恢复乙')];
  await h.seed(items);
  const old = await h.boot('main', true);
  await old.subscribe();
  expect(old.targetStarts()).toBe(0);
  const recovering = old.recover().then(() => null, e => e);
  await h.until('恢复进入 initialize', () => !!old.child()?.state.initializing);
  const p = old.child()!;
  expect(old.pending()).toMatchObject(items);
  let settled = false;
  const shutdown = Promise.all([old.close(), old.session.close()]).finally(() => { settled = true; });
  await p.checkInit();
  await h.until('关停后仍持有 initialize', () => p.state.initHeld);
  expect(settled).toBe(false);
  expect(p.state.stopping).toBe(false);
  expect(p.state.exited).toBe(false);
  if (p.signal) expect(p.signal.aborted).toBe(false);
  expect(old.pending()).toMatchObject(items);
  expect(h.received).toEqual([]);
  await p.resumeInit();
  await h.until('初始化完成后子进程确认停止请求', () => p.state.stopping);
  expect(p.state.exited).toBe(false);
  expect(h.received).toEqual([]);
  p.release();
  await bounded(shutdown, '主会话关停');
  const result = await bounded(recovering, '旧恢复结束');
  if (result !== null) expect(result).toMatchObject({ code: 'CANCELLED' });
  const fresh = await h.boot('main');
  expect(fresh.pending()).toMatchObject(items);
  await bounded(fresh.subscribe(), '新订阅只读');
  expect(fresh.targetStarts()).toBe(0);
  await bounded(fresh.recover(), '新实例恢复');
  for (const m of items) await fresh.finish(m);
  await bounded(fresh.subscribe(), '重复订阅');
  await bounded(fresh.recover(), '重复恢复');
  await fresh.delivered(items);
});

scenario('取消启动后旧进程仍活着，原生 exit 之前不释放占用，排空后可重开', async h => {
  const old = await h.boot('open', true);
  const warm = old.session.warm().then(() => null, e => e);
  await h.until('旧进程初始化', () => !!old.child()?.state.initializing);
  const p = old.child()!;
  const closing = old.session.close();
  await h.until('子进程确认停止请求', () => p.state.stopping);
  expect(await bounded(warm, '取消启动')).toMatchObject({ code: 'CANCELLED' });
  const enter = vi.fn(async () => { expect(p.state.exited).toBe(true); });
  const drain = old.registry.gate.exclusive(account, '测试迟退', enter);
  expect(p.state.exited).toBe(false);
  expect(old.holders()).toEqual([h.id]);
  expect(enter).not.toHaveBeenCalled();
  p.release();
  await bounded(Promise.all([closing, drain, p.proc.exited]), '退出后排空');
  expect(enter).toHaveBeenCalledOnce();
  expect(old.holders()).toEqual([]);
  await bounded(old.close(), '注销旧代');
  const fresh = await h.boot('cold');
  const m = message('重开后发送');
  expect(await fresh.session.send(m)).toMatchObject({ state: 'started' });
  await fresh.finish(m);
  await fresh.delivered([m]);
});
