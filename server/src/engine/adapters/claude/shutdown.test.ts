import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fault, type DriverContext, type DriverEvent, type DriverProcess, type DriverStart } from '../../contract.js';
import { testDriverStart } from '../../testing/specFixture.js';
import { createClaudeDriver } from './driver.js';
import type { Json } from './resources.js';
import type { ClaudeIdleOptions } from './session.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const failure = fault('TIMEOUT', '测试停止失败');
const observer = fault('INTERNAL', '测试退出观察失败');
const prompt = { turnId: 'turn', messages: [{ messageId: 'message', source: 'user' as const,
  content: [{ type: 'text' as const, text: 'ping' }] }] };

// 关闭调用的结果、托管器的交付和迟到的真实 exit 分开驱动，不启动 CLI。
function processStub(args: readonly string[]) {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
  const exited = deferred<Awaited<DriverProcess['exited']>>();
  const confirm = () => exited.resolve({ code: 0, signal: null });
  const send = (frame: Json) => stdout.write(JSON.stringify(frame) + '\n');
  const proc = {
    child, exited, confirm, send, frames: [] as Json[], models: [{ value: 'test' }],
    file: args.includes('--mcp-config') ? args[args.indexOf('--mcp-config') + 1] : undefined,
    stop: vi.fn<DriverProcess['stop']>(async () => { confirm(); }),
    listeners: () => [child.listenerCount('error'), child.listenerCount('exit'), stdin.listenerCount('error'),
      stdout.listenerCount('data'), stdout.listenerCount('error'), stderr.listenerCount('error')],
  };
  stdin.on('data', chunk => {
    const frame = JSON.parse(String(chunk));
    proc.frames.push(frame);
    if (frame.type !== 'control_request') return;
    const subtype = frame.request.subtype;
    if (subtype === 'get_context_usage' || subtype === 'interrupt') return;
    const response = subtype === 'initialize' ? { models: proc.models } : {};
    send({ type: 'control_response', response: { request_id: frame.request_id, subtype: 'success', response } });
  });
  return proc;
}

let ctx: DriverContext;
let spec: DriverStart;
let driver: ReturnType<typeof createClaudeDriver>;
let setup: (p: ReturnType<typeof processStub>) => void;
const procs: ReturnType<typeof processStub>[] = [];
let events: DriverEvent[];
let emit: (e: DriverEvent) => void;
const start = () => driver.start(spec, emit);
const withFile = () => { spec.resources.mcp = [{ name: 'docs', transport: 'stdio', command: 'stub' }]; };
const order = () => events.flatMap<string>(e => e.kind === 'turn.end' ? [e.data.outcome] :
  e.kind === 'exit' ? [e.data.reason] : e.kind === 'compaction' ? [e.data.phase] :
    e.kind === 'request.closed' ? [e.kind] : []);
const waitExit = () => vi.waitFor(() => expect(events.some(e => e.kind === 'exit')).toBe(true), { interval: 5 });

beforeEach(() => {
  const root = process.env.COSYEE_HOME!; // Vitest setup 为每个文件分配独立目录。
  procs.length = 0;
  const current: DriverEvent[] = [];
  events = current;
  emit = e => { current.push(e); };
  setup = () => {};
  ctx = { machine: 'test', platform: process.platform, workDir: root, cli: { command: 'stub' },
    log: vi.fn(), fetch: vi.fn(), host: { api: vi.fn(), call: vi.fn(), callTool: vi.fn() },
    spawn: (_, args) => {
      const p = processStub(args);
      procs.push(p);
      setup(p);
      return { child: p.child as unknown as DriverProcess['child'], pid: 1, exited: p.exited.promise, stop: p.stop };
    } };
  spec = testDriverStart('claude', { cwd: root, sessionId: 'chat', kind: 'chat', ephemeral: false, unattended: false,
    account: { accountId: 'one', home: root, env: {} }, systemPrompt: '',
    resources: { revision: '1', tools: {}, mcp: [], skills: [], cosyeeTools: [] } });
  driver = createClaudeDriver(ctx);
});

