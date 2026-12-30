import type { ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { DriverContext, DriverEvent, DriverStart } from '../../contract.js';
import { testDriverStart } from '../../testing/specFixture.js';
import { Bridge } from '../codex/common/resources.js';
import { Rpc, type Json } from '../codex/common/rpc.js';
import * as agents from './agents.js';
import { createAgyDriver } from './driver.js';
import * as protocol from './protocol.js';

// 只替换文件、网络和子进程边界，保留实际的 ACP、日志增量扫描、监听和迁移路径。
const logs = new Map<string, Buffer>();
const unlinked: string[] = [];
let refuseUnlink: string | undefined;
vi.mock('node:fs', () => ({
  lstatSync(file: string) {
    const data = logs.get(file);
    if (!data) throw Object.assign(Error(), { code: 'ENOENT' });
    return { isFile: () => true, size: data.length };
  },
  openSync: (file: string) => file,
  readSync: (file: string, to: Buffer, offset: number, length: number, pos: number) =>
    logs.get(file)!.copy(to, offset, pos, pos + length),
  closeSync() {},
}));
vi.mock('node:fs/promises', () => ({
  async mkdir() {},
  async unlink(file: string) {
    unlinked.push(file);
    if (file === refuseUnlink) throw Error('private unlink detail');
    logs.delete(file);
  },
}));
vi.mock('./hooks.js', () => ({ async prepare() {}, async register() {} }));

const fallback = 'Agent "test" not found, falling back to default\n';
const spec: DriverStart = testDriverStart('agy', {
  sessionId: 'host', cwd: tmpdir(), account: { accountId: 'fake', home: path.join(tmpdir(), 'cosyee-memory', 'fake'), env: {} },
  systemPrompt: 'work only', kind: 'chat', unattended: false, ephemeral: false,
  native: { kind: 'session', id: 'old' },
  resources: { revision: '1', tools: {}, skills: [], cosyeeTools: [], mcp: [] },
});

const replay = ['replay/spawn', 'replay/initialize', 'replay/session/load', 'replay/session/close', 'replay/stop'];
const route = [
  ...replay,
  'summary/spawn', 'summary/initialize', 'summary/session/new', 'summary/session/prompt', 'summary/session/close', 'summary/stop',
];

interface Script {
  at?: string;
  log?: Buffer;
  noLog?: boolean;
  stopFailure?: Error;
  stopStderr?: string;
  control?: { mode: 'resolve' | 'reject' | 'sync'; exit: Promise<void>; wait?: Promise<void> };
  via?: 'unknown' | 'stderr' | 'lateStderr' | 'poll' | 'timeout' | 'rpc' | 'stopError';
  loadId?: unknown;
  newId?: unknown;
  empty?: boolean;
  reason?: string;
  answer?: string;
  slowSummary?: boolean;
}

function fixture() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.spyOn(Bridge.prototype, 'listen').mockResolvedValue();
  vi.spyOn(agents, 'ensureAgentFile').mockResolvedValue('memory');
  const events: DriverEvent[] = [];
  const turns = new EventEmitter();
  const trace: string[] = [];
  const requests = new Map<string, Json>();
  const processes: { stderr: PassThrough; stops: number; file: string }[] = [];
  let retained: string | undefined;
  let script: Script = {};
  const ctx: DriverContext = {
    workDir: spec.cwd, machine: 'local', platform: process.platform, log() {},
    cli: { command: 'memory' },
    host: { async call() { return []; }, async api() { throw Error(); }, async callTool() { throw Error(); } },
    async fetch() { throw Error('unexpected fetch'); },
    spawn(command, argv, options) {
      expect(command).toBe('memory');
      const file = argv[argv.indexOf('--log-file') + 1];
      expect(file).toMatch(/cosyee-acp-[0-9a-f-]+\.log$/);
      const role = argv.includes(agents.agySummaryAgent().name) ? 'summary' :
        options?.env?.COSYEE_AGY_MAIN_HOOK === undefined ? 'replay' : 'work';
      const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
      const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr }) as unknown as ChildProcess;
      const proc = { stderr, stops: 0, file };
      const pid = processes.push(proc);
      const plan = script;
      if (!plan.noLog) logs.set(file, Buffer.alloc(0));
      function step(method: string) {
        const key = role + '/' + method;
        trace.push(key);
        if (plan.at !== key) return;
        if (plan.log) {
          logs.set(file, plan.log);
          if (plan.via === 'lateStderr') setImmediate(() => { if (!proc.stops) stderr.write(fallback); });
          return plan.via;
        }
        if (plan.control) return;
        switch (plan.via) {
          case 'stderr': stderr.write(fallback); break;
          case 'unknown': logs.set(file, Buffer.from('unknown component: tool "invalid" not found in registry')); break;
          case 'poll': logs.set(file, Buffer.from(fallback)); vi.advanceTimersByTime(50); break;
          case 'timeout': vi.advanceTimersByTime(key === 'summary/session/prompt' ? 600_000 : 180_000); break;
          case 'rpc': case 'stopError': break;
          default: logs.set(file, Buffer.from(fallback));
        }
        return plan.via;
      }
      step('spawn');
      const send = (msg: Json) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
      stdin.on('data', chunk => {
        const { id, method, params } = JSON.parse(String(chunk));
        requests.set(role + '/' + method, params);
        const result: Json = {};
        if (method === 'session/load') result.sessionId = plan.loadId;
        if (method === 'session/new') result.sessionId = role === 'work' ? 'work-' + pid :
          'newId' in plan ? plan.newId : 'summary';
        const update = (update: Json) => send({ method: 'session/update', params: { sessionId: params.sessionId, update } });
        if (method === 'session/load' && !plan.empty) {
          update({ sessionUpdate: 'user_message_chunk', content: { text: 'replay text' } });
        }
        if (method === 'session/prompt') {
          if (role === 'work') {
            for (const used of [100, 50]) update({ sessionUpdate: 'usage_update', used, size: 1000 });
          }
          if (role === 'summary' && plan.slowSummary) vi.advanceTimersByTime(599_999);
          update({ sessionUpdate: 'agent_message_chunk', content: { text: plan.answer ?? role + ' text' } });
          if (role === 'summary' && plan.slowSummary) vi.advanceTimersByTime(599_999);
          result.stopReason = plan.reason ?? 'end_turn';
        }
        const via = step(method);
        if (via === 'poll') {
          turns.emit('held', () => send({ id, result }));
          return;
        }
        if (via === 'rpc') send({ id, error: { code: -32601 } });
        else send({ id, result }); // 文件故障同栈应答；超时场景则是定时器已触发的迟到应答。
      });
      // 管道关闭、stop 的返回和实际退出确认是三个独立信号。
      const control = plan.at === role + '/stop' ? plan.control : undefined;
      const exited = (control?.exit ?? once(stdout, 'end')).then(() => ({ code: 0, signal: null }));
      return { child, pid, exited, stop() {
        proc.stops++;
        const via = step('stop');
        if (plan.stopStderr && plan.at?.startsWith(role + '/')) stderr.write(plan.stopStderr);
        stdin.end(); stdout.end(); stderr.end();
        if (control) {
          turns.emit('stopping', file);
          if (control.mode === 'sync') throw plan.stopFailure;
          return (control.wait ?? Promise.resolve()).then(() => {
            if (control.mode === 'reject') throw plan.stopFailure;
          });
        }
        return exited.then(() => {
          if (via === 'stopError' || (plan.stopFailure && plan.at?.startsWith(role + '/'))) {
            const failure = plan.stopFailure ?? Error('memory stop failed');
            turns.emit('stopFailure', failure);
            throw failure;
          }
        });
      } };
    },
  };
  const driver = createAgyDriver(ctx);
  function released() {
    for (const proc of processes) {
      expect(proc.stops).toBe(1);
      expect(proc.stderr.listenerCount('data')).toBe(0);
    }
    expect([...logs.keys()]).toEqual(retained ? [retained] : []);
    expect(vi.getTimerCount()).toBe(0);
  }
  onTestFinished(async () => {
    try { await driver.dispose(); released(); }
    finally {
      vi.restoreAllMocks(); vi.useRealTimers();
      logs.clear(); unlinked.length = 0; refuseUnlink = undefined;
    }
  });
  function start(plan: Script = {}, fresh = false) {
    script = plan;
    return driver.start(fresh ? { ...spec, native: undefined, sessionId: 'live' } : spec, event => {
      events.push(event);
      if (event.kind === 'turn.end') turns.emit('end', event.data);
    });
  }
  function blocked(at: string, keep?: string) {
    retained = keep;
    const expected = route.slice(0, route.indexOf(at) + 1);
    if (!at.endsWith('/stop')) expected.push(at.split('/')[0] + '/stop');
    expect(trace).toEqual(expected);
    expect(events.filter(e => e.kind === 'native')).toHaveLength(0);
    expect(events.filter(e => e.kind === 'compaction').filter(e => e.data.progressBytes === undefined)
      .map(e => e.data.phase)).toEqual(['running', 'failed']);
    expect(JSON.stringify(events)).not.toMatch(/replay text|summary text/);
    released();
  }
  return { start, blocked, trace, events, requests, turns, file: () => processes.at(-1)!.file };
}