afterEach(async () => {
  for (const p of procs) p.confirm();
  await tick();
  await driver.dispose().catch(() => {});
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function timed(options: ClaudeIdleOptions = {}) {
  await driver.dispose();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  driver = createClaudeDriver(ctx, options);
  return start();
}

it('正常关闭只停止一次，归还自有监听、未决控制请求和 MCP 文件', async () => {
  withFile();
  const s = await start();
  const p = procs[0];
  const other = vi.fn();
  p.child.on('error', other);
  const request = expect(s.context!()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  await Promise.all([s.close(), s.close(), driver.release('one'), request]);
  expect(p.stop.mock.calls).toEqual([[{ graceMs: 5000 }]]);
  expect(order()).toEqual(['closed']);
  expect(existsSync(p.file!)).toBe(false);
  expect(p.child.listeners('error')).toEqual([other]);
  p.child.off('error', other);
  expect(p.listeners()).toEqual([0, 0, 0, 0, 0, 0]);
});

it.each(['throw', 'reject'])('关闭 %s 先收轮，迟到退出才发 exit、删配置和允许同号重启', async mode => {
  withFile();
  const s = await start();
  await s.prompt(prompt);
  const p = procs[0];
  p.stop.mockImplementation(() => {
    if (mode === 'throw') throw failure;
    return Promise.reject(failure);
  });
  await expect(s.close()).rejects.toBe(failure);
  expect(order()).toEqual(['interrupted']);
  expect(existsSync(p.file!)).toBe(true);
  await expect(driver.release('one')).rejects.toBe(failure);
  await expect(start()).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(p.stop).toHaveBeenCalledOnce();
  p.confirm();
  await waitExit();
  expect(order()).toEqual(['interrupted', 'closed']);
  expect(existsSync(p.file!)).toBe(false);
  const next = await start();
  await next.close();
  expect(order()).toEqual(['interrupted', 'closed', 'closed']);
});

it('先确认退出再拒绝 stop，及时发终态且并发关闭者收到原错', async () => {
  const s = await start();
  await s.prompt(prompt);
  const pending = deferred<void>();
  const p = procs[0];
  p.stop.mockImplementation(() => { p.confirm(); return pending.promise; });
  const closing = s.close();
  const releasing = driver.release('one');
  await tick();
  const atExit = order();
  pending.reject(failure);
  const result = await Promise.allSettled([closing, releasing]);
  expect(result).toEqual([{ status: 'rejected', reason: failure }, { status: 'rejected', reason: failure }]);
  expect(atExit).toEqual(['interrupted', 'closed']);
  expect(order()).toEqual(atExit);
  expect(p.stop).toHaveBeenCalledOnce();
});

it('exited 拒绝后不伪造退出，真实子进程 exit 才归还文件', async () => {
  withFile();
  const s = await start();
  await s.prompt(prompt);
  const p = procs[0];
  p.exited.reject(observer);
  await tick();
  expect(existsSync(p.file!)).toBe(true);
  expect(order()).toEqual(['error']);
  await expect(s.close()).rejects.toBe(observer);
  expect(p.stop.mock.calls).toEqual([[{ graceMs: 5000 }]]);
  expect(order()).toEqual(['error']);
  p.child.emit('exit', 1, null);
  await waitExit();
  expect(order()).toEqual(['error', 'crashed']);
  expect(existsSync(p.file!)).toBe(false);
});

it.each(['throw', 'reject'])('退出观察失败时收轮监听同步触发 child exit 后 %s，清理与写入权只交付一次', async mode => {
  withFile();
  const hold = deferred<void>();
  // 第一份清理回执挂起，意外的第二次调用会立即完成，暴露提前放行。
  const file = { writeFile: vi.fn(), close: vi.fn() };
  vi.spyOn(fs, 'open').mockResolvedValue(file as unknown as fs.FileHandle);
  const unlink = vi.spyOn(fs, 'unlink').mockResolvedValue(undefined).mockImplementationOnce(() => hold.promise);
  const s = await driver.start(spec, e => {
    emit(e);
    if (e.kind === 'turn.end') procs[0].child.emit('exit', 1, null);
    else if (e.kind !== 'exit') return;
    if (mode === 'throw') throw failure;
    return Promise.reject(failure);
  });
  const p = procs[0];
  const off = vi.spyOn(p.child, 'off');
  const restart = () => driver.start({ ...spec, resources: { ...spec.resources, mcp: [] } }, emit);
  await s.prompt(prompt);
  p.exited.reject(observer);
  await tick();
  const receipt = vi.fn();
  const closing = s.close().then(receipt, receipt);
  await tick();
  const during = {
    unlinks: unlink.mock.calls.length, detached: off.mock.calls.map(([name]) => name),
    events: order(), receipts: receipt.mock.calls.length,
    restart: await restart().then(() => 'started', e => e.code),
  };
  hold.resolve();
  await closing;
  await tick();
  expect(during).toEqual({
    unlinks: 1, detached: ['exit', 'error'], events: ['error'], receipts: 0, restart: 'CONFLICT',
  });
  expect(unlink.mock.calls).toEqual([[p.file]]);
  expect(p.listeners()).toEqual([0, 0, 0, 0, 0, 0]);
  expect(receipt).toHaveBeenCalledWith(observer);
  expect(p.stop).not.toHaveBeenCalled();
  expect(order()).toEqual(['error', 'crashed']);
  const next = await restart();
  p.child.emit('exit', 1, null);
  await expect(restart()).rejects.toMatchObject({ code: 'CONFLICT' });
  await next.close();
  expect(order()).toEqual(['error', 'crashed', 'closed']);
});

it('启动模型校验失败保留业务原错，清理失败的写入者在真退出前仍受保护', async () => {
  withFile();
  setup = p => { p.stop.mockRejectedValue(failure); };
  await expect(driver.start({ ...spec, model: 'missing' }, emit)).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  const p = procs[0];
  await expect(driver.release('one')).rejects.toBe(failure);
  await expect(start()).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(existsSync(p.file!)).toBe(true);
  expect(p.stop).toHaveBeenCalledOnce();
  p.confirm();
  await vi.waitFor(() => expect(existsSync(p.file!)).toBe(false), { interval: 5 });
  expect(order()).toEqual([]);
  setup = () => {};
  await (await start()).close();
});

it('临时模型查询失败不能被关闭错误替代', async () => {
  setup = p => { p.models = []; p.stop.mockImplementation(async () => { p.confirm(); throw failure; }); };
  await expect(driver.models(spec.account)).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
  expect(procs[0].stop).toHaveBeenCalledOnce();
});

it('启动前配置重名不删除其它写入者的文件', async () => {
  withFile();
  const existing = await start();
  const p = procs[0];
  const id = p.file!.split(/[\\/]/).at(-1)!.slice(0, -5);
  vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce(id as ReturnType<typeof crypto.randomUUID>);
  await expect(driver.start({ ...spec, sessionId: 'different' }, emit)).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  expect(existsSync(p.file!)).toBe(true);
  await existing.close();
  expect(existsSync(p.file!)).toBe(false);
});

it('启动失败后 release 不能漏掉原进程，也不能在确认前复用相同 native', async () => {
  spec.native = { kind: 'claude', id: 'original' };
  setup = p => { p.stop.mockRejectedValue(failure); };
  await driver.start({ ...spec, model: 'missing' }, emit).catch(() => {});
  setup = () => {};
  const results = await Promise.allSettled([driver.release('one'), driver.start({ ...spec, sessionId: 'alias' }, emit)]);
  expect(results).toMatchObject([{ status: 'rejected', reason: failure }, { status: 'rejected', reason: { code: 'CONFLICT' } }]);
  expect(procs).toHaveLength(1);
});

it('释放期间阻止同写入者重入，跨账号不同会话互不影响，旧退出不误删新进程', async () => {
  const s = await start();
  const p = procs[0];
  const two = { ...spec.account, accountId: 'two' };
  const other = await driver.start({ ...spec, sessionId: 'other', account: two }, emit);
  const pending = deferred<void>();
  p.stop.mockImplementation(() => pending.promise);
  const closing = driver.release('one');
  await tick();
  const retry = await start().then(() => 'started', e => e.code);
  const shared = await driver.start({ ...spec, account: two }, emit).then(() => 'started', e => e.code);
  p.confirm();
  pending.resolve();
  await closing;
  expect(retry).toBe('CONFLICT');
  expect(shared).toBe('CONFLICT');
  expect(procs[1].stop).not.toHaveBeenCalled();
  const next = await start();
  p.child.emit('exit', 0, null);
  await Promise.all([s.close(), driver.release('one')]);
  expect(procs[2].stop).toHaveBeenCalledOnce();
  expect(procs[1].stop).not.toHaveBeenCalled();
  await Promise.all([other.close(), next.close()]);
});

it.each(['throw', 'reject'])('消费方 %s 不改变解析、正常结果和退出，诊断失败也不外溢', async mode => {
  const fail = () => {
    if (mode === 'throw') throw observer;
    return Promise.reject(observer);
  };
  vi.mocked(ctx.log).mockImplementation(fail);
  const collect = emit;
  const s = await driver.start(spec, e => {
    collect(e);
    if (['message', 'turn.end', 'exit'].includes(e.kind)) return fail();
  });
  await s.prompt(prompt);
  const p = procs[0];
  p.send({ type: 'result', subtype: 'success' });
  await tick();
  expect(p.stop).not.toHaveBeenCalled();
  expect(order()).toEqual(['ok']);
  await s.close();
  await tick();
  expect(order()).toEqual(['ok', 'closed']);
  expect(ctx.log).toHaveBeenCalledTimes(1);
});

it.each(['throw', 'reject'])('MCP 清理失败且日志 %s 时自然退出仍清理其它资源并通知一次', async mode => {
  withFile();
  vi.mocked(ctx.log).mockImplementation(() => {
    if (mode === 'throw') throw observer;
    return Promise.reject(observer);
  });
  const s = await start();
  await s.prompt(prompt);
  vi.spyOn(fs, 'unlink').mockRejectedValueOnce(new Error('private-marker'));
  const p = procs[0];
  p.confirm();
  await tick();
  expect(order()).toEqual(['error', 'crashed']);
  expect(p.listeners()).toEqual([0, 0, 0, 0, 0, 0]);
  expect(ctx.log).toHaveBeenCalledTimes(1);
  expect(ctx.log).toHaveBeenCalledWith('warn', 'Claude MCP 临时配置清理失败');
  expect(JSON.stringify(events)).not.toContain('private-marker');
});

it('协议损坏沿用立即 stop，同步异常不穿透监听，后续 error 和 close 只复用这次结果', async () => {
  const s = await start();
  const p = procs[0];
  p.stop.mockImplementation(() => { throw failure; });
  expect(() => p.child.stdout.write('{broken\n')).not.toThrow();
  p.child.emit('error', observer);
  p.child.stderr.emit('error', observer);
  await tick();
  await expect(s.close()).rejects.toBe(failure);
  expect(p.stop.mock.calls).toEqual([[{ graceMs: 0 }]]);
  expect(order()).toEqual([]);
  expect(ctx.log).toHaveBeenCalledTimes(1);
  p.confirm();
  await waitExit();
  expect(order()).toEqual(['crashed']);
});

it('主动关闭中先撤卡、取消 SDK 调用，重入 close 共享结果，坏消费方不阻塞后续清理', async () => {
  spec.resources.cosyeeTools.push({ name: 'query', category: 'read', description: '读取', inputSchema: {} });
  const tool = deferred<{ content: [] }>();
  let signal: AbortSignal | undefined;
  ctx.host.callTool = (_, o) => { signal = o?.signal; return tool.promise; };
  let again: Promise<void> | undefined;
  const collect = emit;
  const s = await driver.start(spec, e => {
    collect(e);
    if (e.kind === 'request.closed') {
      again = s.close();
      throw observer;
    }
  });
  await s.prompt(prompt);
  const p = procs[0];
  const send = (id: string, request: Json) => p.send({ type: 'control_request', request_id: id, request });
  send('ask', { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: '确认？', options: [{ label: '是' }] }] } });
  send('call', { subtype: 'mcp_message', server_name: 'cosyee',
    message: { id: 'rpc', method: 'tools/call', params: { name: 'query' } } });
  expect(signal?.aborted).toBe(false);
  const hold = deferred<void>();
  p.stop.mockImplementation(async () => { await hold.promise; p.confirm(); });
  const closing = s.close();
  await tick();
  const beforeExit = { order: order(), aborted: signal?.aborted };
  hold.resolve();
  await closing;
  expect(beforeExit).toEqual({ order: ['request.closed'], aborted: true });
  expect(again).toBe(closing);
  expect(signal?.aborted).toBe(true);
  expect(order()).toEqual(['request.closed', 'interrupted', 'closed']);
  expect(p.stop).toHaveBeenCalledOnce();
  expect(await s.reply('ask', { kind: 'skip' })).toEqual({ ok: false, reason: 'stale' });
  tool.resolve({ content: [] });
  await tick();
  expect(p.frames.some(frame => frame.response?.request_id === 'call')).toBe(false);
});

it.each(['throw', 'reject'])('自动空闲回收时 stop 和日志 %s，原错误只记录一次且不会自动重试', async mode => {
  vi.mocked(ctx.log).mockImplementation(() => {
    if (mode === 'throw') throw observer;
    return Promise.reject(observer);
  });
  const s = await timed();
  const p = procs[0];
  p.stop.mockImplementation(() => {
    if (mode === 'throw') throw failure;
    return Promise.reject(failure);
  });
  await vi.advanceTimersByTimeAsync(59_999);
  expect(p.stop).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await vi.advanceTimersByTimeAsync(30 * 60_000);
  await expect(s.close()).rejects.toBe(failure);
  expect(ctx.log).toHaveBeenCalledTimes(1);
  expect(ctx.log).toHaveBeenCalledWith('warn', 'Claude 空闲回收失败');
  expect(p.stop).toHaveBeenCalledOnce();
  expect(order()).toEqual([]);
  p.confirm();
  await tick();
  expect(order()).toEqual(['closed']);
  expect(vi.getTimerCount()).toBe(0);
});

it('后台状态检查和日志失败也按原周期延后空闲回收', async () => {
  vi.mocked(ctx.log).mockImplementation(() => { throw observer; });
  const background = vi.fn().mockImplementationOnce(() => { throw failure; }).mockReturnValueOnce(true).mockReturnValue(false);
  await timed({ hasBackground: background });
  await vi.advanceTimersByTimeAsync(179_999);
  expect(procs[0].stop).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(procs[0].stop).toHaveBeenCalledOnce();
  expect(order()).toEqual(['closed']);
});