it.each(route)('%s 只写文件即应答，拦截后原驱动可重试', async at => {
  const f = fixture();
  await expect(f.start({ at })).rejects.toMatchObject({ code: 'UNSUPPORTED', message: expect.stringContaining('falling back') });
  f.blocked(at);
  const session = await f.start();
  expect(session.native?.extra?.pendingSummary).toBe('summary text');
  await session.close();
});

it.each(['unknown', 'stderr'] as const)('摘要 %s 故障仍被拦截', async via => {
  const f = fixture();
  const at = 'summary/session/prompt';
  await expect(f.start({ at, via })).rejects.toMatchObject({ code: 'UNSUPPORTED',
    message: expect.stringContaining(via === 'unknown' ? 'unknown component' : 'falling back') });
  f.blocked(at);
});

it.each(['replay/initialize', 'replay/session/load', 'summary/session/new', 'summary/session/prompt', 'summary/session/close'])(
  '%s 挂起时轮询命中，无须等 RPC 回包即可停止', async at => {
    const f = fixture();
    const held = once(f.turns, 'held');
    const failed = expect(f.start({ at, via: 'poll' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    const [reply] = await held;
    await vi.advanceTimersByTimeAsync(0);
    const stopped = f.trace.includes(at.split('/')[0] + '/stop');
    if (!stopped) reply(); // 即使漏掉竞速也让 RPC 结束，以停止顺序判错。
    await failed;
    expect(stopped).toBe(true);
    f.blocked(at);
  },
);

it('停止时才送达的 stderr 也不能泄漏摘要', async () => {
  const f = fixture();
  await expect(f.start({ at: 'summary/stop', via: 'stderr' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  f.blocked('summary/stop');
});

it('回放明确返回异号时不启动摘要', async () => {
  const f = fixture();
  await expect(f.start({ loadId: 'other' })).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
  f.blocked('replay/session/load');
  await f.start({ loadId: 'old' });
});

it.each([undefined, '', '  ', 42])('摘要会话标识 %j 无效时只创建一次', async newId => {
  const f = fixture();
  await expect(f.start({ newId })).rejects.toThrow('summary session missing sessionId');
  f.blocked('summary/session/new');
  await f.start();
});

it('摘要正文刷新底层空闲时限，总时长可超过十分钟，纯空白不续时', async () => {
  const f = fixture();
  await expect(f.start({ slowSummary: true, answer: '   ' })).rejects.toMatchObject({ code: 'TIMEOUT' });
  await f.start({ slowSummary: true, answer: '摘要' });
  expect(f.events.filter(e => e.kind === 'compaction').at(-1)?.data.phase).toBe('done');
});

it.each(['replay/session/load', 'summary/session/prompt'])('%s 超时后迟到应答不能推进迁移', async at => {
  const f = fixture();
  await expect(f.start({ at, via: 'timeout' })).rejects.toMatchObject({ code: 'TIMEOUT' });
  f.blocked(at);
  await f.start();
});

it.each([
  [{ reason: 'cancelled' }, '压缩已取消'],
  [{ reason: 'max_tokens' }, '摘要生成未正常结束'],
  [{ answer: '   ' }, '摘要为空或模型不可用'],
  [{ answer: '⚠ 模型不可用' }, '摘要为空或模型不可用'],
  [{ answer: 'Individual quota reached' }, '额度已用完'],
] as const)('无效摘要 %j 不交付', async (plan, message) => {
  const f = fixture();
  await expect(f.start(plan)).rejects.toThrow(message);
  f.blocked('summary/session/prompt');
});

it('停止过程报错也清理日志与监听器', async () => {
  const f = fixture();
  const at = 'summary/stop';
  await expect(f.start({ at, via: 'stopError' })).rejects.toThrow('memory stop failed');
  f.blocked(at);
});

const work = ['work/spawn', 'work/initialize', 'work/session/new', 'work/session/set_mode'];

it('空历史只警告并创建工作会话', async () => {
  const f = fixture();
  const session = await f.start({ empty: true });
  expect(f.trace).toEqual([...replay, ...work]);
  expect(f.events.filter(e => e.kind === 'notice')).toHaveLength(1);
  expect(session.native?.extra).not.toHaveProperty('pendingSummary');
});

it.each([undefined, '', 'old'])('回放标识 %j 兼容，摘要只用一个无人值守会话，关闭 RPC 错误不阻断成功', async loadId => {
  const f = fixture();
  const session = await f.start({ loadId, at: 'summary/session/close', via: 'rpc' });
  expect(f.trace).toEqual([...route, ...work]);
  for (const role of ['replay', 'summary']) {
    expect(f.requests.get(role + '/initialize')).toEqual({ protocolVersion: 1, clientCapabilities: {} });
  }
  expect(f.requests.get('replay/session/load')).toMatchObject({ sessionId: 'old', mcpServers: [] });
  expect(f.requests.get('summary/session/new')).toEqual({ cwd: spec.cwd, mcpServers: [],
    _meta: { antigravity: { systemPrompt: { append: '' } } } });
  expect(f.requests.get('summary/session/prompt')).toMatchObject({ sessionId: 'summary',
    prompt: [{ type: 'text', text: expect.stringContaining('<history>\n用户：replay text\n</history>') }] });
  expect(session.native?.extra?.pendingSummary).toBe('summary text');
  expect(f.events.filter(e => e.kind === 'native')).toHaveLength(1);
  expect(f.events.filter(e => e.kind === 'compaction').map(e => e.data.phase)).toEqual(['running', 'running', 'done']);
});

it('临时摘要回退不干扰在线工作会话、自动压缩观测和手动换会话', async () => {
  const f = fixture();
  const live = await f.start({}, true);
  const original = live.native;
  await expect(f.start({ at: 'summary/session/prompt' })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(live.native).toEqual(original);
  expect(f.events.filter(e => e.kind === 'native')).toHaveLength(1);
  const done = once(f.turns, 'end');
  await live.prompt({ turnId: 'next', messages: [{ messageId: 'q', source: 'user', content: [{ type: 'text', text: 'next' }] }] });
  expect((await done)[0]).toMatchObject({ outcome: 'ok' });
  expect(f.requests.get('work/session/prompt')?.prompt).toEqual([{ type: 'text', text: 'next' }]);
  expect(f.events).toContainEqual(expect.objectContaining({ kind: 'compaction',
    data: expect.objectContaining({ phase: 'done', trigger: 'auto', beforeTokens: 100, afterTokens: 50 }) }));
  const compacted = once(f.turns, 'end');
  await live.compact!({ focus: 'unit' });
  expect((await compacted)[0]).toMatchObject({ outcome: 'ok', compacted: true });
  expect(live.native?.id).not.toBe(original?.id);
  expect(live.native?.extra?.pendingSummary).toBe('work text');
  expect(f.trace.filter(step => step === 'summary/spawn')).toHaveLength(1);
});

const backlog = 2 * 1024 * 1024;
function logBurst(lastLine: string) {
  const bytes = Buffer.alloc(backlog + Buffer.byteLength(lastLine), '.');
  bytes[backlog - 1] = 10;
  bytes.write(lastLine, backlog);
  return bytes;
}

for (const [kind, line] of [
  ['fallback', fallback],
  ['unknown', 'unknown component: tool "invalid" not found in registry'],
]) {
  it.each(route)('%s 冻结轮询，2 MiB 积压末段 ' + kind + ' 阻断迁移', async at => {
    const f = fixture();
    await expect(f.start({ at, log: logBurst(line) })).rejects.toMatchObject({ code: 'UNSUPPORTED',
      message: expect.stringContaining(kind === 'unknown' ? 'unknown component' : 'falling back') });
    f.blocked(at);
  });
}

it('相同积压无故障，完整回放并交付摘要', async () => {
  const f = fixture();
  const session = await f.start({ at: 'replay/session/load', log: logBurst('normal') });
  expect(f.trace).toEqual([...route, ...work]);
  expect(session.native?.extra?.pendingSummary).toBe('summary text');
});

it('停止抛错且退出日志末段存在回退，保留回退错误并释放', async () => {
  const f = fixture();
  const at = 'summary/stop';
  await expect(f.start({ at, via: 'stopError', log: logBurst(fallback) })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  f.blocked(at);
});

it.each(['replay/session/load', 'summary/session/new', 'summary/session/prompt', 'summary/stop'])(
  '%s 可见日志读取失败时不推进，原驱动能重试', async at => {
    const f = fixture();
    const log = Buffer.from('normal');
    vi.spyOn(log, 'copy').mockImplementationOnce(() => { throw Error('private path'); });
    await expect(f.start({ at, log })).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    f.blocked(at);
    await f.start();
  },
);

it('摘要回包零进展时拒绝，避免反复重读', async () => {
  const f = fixture();
  const log = Buffer.from('normal');
  const read = vi.spyOn(log, 'copy').mockReturnValueOnce(0);
  const at = 'summary/session/prompt';
  await expect(f.start({ at, log })).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  f.blocked(at);
  expect(read).toHaveBeenCalledOnce();
});

it('主动读取让出时收到 stderr，及时停止并保留回退错误', async () => {
  const f = fixture();
  const at = 'summary/session/new';
  const log = logBurst('normal');
  const read = vi.spyOn(log, 'copy');
  await expect(f.start({ at, via: 'lateStderr', log })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  f.blocked(at);
  expect(read).toHaveBeenCalledOnce();
});

it('摘要 RPC 失败也检查退出日志，优先报告回退', async () => {
  const f = fixture();
  const at = 'summary/session/prompt';
  await expect(f.start({ at, via: 'rpc', log: logBurst(fallback) })).rejects.toMatchObject({
    code: 'UNSUPPORTED', message: expect.stringContaining('falling back'),
  });
  f.blocked(at);
});

it.each(['replay/session/close', 'summary/session/close'])('%s 在停止前读到可见终点', async at => {
  const f = fixture();
  const log = logBurst(fallback);
  const copy = log.copy.bind(log);
  let lastRead: string | undefined;
  vi.spyOn(log, 'copy').mockImplementation((target, offset, start, end) => {
    lastRead = f.trace.at(-1);
    return copy(target, offset, start, end);
  });
  await expect(f.start({ at, log })).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(lastRead).toBe(at);
  f.blocked(at);
});

it('从未生成日志不影响正常迁移', async () => {
  const f = fixture();
  const session = await f.start({ noLog: true });
  expect(f.trace).toEqual([...route, ...work]);
  expect(session.native?.extra?.pendingSummary).toBe('summary text');
});

it.each([['work text', 'ok'], ['', 'error']])('工作会话未知工具保留原有空回合判断，正文 %j', async (answer, outcome) => {
  const f = fixture();
  const live = await f.start({ at: 'work/session/prompt', via: 'unknown', answer }, true);
  const done = once(f.turns, 'end');
  await live.prompt({ turnId: 'work', messages: [{ messageId: 'q', source: 'user', content: [{ type: 'text', text: 'q' }] }] });
  const [end] = await done;
  expect(end.outcome).toBe(outcome);
  if (!answer) expect(end.error.code).toBe('UNSUPPORTED');
});

const stops = ['replay/stop', 'summary/stop'];

it.each(stops)('%s 停止拒绝但已退出，原错返回且只清一次', async at => {
  const f = fixture();
  const cleanup = vi.spyOn(protocol, 'cleanupAgyLog');
  const stopFailure = Error('memory stop failed');
  await expect(f.start({ at, via: 'stopError', stopFailure })).rejects.toBe(stopFailure);
  expect(cleanup).toHaveBeenCalledTimes(at === 'summary/stop' ? 2 : 1);
  expect(unlinked.filter(file => file === f.file())).toHaveLength(1);
  f.blocked(at);
});

function gate() {
  let confirm!: () => void, reject!: (error: Error) => void;
  const promise = new Promise<void>((resolve, fail) => { confirm = resolve; reject = fail; });
  return { promise, confirm, reject };
}

type StopMode = NonNullable<Script['control']>['mode'];
async function pendingExit(at: string, mode: StopMode, log = Buffer.from('private log detail')) {
  const f = fixture();
  const cleanup = vi.spyOn(protocol, 'cleanupAgyLog');
  const watch = vi.spyOn(protocol, 'watchAgyFallback');
  const stopFailure = Error('memory stop failed');
  const exit = gate();
  const stopping = once(f.turns, 'stopping');
  let outcome: unknown = Symbol('调用方仍在等待退出');
  const result = f.start({ at, control: { mode, exit: exit.promise }, stopFailure, log }).then(
    () => { outcome = undefined; }, error => { outcome = error; },
  );
  const [file] = await stopping;
  await vi.advanceTimersByTimeAsync(0);
  const prior = at === 'summary/stop' ? 1 : 0;
  const rpc = watch.mock.calls[prior][0];
  // 先拍下退出未决时的状态，再放行。等待退出的变异也能按业务断言失败。
  const before = {
    outcome, retained: logs.get(file) === log, cleanup: cleanup.mock.calls.length,
    removed: unlinked.includes(file), timers: vi.getTimerCount(),
    collectors: rpc.listeners.size, stderr: rpc.proc.child.stderr?.listenerCount('data'),
  };
  async function finish(failed = false) {
    if (failed) exit.reject(Error('private exit detail'));
    else exit.confirm();
    await result;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  return { f, file, prior, cleanup, before, stopFailure, finish };
}

for (const mode of ['resolve', 'sync', 'reject'] as const) {
  it.each(stops)('%s 退出未决且 stop ' + mode + '，立即拒绝，确认后只清一次', async at => {
    const { f, file, prior, cleanup, before, stopFailure, finish } = await pendingExit(at, mode);
    await finish();
    if (mode === 'resolve') expect(before.outcome).toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    else expect(before.outcome).toBe(stopFailure);
    expect(before).toMatchObject({ retained: true, cleanup: prior, removed: false, timers: 0, collectors: 0, stderr: 0 });
    expect(cleanup).toHaveBeenCalledTimes(prior + 1);
    expect(unlinked.filter(item => item === file)).toHaveLength(1);
    f.blocked(at);
  });

  it.each([
    ['falling back', fallback],
    ['unknown component', 'unknown component: tool "private-tool" not found in registry'],
  ])('退出未决且 stop ' + mode + '，优先报告 %s，不带日志原文', async (category, line) => {
    const at = 'summary/stop';
    const log = Buffer.from('private log detail ' + line);
    const { f, file, before, finish } = await pendingExit(at, mode, log);
    await finish();
    expect(before.outcome).toMatchObject({ code: 'UNSUPPORTED', message: expect.stringContaining(category) });
    expect(String(before.outcome) + JSON.stringify(f.events)).not.toMatch(/private log detail|private-tool/);
    expect(before.retained).toBe(true);
    expect(unlinked.filter(item => item === file)).toHaveLength(1);
    f.blocked(at);
  });
}

it('停止拒绝且最终读取失败时保留停止原错', async () => {
  const log = Buffer.from('private log detail');
  vi.spyOn(log, 'copy').mockImplementationOnce(() => { throw Error('private read detail'); });
  const { f, before, stopFailure, finish } = await pendingExit('replay/stop', 'sync', log);
  await finish();
  expect(before.outcome).toBe(stopFailure);
  expect(JSON.stringify(f.events)).not.toContain('private');
  f.blocked('replay/stop');
});

it.each(['exit', 'unlink', 'cleanup'])('退出后续 %s 拒绝不改原错，不重试也不产生未处理拒绝', async failure => {
  const at = 'replay/stop';
  const { f, file, before, cleanup, stopFailure, finish } = await pendingExit(at, 'reject');
  if (failure === 'unlink') refuseUnlink = file;
  if (failure === 'cleanup') cleanup.mockRejectedValueOnce(Error('private cleanup detail'));
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  try {
    await finish(failure === 'exit');
    expect(unhandled).not.toHaveBeenCalled();
  } finally { process.off('unhandledRejection', unhandled); }
  expect(before.outcome).toBe(stopFailure);
  expect(before.retained).toBe(true);
  expect(cleanup).toHaveBeenCalledTimes(failure === 'exit' ? 0 : 1);
  expect(unlinked).toEqual(failure === 'unlink' ? [file] : []);
  expect(JSON.stringify(f.events)).not.toContain('private');
  f.blocked(at, file);
});

it.each(['confirmed', 'rejected'])('退出信号先到 %s，仍等待常规 stop 完成', async state => {
  const f = fixture();
  const exit = gate(), stop = gate();
  const at = 'summary/stop';
  const stopping = once(f.turns, 'stopping');
  let settled = false;
  const result = f.start({ at, control: { mode: 'resolve', exit: exit.promise, wait: stop.promise } }).then(
    session => { settled = true; return { session, error: undefined }; },
    error => { settled = true; return { session: undefined, error }; },
  );
  const [file] = await stopping;
  if (state === 'confirmed') exit.confirm();
  else exit.reject(Error('private exit detail'));
  await vi.advanceTimersByTimeAsync(0);
  const before = { settled, retained: logs.has(file), removed: unlinked.includes(file) };
  stop.confirm();
  const outcome = await result;
  expect(before).toEqual({ settled: false, retained: true, removed: false });
  if (state === 'confirmed') {
    expect(outcome.session?.native?.extra?.pendingSummary).toBe('summary text');
    expect(unlinked.filter(item => item === file)).toHaveLength(1);
  } else {
    expect(outcome.error).toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
    expect(String(outcome.error) + JSON.stringify(f.events)).not.toContain('private');
    expect(unlinked).not.toContain(file);
    f.blocked(at, file);
  }
});

it('已确认退出时等待清理完成，清理拒绝不覆盖停止错误', async () => {
  const f = fixture();
  const entered = gate(), release = gate();
  const at = 'replay/stop';
  const stopFailure = Error('memory stop failed');
  const cleanup = vi.spyOn(protocol, 'cleanupAgyLog').mockImplementationOnce(async () => {
    entered.confirm();
    await release.promise;
    throw Error('private cleanup detail');
  });
  let settled = false;
  const result = f.start({ at, via: 'stopError', stopFailure }).then(
    () => { settled = true; }, error => { settled = true; return error; },
  );
  await entered.promise;
  await vi.advanceTimersByTimeAsync(0);
  const early = settled;
  release.confirm();
  expect(await result).toBe(stopFailure);
  expect(early).toBe(false);
  expect(cleanup).toHaveBeenCalledOnce();
  expect(JSON.stringify(f.events)).not.toContain('private');
  f.blocked(at, f.file());
});

it('回放异号遇停止拒绝仍报告原生会话不匹配', async () => {
  const f = fixture();
  await expect(f.start({ loadId: 'other', at: 'replay/stop', via: 'stopError' })).rejects.toMatchObject({
    code: 'SESSION_NOT_FOUND', message: '原生会话标识不匹配',
  });
  f.blocked('replay/session/load');
});

it.each([
  [{ reason: 'cancelled' }, '压缩已取消'],
  [{ newId: '' }, 'summary session missing sessionId'],
  [{ answer: 'Individual quota reached' }, '额度已用完'],
] as const)('摘要业务失败 %j 遇停止拒绝保留主错', async (plan, message) => {
  const f = fixture();
  await expect(f.start({ ...plan, at: 'summary/stop', via: 'stopError' })).rejects.toThrow(message);
  f.blocked('newId' in plan ? 'summary/session/new' : 'summary/session/prompt');
});

// 保留真实请求和回包，在指定 RPC 返回处注入可按对象身份核对的主错。
function failReply(method: string, reason: unknown) {
  const call = Rpc.prototype.call;
  vi.spyOn(Rpc.prototype, 'call').mockImplementation(function (this: Rpc, name, ...rest) {
    const reply = call.call(this, name, ...rest);
    return name === method ? reply.then(() => { throw reason; }) : reply;
  });
}

for (const [role, method] of [['replay', 'session/load'], ['summary', 'session/prompt']]) {
  const at = role + '/stop';
  const action = role + '/' + method;

  it(role + ' 停止错误即使带 UNSUPPORTED 也不冒充回退，原样保留主错对象', async () => {
    const f = fixture();
    const main = Object.assign(Error('business error'), { code: 'TIMEOUT' });
    failReply(method, main);
    const stopFailure = Object.assign(Error('secondary'), { code: 'UNSUPPORTED' });
    await expect(f.start({ at, via: 'stopError', stopFailure })).rejects.toBe(main);
    expect(JSON.stringify(f.events)).not.toContain('secondary');
    f.blocked(action);
  });

  it.each(['sync', 'reject', 'resolve'] as const)(role + ' 主错与退出未决的 stop %s 并存，立即返回主错', async mode => {
    const main = Error('business error');
    failReply(method, main);
    const { f, before, file, finish } = await pendingExit(at, mode);
    await finish();
    expect(before.outcome).toBe(main);
    expect(before).toMatchObject({ retained: true, removed: false, collectors: 0, stderr: 0, timers: 0 });
    expect(unlinked.filter(item => item === file)).toHaveLength(1);
    f.blocked(action);
  });

  it(role + ' 退出日志读取失败不能覆盖主错', async () => {
    const f = fixture();
    const main = Error('business error');
    failReply(method, main);
    const log = Buffer.from('normal');
    const read = vi.spyOn(log, 'copy').mockImplementationOnce(() => { throw Error('private read detail'); });
    await expect(f.start({ at, log })).rejects.toBe(main);
    expect(read).toHaveBeenCalledOnce();
    f.blocked(action);
  });

  it.each([
    ['falling back', fallback],
    ['unknown component', 'unknown component: tool "private-tool" not found in registry'],
  ])(role + ' 主错和停止拒绝同时出现时，已检测的 %s 优先', async (kind, line) => {
    const f = fixture();
    failReply(method, Error('business error'));
    const log = Buffer.from('private log detail ' + line);
    await expect(f.start({ at, via: 'stopError', log })).rejects.toMatchObject({
      code: 'UNSUPPORTED', message: expect.stringContaining(kind),
    });
    expect(JSON.stringify(f.events)).not.toMatch(/private log detail|private-tool|business error|memory stop failed/);
    f.blocked(action);
  });
}

it('主错值为 null 时也不让停止拒绝覆盖', async () => {
  const f = fixture();
  failReply('session/load', null);
  await expect(f.start({ at: 'replay/stop', via: 'stopError' })).rejects.toBeNull();
  f.blocked('replay/session/load');
});

it('已有扫描故障时，停止阶段实际收到的 stderr 回退仍优先', async () => {
  const f = fixture();
  const at = 'summary/session/new';
  const log = Buffer.from('normal');
  vi.spyOn(log, 'copy').mockImplementationOnce(() => { throw Error('private read detail'); });
  await expect(f.start({ at, log, stopStderr: 'private log detail ' + fallback })).rejects.toMatchObject({
    code: 'UNSUPPORTED', message: expect.stringContaining('falling back'),
  });
  expect(JSON.stringify(f.events)).not.toContain('private');
  f.blocked(at);
});

it.each(['replay/session/load', 'summary/session/prompt'])('%s 超时后停止也拒绝，迟到回包不改变 TIMEOUT', async at => {
  const f = fixture();
  const failure = Error('secondary');
  const stopped = vi.fn();
  f.turns.on('stopFailure', stopped);
  await expect(f.start({ at, via: 'timeout', stopFailure: failure })).rejects.toMatchObject({ code: 'TIMEOUT' });
  expect(stopped).toHaveBeenCalledWith(failure);
  f.blocked(at);
});

it('回包检查已失败后停止也拒绝，原扫描错误作为主错保留', async () => {
  const f = fixture();
  const at = 'replay/session/load';
  const failure = Error('secondary');
  const stopped = vi.fn();
  f.turns.on('stopFailure', stopped);
  const log = Buffer.from('normal');
  const read = vi.spyOn(log, 'copy').mockImplementationOnce(() => { throw Error('private read detail'); });
  await expect(f.start({ at, log, stopFailure: failure })).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  expect(stopped).toHaveBeenCalledWith(failure);
  expect(read).toHaveBeenCalledOnce();
  f.blocked(at);
});