it('中断看门狗 stop 拒绝后关闭者收到原错，后台有记录，迟到退出不重收轮', async () => {
  const s = await timed();
  await s.prompt(prompt);
  const p = procs[0];
  p.stop.mockRejectedValue(failure);
  await s.interrupt();
  await vi.advanceTimersByTimeAsync(4_999);
  expect(p.stop).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(order()).toEqual(['interrupted']);
  await expect(s.close()).rejects.toBe(failure);
  expect(p.stop).toHaveBeenCalledOnce();
  expect(ctx.log).toHaveBeenCalledTimes(1);
  p.confirm();
  await tick();
  expect(order()).toEqual(['interrupted', 'closed']);
});

it.each(['compact', 'restore'])('手动压缩 %s 换进程失败保留 operationId、等待真实退出，不开放新写入者', async phase => {
  spec.native = { kind: 'claude', id: 'chat' };
  const s = await start();
  const index = phase === 'compact' ? 0 : 1;
  if (!index) procs[0].stop.mockRejectedValue(failure);
  await s.compact!({ operationId: 'tag' });
  await tick();
  if (index) {
    expect(procs).toHaveLength(2);
    procs[1].stop.mockRejectedValue(failure);
    procs[1].send({ type: 'system', subtype: 'compact_boundary' });
    procs[1].send({ type: 'result', subtype: 'success' });
    await tick();
  }
  expect(order()).toEqual(['running', 'failed', 'error']);
  expect(events.filter(e => e.kind === 'compaction').map(e => e.operationId)).toEqual(['tag', 'tag']);
  await expect(s.prompt(prompt)).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
  await expect(s.compact!({ operationId: 'second' })).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
  await expect(s.close()).rejects.toBe(failure);
  expect(procs).toHaveLength(index + 1);
  expect(procs[index].stop).toHaveBeenCalledOnce();
  expect(ctx.log).toHaveBeenCalledTimes(1);
  procs[index].confirm();
  await waitExit();
  expect(order()).toEqual(['running', 'failed', 'error', 'crashed']);
});

it('exit 先于托管器拒绝到达时保留退出证据，单独 close 或 error 信号不算退出', async () => {
  const s = await start();
  await s.prompt(prompt);
  const p = procs[0];
  p.child.emit('exit', 1, null);
  await tick();
  expect(order()).toEqual([]);
  p.exited.reject(observer);
  await tick();
  expect(order()).toEqual(['error', 'crashed']);
  await expect(s.close()).rejects.toBe(observer);
  expect(p.stop).not.toHaveBeenCalled();
  expect(p.listeners()).toEqual([0, 0, 0, 0, 0, 0]);
});

it('关闭失败取消待决控制请求，close 信号不能冒充托管退出', async () => {
  const s = await timed();
  const p = procs[0];
  const result = vi.fn();
  void s.context!().then(result, e => result(e.code));
  p.stop.mockRejectedValue(failure);
  await expect(s.close()).rejects.toBe(failure);
  p.child.emit('close', 0, null);
  await tick();
  expect(result).toHaveBeenCalledWith('ENGINE_UNAVAILABLE');
  expect(vi.getTimerCount()).toBe(0);
  expect(order()).toEqual([]);
  p.confirm();
  await tick();
  expect(order()).toEqual(['closed']);
});

it.each(['stop', 'exited'])('%s 无回应时有限等待，仍保留退出观察，不重发停止', async stuck => {
  const s = await timed();
  await s.prompt(prompt);
  const p = procs[0];
  const hold = deferred<void>();
  p.stop.mockImplementation(() => stuck === 'stop' ? hold.promise : Promise.resolve());
  const result = vi.fn();
  void s.close().then(result, e => result(e.code));
  await vi.advanceTimersByTimeAsync(30_000);
  const atDeadline = order();
  const calls = result.mock.calls.slice();
  hold.resolve();
  p.confirm();
  await tick();
  expect(calls).toEqual([['TIMEOUT']]);
  expect(atDeadline).toEqual(['interrupted']);
  expect(p.stop.mock.calls).toEqual([[{ graceMs: 5000 }]]);
  expect(order()).toEqual(['interrupted', 'closed']);
  expect(vi.getTimerCount()).toBe(0);
});

it('stdin.end 同步异常仍调用托管停止，不泄露底层信息', async () => {
  const s = await start();
  const p = procs[0];
  vi.spyOn(p.child.stdin, 'end').mockImplementationOnce(() => { throw new Error('private-marker'); });
  const error = await s.close().catch(e => e);
  expect(p.stop.mock.calls).toEqual([[{ graceMs: 5000 }]]);
  expect(error).toMatchObject({ code: 'INTERNAL' });
  expect(error.message).not.toContain('private-marker');
  expect(order()).toEqual(['closed']);
});

it('配置已写入但 spawn 失败时仍优先启动原错，清理和诊断错误均不能覆盖', async () => {
  withFile();
  const primary = fault('ENGINE_UNAVAILABLE', '测试启动失败');
  ctx.spawn = () => { throw primary; };
  vi.mocked(ctx.log).mockImplementation(() => { throw observer; });
  vi.spyOn(fs, 'unlink').mockRejectedValueOnce(failure);
  await expect(start()).rejects.toBe(primary);
  expect(ctx.log).toHaveBeenCalledTimes(1);
  expect(order()).toEqual([]);
});

it('调度器移除回调抛错时仍调用 stop，终态和账号释放不丢失', async () => {
  const unregister = vi.fn(() => { throw observer; });
  const s = await timed({ scheduler: { upsertKeyed: () => 'key', unregister } });
  await s.close();
  expect(unregister).toHaveBeenCalledTimes(1);
  expect(procs[0].stop).toHaveBeenCalledOnce();
  expect(order()).toEqual(['closed']);
  expect(ctx.log).toHaveBeenCalledTimes(1);
});

it('压缩时中断与主动关闭竞争，失败只报一次，未退出不派发压缩请求', async () => {
  spec.native = { kind: 'claude', id: 'chat' };
  const s = await start();
  const pending = deferred<void>();
  const p = procs[0];
  p.stop.mockImplementation(() => pending.promise);
  await s.compact!({ operationId: 'tag' });
  await s.interrupt();
  const closing = s.close();
  pending.reject(failure);
  await expect(closing).rejects.toBe(failure);
  await tick();
  expect(order()).toEqual(['running', 'failed', 'interrupted']);
  expect(p.stop).toHaveBeenCalledOnce();
  expect(ctx.log).toHaveBeenCalledTimes(1);
  expect(procs).toHaveLength(1);
  p.confirm();
  await waitExit();
  expect(order()).toEqual(['running', 'failed', 'interrupted', 'closed']);
});

it('版本探测超时停止失败时有界返回，dispose 复用原结果，真实退出才摘监听', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  setup = p => { p.stop.mockRejectedValue(failure); };
  const done = vi.fn();
  const probe = driver.probe().then(done);
  await vi.advanceTimersByTimeAsync(10_000);
  const p = procs[0];
  expect(done).toHaveBeenCalledWith({ available: false, reason: '找不到可用的 Claude CLI' });
  await expect(driver.dispose()).rejects.toBe(failure);
  expect(p.stop.mock.calls).toEqual([[{ graceMs: 0 }]]);
  expect(ctx.log).toHaveBeenCalledTimes(1);
  p.confirm();
  await probe;
  await tick();
  expect(p.listeners()).toEqual([0, 0, 0, 0, 0, 0]);
  expect(p.child.stdout.listenerCount('data')).toBe(0);
  await expect(driver.dispose()).resolves.toBeUndefined();
});

it.each(['exit', 'error'])('解绑 %s 触发外部 removeListener 抛错，不漏其它清理和退出', async event => {
  withFile();
  const s = await start();
  const p = procs[0];
  p.child.on('removeListener', name => { if (name === event) throw observer; });
  const result = await s.close().then(() => 'ok', e => e.code);
  expect(existsSync(p.file!)).toBe(false);
  expect(p.listeners()).toEqual([0, 0, 0, 0, 0, 0]);
  expect(order()).toEqual(['closed']);
  expect(result).toBe('ok');
  expect(ctx.log).toHaveBeenCalledTimes(1);
  await driver.release('one');
});

it('进程已启动但接管标准流失败，关闭失败也要继续持有原进程和配置', async () => {
  withFile();
  const spawned = deferred<void>();
  setup = p => {
    vi.spyOn(p.child.stderr, 'resume').mockImplementationOnce(() => { throw observer; });
    p.stop.mockRejectedValue(failure);
    spawned.resolve();
  };
  const result = vi.fn();
  void start().then(result, result);
  await spawned.promise;
  await tick();
  expect(result).toHaveBeenCalledWith(observer);
  const p = procs[0];
  expect(p.stop).toHaveBeenCalledOnce();
  expect(existsSync(p.file!)).toBe(true);
  await expect(driver.release('one')).rejects.toBe(failure);
  await expect(start()).rejects.toMatchObject({ code: 'CONFLICT' });
  p.confirm();
  await vi.waitFor(() => expect(existsSync(p.file!)).toBe(false), { interval: 5 });
  expect(p.listeners()).toEqual([0, 0, 0, 0, 0, 0]);
  expect(order()).toEqual([]);
});

it('排空时退出观察失败立即终止等待，不提前放开写入者，也不把故障说成进程退出', async () => {
  const s = await timed();
  await s.prompt(prompt);
  const result = vi.fn();
  void s.close({ drain: true }).then(result, result);
  await tick();
  const p = procs[0];
  p.exited.reject(observer);
  await tick();
  expect(result).toHaveBeenCalledWith(observer);
  expect(order()).toEqual(['error']);
  expect(events.find(e => e.kind === 'turn.end')).toMatchObject({
    data: { error: { code: 'ENGINE_UNAVAILABLE', message: 'Claude 进程连接已断开' } },
  });
  await expect(start()).rejects.toMatchObject({ code: 'CONFLICT' });
  p.child.emit('exit', 1, null);
  await tick();
  expect(order()).toEqual(['error', 'crashed']);
  expect(vi.getTimerCount()).toBe(0);
});

it('回收注销回调返回拒绝时安全记录，不改变已经成功的关闭', async () => {
  const unregister = vi.fn(async () => { throw observer; });
  const s = await timed({ scheduler: {
    upsertKeyed: () => 'key',
    unregister: unregister as unknown as NonNullable<ClaudeIdleOptions['scheduler']>['unregister'],
  } });
  await s.close();
  await tick();
  expect(order()).toEqual(['closed']);
  expect(ctx.log).toHaveBeenCalledTimes(1);
  expect(unregister).toHaveBeenCalledOnce();
});

it('启动中 release 遇到停止拒绝，启动者仍收释放错误，退出前不允许重开', async () => {
  setup = p => { p.stop.mockRejectedValue(failure); };
  const opening = start();
  const release = driver.release('one');
  const result = await Promise.allSettled([opening, release]);
  expect(result).toMatchObject([
    { status: 'rejected', reason: { code: 'ENGINE_UNAVAILABLE' } },
    { status: 'rejected', reason: failure },
  ]);
  expect(order()).toEqual([]);
  await expect(start()).rejects.toMatchObject({ code: 'CONFLICT' });
  procs[0].confirm();
  await waitExit();
  expect(order()).toEqual(['closed']);
  expect(procs[0].stop).toHaveBeenCalledOnce();
});

it('退出监听注册受阻时由托管退出承接，不能把存活进程配置当作未启动清掉', async () => {
  withFile();
  setup = p => {
    p.child.on('newListener', name => { if (name === 'exit') throw observer; });
    p.stop.mockRejectedValue(failure);
  };
  const result = await start().catch(e => e);
  const p = procs[0];
  expect(existsSync(p.file!)).toBe(true);
  expect(result).toBe(observer);
  expect(p.stop.mock.calls).toEqual([[{ graceMs: 5000 }]]);
  await expect(start()).rejects.toMatchObject({ code: 'CONFLICT' });
  p.confirm();
  await vi.waitFor(() => expect(existsSync(p.file!)).toBe(false), { interval: 5 });
  expect(p.listeners()).toEqual([0, 0, 0, 0, 0, 0]);
});

it('停止和清理都失败时原停止错误不被覆盖，旧退出不阻塞其它会话释放', async () => {
  withFile();
  const s = await start();
  const other = await driver.start({ ...spec, sessionId: 'other' }, emit);
  const [first, second] = procs;
  first.stop.mockImplementation(async () => { first.confirm(); throw failure; });
  const unlink = fs.unlink.bind(fs);
  vi.spyOn(fs, 'unlink').mockImplementation(async file => {
    if (file === first.file) throw new Error('private-marker');
    await unlink(file);
  });
  vi.mocked(ctx.log).mockImplementation(async () => { throw observer; });
  await expect(driver.release('one')).rejects.toBe(failure);
  await expect(s.close()).rejects.toBe(failure);
  await other.close();
  expect(order()).toEqual(['closed', 'closed']);
  expect(first.stop).toHaveBeenCalledOnce();
  expect(second.stop).toHaveBeenCalledOnce();
  expect(existsSync(first.file!)).toBe(true);
  expect(existsSync(second.file!)).toBe(false);
  expect(ctx.log).toHaveBeenCalledTimes(1);
  expect(ctx.log).toHaveBeenCalledWith('warn', 'Claude MCP 临时配置清理失败');
  expect(JSON.stringify(events)).not.toContain('private-marker');
});

it('版本探测接管标准流失败仍持有进程，销毁不重发停止', async () => {
  setup = p => {
    vi.spyOn(p.child.stderr, 'resume').mockImplementationOnce(() => { throw observer; });
    p.stop.mockImplementation(() => { throw failure; });
  };
  await expect(driver.probe()).resolves.toMatchObject({ available: false });
  const p = procs[0];
  expect(p.stop).not.toHaveBeenCalled();
  await expect(driver.dispose()).rejects.toBe(failure);
  await expect(driver.dispose()).rejects.toBe(failure);
  expect(p.stop.mock.calls).toEqual([[{ graceMs: 0 }]]);
  p.confirm();
  await tick();
  expect(p.listeners()).toEqual([0, 0, 0, 0, 0, 0]);
  expect(ctx.log).toHaveBeenCalledTimes(1);
});

it('已确认退出但配置还在清理，关闭等待归还后交付原 stop 错误', async () => {
  withFile();
  const s = await start();
  const p = procs[0];
  const hold = deferred<void>();
  const unlink = fs.unlink.bind(fs);
  vi.spyOn(fs, 'unlink').mockImplementationOnce(async file => { await hold.promise; await unlink(file); });
  p.stop.mockImplementation(async () => { p.confirm(); throw failure; });
  const result = vi.fn();
  const closing = s.close().then(result, result);
  await tick();
  const during = { file: existsSync(p.file!), calls: result.mock.calls.length, order: order() };
  hold.resolve();
  await closing;
  expect(during).toEqual({ file: true, calls: 0, order: [] });
  expect(result).toHaveBeenCalledWith(failure);
  expect(existsSync(p.file!)).toBe(false);
  expect(order()).toEqual(['closed']);
});

it('关闭待确认时仍允许同号无持久化查询，并发 close / release / dispose 共享第一次失败', async () => {
  const s = await start();
  const p = procs[0];
  const hold = deferred<void>();
  p.stop.mockImplementation(() => hold.promise);
  const closing = s.close();
  await tick();
  const ephemeral = await driver.start(testDriverStart('claude', { ...spec, spec: undefined, ephemeral: true }), emit).catch(() => undefined);
  const all = Promise.allSettled([closing, s.close(), driver.release('one'), driver.dispose()]);
  hold.reject(failure);
  const result = await all;
  expect(result.every(r => r.status === 'rejected' && r.reason === failure)).toBe(true);
  expect(p.stop.mock.calls).toEqual([[{ graceMs: 5000 }]]);
  expect(ephemeral).toBeDefined();
  expect(procs[1].stop).toHaveBeenCalledOnce();
  await ephemeral!.close();
  expect(order()).toEqual(['closed']);
  p.confirm();
  await tick();
  expect(order()).toEqual(['closed', 'closed']);
  await expect(driver.dispose()).resolves.toBeUndefined();
});

it('连接故障不提前宣告常驻任务消失，真实退出才清空后台状态', async () => {
  const s = await start();
  const p = procs[0];
  await s.prompt(prompt);
  p.send({ type: 'system', subtype: 'task_started', task_type: 'local_bash', task_id: 'daemon' });
  p.send({ type: 'result', subtype: 'success' });
  const sizes = () => events.flatMap(e => e.kind === 'background' ? [e.data.tasks.length] : []);
  expect(sizes()).toEqual([1]);
  p.exited.reject(observer);
  await tick();
  expect(sizes()).toEqual([1]);
  expect(order()).toEqual(['ok']);
  p.child.emit('exit', 1, null);
  await tick();
  expect(sizes()).toEqual([1, 0]);
  expect(order()).toEqual(['ok', 'crashed']);
});

it('后台状态回调返回拒绝时记录并保守延后，绝不加速回收', async () => {
  const background = vi.fn().mockRejectedValueOnce(observer).mockReturnValue(false);
  await timed({ hasBackground: background });
  await vi.advanceTimersByTimeAsync(119_999);
  expect(procs[0].stop).not.toHaveBeenCalled();
  expect(ctx.log).toHaveBeenCalledWith('warn', '无法确认 Claude 后台任务状态，延后回收');
  await vi.advanceTimersByTimeAsync(1);
  expect(order()).toEqual(['closed']);
});

it('同机不同 driver 不能接管未退出的原生写入者，异机独立，迟到退出后能换账号', async () => {
  const first = await start();
  const p = procs[0];
  p.stop.mockRejectedValue(failure);
  await expect(first.close()).rejects.toBe(failure);
  const other = createClaudeDriver({ ...ctx });
  const remote = createClaudeDriver({ ...ctx, machine: 'other' });
  const resume: DriverStart = { ...spec, sessionId: 'other', native: { kind: 'claude', id: spec.sessionId },
    account: { ...spec.account, accountId: 'two' } };
  try {
    const blocked = await other.start(resume, emit).then(() => 'started', e => e.code);
    expect(blocked).toBe('CONFLICT');
    expect(procs).toHaveLength(1);
    const independent = remote.start(resume, emit);
    await expect(independent).resolves.toBeDefined();
    await (await independent).close();
    await other.release('two');
    expect(p.stop).toHaveBeenCalledOnce();
    p.confirm();
    await tick();
    const next = await other.start(resume, emit);
    await driver.release('one');
    expect(procs[2].stop).not.toHaveBeenCalled();
    await next.close();
  } finally {
    p.confirm();
    await Promise.all([other.dispose(), remote.dispose()]);
  }
});
