import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { fault, type DriverSession, type DriverEvent, type DriverProcess, type DriverStart } from '../../contract.js';
import { StartAttempt } from '../../runtime/startAttempt.js';
import { barrier, cosyeeTools, FakeCli, turn } from './fake.js';
import { ToolBridge } from './resources.js';
import type { Family } from './rpc.js';
import type { Session } from './session.js';

vi.mock('node:fs/promises', async original => ({ ...await original<typeof fs>() }));

const families = ['codebuddy', 'dsh', 'kirocli', 'pi'] as const;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

async function setup(type: Family) {
  const f = new FakeCli(type);
  const log = vi.fn(f.ctx.log);
  const spawn = f.ctx.spawn;
  let processFor: (p: DriverProcess) => DriverProcess = p => p;
  const driver = await f.adapter.createDriver({ ...f.ctx, log, spawn: (...args) => processFor(spawn(...args)) });
  const spec = await f.spec();
  const emit = (e: DriverEvent) => { f.events.push(e); };
  const returned = new Map<Session, Promise<void>>();
  let unconfirmed: { session: Session; error: unknown } | undefined;
  const start = async (s: DriverStart = spec, send = emit) => {
    const session = await driver.start(s, send) as Session & DriverSession;
    const done = barrier();
    const leave = session.onClose!;
    session.onClose = () => { leave(); done.release(); };
    returned.set(session, done.wait);
    return session;
  };
  const exits = () => f.events.filter(e => e.kind === 'exit');
  onTestFinished(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const child of f.children) child.end();
    // 先等原始受控进程，再等每个会话实际归还。dispose 可能先因另一个会话失败。
    await Promise.all(f.children.map(child => child.process.exited));
    const [disposed] = await Promise.allSettled([driver.dispose()]);
    for (const [session, done] of returned) {
      if (session !== unconfirmed?.session) await done;
    }
    if (unconfirmed) {
      // 仅故意拒绝 exited 的替身永远无法确认。原始进程已经结束，拒绝也不会再转为成功。
      expect(disposed.status).toBe('rejected');
      if (disposed.status === 'rejected') expect(disposed.reason).toBe(unconfirmed.error);
      expect(unconfirmed.session.rpc.confirmed).toBe(false);
    } else if (disposed.status === 'rejected') throw disposed.reason;
    f.cleanup();
  });
  return { f, log, spec, driver, emit, start, exits,
    returned: (s: Session) => returned.get(s)!,
    wrap(fn: typeof processFor) { processFor = fn; },
    rejectedExit(session: Session, error: unknown) { unconfirmed = { session, error }; },
  };
}

it.each(families)('%s 已退出但 stop 拒绝，原错只归本次关闭，退出和归还各一次', async type => {
  const { f, start, driver, exits } = await setup(type);
  const s = await start();
  const c = f.child;
  const error = fault('INTERNAL', '停止失败');
  const stop = vi.spyOn(c.process, 'stop').mockImplementation(async () => { c.end(); throw error; });
  const closing = s.close();
  const release = driver.release('a');
  await expect(Promise.allSettled([closing, release])).resolves.toEqual([
    { status: 'rejected', reason: error }, { status: 'rejected', reason: error },
  ]);
  expect(exits(), '已确认退出，不可漏掉 exit').toMatchObject([{ data: { reason: 'closed' } }]);
  expect(existsSync(s.dir)).toBe(false);
  await driver.release('a');
  await s.close();
  expect(stop).toHaveBeenCalledTimes(1);
  expect(exits()).toHaveLength(1);
});

it.each(families)('%s 启动原错优先，失败补偿不污染账号的下一次释放', async type => {
  const { f, start, log, driver } = await setup(type);
  f.intercept = (m, c) => {
    if ((m.method ?? m.type) !== (type === 'pi' ? 'get_state' : 'initialize')) return false;
    c.reject(m, { message: '401 private-remote' });
    return true;
  };
  f.beforeStop = async c => { c.end(); throw new Error('private-stop'); };
  const failure = await start().catch(e => e);
  expect(failure, '启动失败必须保留登录错误').toMatchObject({ code: 'AUTH_REQUIRED' });
  expect(f.child.ended).toBe(true);
  expect(log).toHaveBeenCalledTimes(1);
  expect(JSON.stringify([log.mock.calls, failure.message])).not.toContain('private-');
  await driver.release('a');
});

it.each(['codebuddy', 'pi'] as const)('%s 未确认退出保留写入者，迟到退出再解除占用', async type => {
  const { f, spec, start, exits, driver } = await setup(type);
  const s = await start();
  const c = f.child;
  const error = fault('TIMEOUT', '未确认停止');
  const stop = vi.spyOn(c.process, 'stop').mockImplementation(() => { throw error; });
  await expect(s.close()).rejects.toBe(error);
  expect(exits()).toHaveLength(0);
  expect(existsSync(s.dir), '旧进程尚在，私有目录不能先删').toBe(true);
  await expect(driver.release('a')).rejects.toBe(error);
  await expect(start()).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(start({ ...spec, sessionId: 'new', native: s.native! })).rejects.toMatchObject({ code: 'CONFLICT' });
  const other = await start({ ...spec, account: { ...spec.account, accountId: 'b', home: path.join(f.root, 'b') } });
  const independent = await start({ ...spec, sessionId: 'independent' });
  await driver.release('b');
  expect(existsSync(other.dir)).toBe(false);
  expect(existsSync(independent.dir)).toBe(true);
  c.end();
  await vi.waitFor(() => expect(exits()).toHaveLength(2), { interval: 5 });
  expect(existsSync(s.dir)).toBe(false);
  const next = await start();
  await s.close();
  expect(stop).toHaveBeenCalledTimes(1);
  expect(existsSync(next.dir)).toBe(true);
  expect(existsSync(independent.dir)).toBe(true);
});

it('Kiro 真实管道中的提问随崩溃关闭，消费方同步抛错不打断回合和回收', async () => {
  const { f, start, emit, spec, exits, log } = await setup('kirocli');
  spec.resources.cosyeeTools = cosyeeTools;
  const s = await start(spec, e => {
    emit(e);
    if (e.kind === 'turn.end' || e.kind === 'exit') throw new Error('private-consumer');
  });
  f.scripts.push([{ kind: 'question', questions: [{ question: '继续？', options: [{ label: '是' }] }] }]);
  await s.prompt(turn());
  await vi.waitFor(() => expect(f.events.some(e => e.kind === 'request')).toBe(true), { interval: 5 });
  const id = f.events.find(e => e.kind === 'request')!.data.requestId;
  expect(() => f.child.process.child.emit('error', new Error('private-transport')), '回调异常不可穿透 error 监听').not.toThrow();
  await vi.waitFor(() => expect(exits()).toHaveLength(1), { interval: 5 });
  expect(f.events.filter(e => ['request.closed', 'turn.end', 'exit'].includes(e.kind)).map(e => e.kind))
    .toEqual(['request.closed', 'turn.end', 'exit']);
  expect(await s.reply(id, { kind: 'skip' })).toMatchObject({ ok: false, reason: 'stale' });
  expect(f.child.ended).toBe(true);
  expect(JSON.stringify(log.mock.calls)).not.toContain('private-');
});

it.each(['codebuddy', 'pi'] as const)('%s 桥下的真实 MCP 停止失败仍要清理其余资源', async type => {
  const { f, spec, start, driver, exits } = await setup(type);
  spec.resources.cosyeeTools = cosyeeTools;
  spec.resources.mcp = [{ name: 'sample', transport: 'stdio', command: 'fixture-mcp' }];
  const s = await start();
  const error = fault('INTERNAL', 'MCP 归还失败');
  f.beforeStop = async c => {
    if (c.command === 'fixture-mcp') { c.end(); throw error; }
  };
  await expect(s.close()).rejects.toBe(error);
  expect(f.children.map(c => c.ended)).toEqual([true, true]);
  expect(existsSync(s.dir), '桥失败也要尝试删目录').toBe(false);
  expect(exits(), '桥失败不能吞掉已确认退出').toHaveLength(1);
  await driver.release('a');
});

it('CodeBuddy 目录失败保留重试，已完成的桥、进程和终态不重复', async () => {
  const { f, start, exits, driver } = await setup('codebuddy');
  const s = await start();
  const error = fault('INTERNAL', '目录删除失败');
  const rm = vi.spyOn(fs, 'rm').mockRejectedValueOnce(error);
  const bridge = vi.spyOn(s.bridge, 'close');
  const stop = vi.spyOn(f.child.process, 'stop');
  await expect(driver.release('a')).rejects.toBe(error);
  expect(exits(), '目录故障与进程退出独立').toHaveLength(1);
  expect(existsSync(s.dir)).toBe(true);
  await driver.release('a');
  expect(existsSync(s.dir)).toBe(false);
  expect(rm).toHaveBeenCalledTimes(2);
  expect(bridge).toHaveBeenCalledTimes(1);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(exits()).toHaveLength(1);
});

it('Pi 关闭时不能在未完成的启动步骤之后再启动进程', async () => {
  const { f, start, driver } = await setup('pi');
  f.intercept = (m, c) => {
    if (m.type !== 'get_state') return false;
    c.reject(m, { message: 'unexpected spawn' });
    return true;
  };
  const before = barrier(), go = barrier();
  const original = ToolBridge.prototype.mcp;
  vi.spyOn(ToolBridge.prototype, 'mcp').mockImplementationOnce(async function (this: ToolBridge, ...params) {
    const list = await original.apply(this, params);
    before.release();
    await go.wait;
    return list;
  });
  const opened = start().catch(e => e);
  await before.wait;
  const release = driver.release('a');
  await tick();
  go.release();
  await release;
  const result = await opened;
  expect(f.children.length, '关闭之后不得再 spawn').toBe(0);
  expect(result).toMatchObject({ code: 'SESSION_CLOSED' });
});

it('Pi 未确认退出时不能用不同会话号再次打开同一文件', async () => {
  const { f, spec, start } = await setup('pi');
  const s = await start();
  const old = f.child;
  const error = fault('INTERNAL', '停止失败');
  vi.spyOn(old.process, 'stop').mockRejectedValue(error);
  await expect(s.close()).rejects.toBe(error);
  const attempt = await start({ ...spec, native: s.native!, sessionId: 'different' }).catch(e => e);
  expect(f.children.length, '写入者尚在，不得复用同一历史文件').toBe(1);
  expect(attempt).toMatchObject({ code: 'CONFLICT' });
  old.end();
});

it.each(['sync', 'async'] as const)('dsh 第一次换进程 %s 失败，不能自动再停或重开', async mode => {
  const { f, start, exits } = await setup('dsh');
  const s = await start();
  const old = f.child;
  old.send({ method: 'cosyee/turn/start', params: { sessionId: old.sid } });
  old.update({ sessionUpdate: 'usage_update', used: 10_000, size: 100_000 });
  old.send({ method: 'cosyee/turn/end', params: { sessionId: old.sid } });
  const error = fault('INTERNAL', '停止失败');
  const stop = vi.spyOn(old.process, 'stop').mockImplementation(() => {
    if (mode === 'sync') throw error;
    return Promise.reject(error);
  });
  const compact = s.compact!({ operationId: 'original' }).catch(e => e);
  expect(await compact).toBe(error);
  await tick();
  expect(stop, '不允许自动重复 stop').toHaveBeenCalledTimes(1);
  // 启动前已有一次独立的 Node 版本探测；不能再产生第三个进程或替换旧写入者。
  expect(f.children[0].args).toEqual(['--version']);
  expect(f.children[0].ended).toBe(true);
  expect(f.children, '未确认退出不能重建').toHaveLength(2);
  expect(f.children[1]).toBe(old);
  expect(existsSync(s.dir), '首次切换失败仍归旧进程').toBe(true);
  expect(exits()).toHaveLength(0);
  expect(f.events.filter(e => e.kind === 'compaction').map(e => [e.operationId, e.data.phase]))
    .toEqual([['original', 'running'], ['original', 'failed']]);
  old.end();
  await vi.waitFor(() => expect(exits()).toHaveLength(1), { interval: 5 });
});

it('Kiro 已确认退出，压缩回执与停止错各自收尾', async () => {
  const { f, start, exits } = await setup('kirocli');
  const s = await start();
  const accepted = barrier();
  f.intercept = (m, c) => {
    if (m.method !== '_kiro/session/compact') return false;
    c.reply(m, { success: true });
    accepted.release();
    return true;
  };
  const error = fault('INTERNAL', '停止失败');
  f.beforeStop = async c => { c.end(); throw error; };
  const result = s.compact!({ operationId: 'waiting' }).catch(e => e.code);
  await accepted.wait;
  await expect(s.close()).rejects.toBe(error);
  expect(await result).toBe('CANCELLED');
  expect(f.events.filter(e => e.kind === 'compaction').map(e => [e.operationId, e.data.phase]))
    .toEqual([['waiting', 'running'], ['waiting', 'failed']]);
  expect(f.events.at(-1)?.kind, '回执先于退出').toBe('exit');
  expect(exits()).toHaveLength(1);
});

it('CodeBuddy 进程声明失败和退出承诺拒绝均不能视为确认退出', async () => {
  const { f, start, wrap, rejectedExit, exits, driver } = await setup('codebuddy');
  const error = fault('INTERNAL', '未收到退出确认');
  let reject!: (e: unknown) => void;
  const exited: DriverProcess['exited'] = new Promise((_, fail) => { reject = fail; });
  const stop = vi.fn(async () => {});
  wrap(p => ({ ...p, stop, exited }));
  const s = await start();
  rejectedExit(s, error);
  reject(error);
  await tick();
  await expect(driver.release('a')).rejects.toBe(error);
  expect(exits()).toHaveLength(0);
  expect(stop).toHaveBeenCalledTimes(1);
  await expect(start()).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(existsSync(s.dir), 'exited 拒绝不能删除私有目录').toBe(true);
  expect(f.child.ended).toBe(false);
});

it('Pi 同步 stop 抛错时释放中重入，所有调用者收到同一首错', async () => {
  const { f, start, driver, exits } = await setup('pi');
  const s = await start();
  const c = f.child;
  const first = fault('INTERNAL', '停止失败');
  const later = fault('INTERNAL', '目录失败');
  const joined: Promise<unknown>[] = [];
  const stop = vi.spyOn(c.process, 'stop').mockImplementation(() => {
    if (!joined.length && stop.mock.calls.length === 1) joined.push(driver.release('a').catch(e => e));
    c.end();
    throw first;
  });
  vi.spyOn(fs, 'rm').mockRejectedValueOnce(later);
  const result = await s.close().catch(e => e);
  const [other] = await Promise.all(joined);
  expect(stop, '重入不得重复停止').toHaveBeenCalledTimes(1);
  expect(result, '后续清理不能盖停止错').toBe(first);
  expect(other).toBe(first);
  expect(exits()).toHaveLength(1);
  await driver.release('a');
  expect(existsSync(s.dir)).toBe(false);
});

it.each(['先退出', '后退出'])('CodeBuddy 传输报错，%s与停止拒绝交错，后台只记录一次', async order => {
  const { f, start, exits, log, driver } = await setup('codebuddy');
  const s = await start();
  const c = f.child;
  const error = fault('INTERNAL', 'private-stop');
  const stopping = barrier(), proceed = barrier();
  log.mockImplementation(() => {
    if (order === '先退出') throw new Error('private-log');
    return Promise.reject(new Error('private-log'));
  });
  f.beforeStop = async () => { stopping.release(); await proceed.wait; throw error; };
  c.process.child.emit('error', new Error('private-stream'));
  await stopping.wait;
  const joined = driver.release('a').catch(e => e);
  if (order === '先退出') c.end();
  proceed.release();
  expect(await joined).toBe(error);
  if (order === '后退出') {
    expect(exits()).toHaveLength(0);
    c.end();
  }
  await vi.waitFor(() => expect(exits().length, '迟到退出也必须归还').toBe(1), { interval: 5 });
  expect(exits()[0].data).toMatchObject({ reason: 'crashed', error: { code: 'ENGINE_UNAVAILABLE' } });
  await tick();
  expect(log).toHaveBeenCalledTimes(1);
  expect(JSON.stringify([log.mock.calls, exits()])).not.toContain('private-');
  await s.close();
});

it.each(families)('%s 正常关闭去掉自己的监听，不动别的监听', async type => {
  const { f, start, exits } = await setup(type);
  const s = await start();
  const c = f.child;
  const keep = () => {};
  c.stdout.on('data', keep);
  c.process.child.on('error', keep);
  await s.close();
  expect(c.stdout.listeners('data'), 'stdout 不应留有 RPC 监听').toEqual([keep]);
  expect(c.process.child.listeners('error')).toEqual([keep]);
  for (const stream of [c.stdin, c.stdout, c.stderr]) expect(stream.listenerCount('error')).toBe(0);
  expect(c.stderr.listenerCount('data')).toBe(0);
  expect(exits()).toHaveLength(1);
});

it.each(['stop', 'exited'] as const)('CodeBuddy %s 不返回，等待有界且迟到退出只补收尾', async mode => {
  const { f, start, exits } = await setup('codebuddy');
  const s = await start();
  const hold = barrier();
  const stopping = barrier();
  const c = f.child;
  const stop = vi.spyOn(c.process, 'stop').mockImplementation(async () => {
    stopping.release();
    if (mode === 'stop') await hold.wait;
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let result: string | undefined;
  const closing = s.close().then(() => { result = 'closed'; }, e => { result = e.code; });
  await stopping.wait;
  await vi.advanceTimersByTimeAsync(30_001);
  try {
    expect(result, '停止或退出失联须返回有界错误').toBe('TIMEOUT');
    expect(exits()).toHaveLength(0);
    expect(existsSync(s.dir)).toBe(true);
  } finally {
    hold.release();
    c.end();
    vi.useRealTimers();
    await closing;
  }
  await vi.waitFor(() => expect(exits()).toHaveLength(1), { interval: 5 });
  expect(stop).toHaveBeenCalledTimes(1);
});

it('Kiro 最后一条配置应答与退出同批，不能交回死连接', async () => {
  const { f, start, driver } = await setup('kirocli');
  f.intercept = (m, c) => {
    if (m.params?.configId !== 'contentCollection') return false;
    c.reply(m);
    c.end();
    return true;
  };
  const result = await start().then(() => 'opened', e => e.code);
  expect(result, '握手期退出不能返回已打开').toBe('ENGINE_UNAVAILABLE');
  await driver.release('a');
});

it('Pi 失败回调返回被拒的 Promise，不得影响启动、压缩与退出', async () => {
  const { f, spec, start, emit, exits, log } = await setup('pi');
  const consumer = new Error('private-observer');
  const s = await start(spec, e => {
    emit(e);
    return Promise.reject(consumer);
  });
  await s.compact!({ operationId: 'api' });
  await s.close();
  await tick();
  expect(exits()).toHaveLength(1);
  expect(f.events.filter(e => e.kind === 'compaction').map(e => e.data.phase)).toEqual(['running', 'done']);
  expect(log, '同一异常对象只记录一次').toHaveBeenCalledTimes(1);
  expect(JSON.stringify(log.mock.calls)).not.toContain('private-');
});

it('Pi 主进程结束，桥下进程未确认时不误报回收', async () => {
  const { f, spec, start, exits, driver } = await setup('pi');
  spec.resources.mcp = [{ name: 'sample', transport: 'stdio', command: 'fixture-mcp' }];
  const s = await start();
  const relay = f.children.find(c => c.command === 'fixture-mcp')!;
  const error = fault('TIMEOUT', 'MCP 未确认退出');
  const stop = vi.spyOn(relay.process, 'stop').mockRejectedValue(error);
  await expect(s.close()).rejects.toBe(error);
  await expect(driver.release('a')).rejects.toBe(error);
  expect(exits()).toHaveLength(0);
  expect(existsSync(s.dir)).toBe(true);
  relay.end();
  await vi.waitFor(() => expect(exits().length, '桥下进程确认后应补释放').toBe(1), { interval: 5 });
  expect(existsSync(s.dir)).toBe(false);
  expect(stop).toHaveBeenCalledTimes(1);
});

it.each(['并发', '到期'] as const)('Pi 排空%s后普通关闭无需再等一小时', async mode => {
  const { f, start, spec, driver, exits } = await setup('pi');
  spec.resources.cosyeeTools = cosyeeTools;
  const s = await start();
  const c = f.child;
  c.send({ type: 'agent_start' });
  const stop = vi.spyOn(c.process, 'stop');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let outcome: string | undefined;
  let release: Promise<PromiseSettledResult<void>[]> | undefined;
  const drain = s.close({ drain: true }).then(() => { outcome = 'closed'; }, e => { outcome = e.code; });
  try {
    await vi.advanceTimersByTimeAsync(mode === '到期' ? 3_599_999 : 30_001);
    expect(outcome).toBeUndefined();
    if (mode === '到期') {
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toBe('TIMEOUT');
    }
    expect(stop).not.toHaveBeenCalled();
    expect(exits()).toHaveLength(0);
    expect(existsSync(s.dir)).toBe(true);
    release = Promise.allSettled([driver.release('a')]);
    await vi.advanceTimersByTimeAsync(1);
    expect(stop, '普通关闭应走原中断流程').toHaveBeenCalledTimes(1);
    expect(await release).toEqual([{ status: 'fulfilled', value: undefined }]);
    await drain;
    expect(outcome).toBe(mode === '到期' ? 'TIMEOUT' : 'closed');
    expect(exits()).toHaveLength(1);
    expect(f.events.filter(e => e.kind === 'turn.end')).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    if (!c.ended) c.send({ type: 'agent_settled' });
    await Promise.all([drain, release]);
  }
});

it('CodeBuddy 启动业务错误不被补偿超时覆盖，迟到退出仍归还', async () => {
  const { f, start, exits, log, driver } = await setup('codebuddy');
  const dirs: string[] = [];
  const origMkdtemp = fs.mkdtemp;
  vi.spyOn(fs, 'mkdtemp').mockImplementation(async (...a) => {
    const dir = await origMkdtemp(...a);
    dirs.push(dir);
    return dir;
  });
  const stopping = barrier(), go = barrier();
  f.intercept = (m, c) => {
    if (m.method !== 'initialize') return false;
    c.reject(m, { message: '401 private-boot' });
    return true;
  };
  f.beforeStop = async () => { stopping.release(); await go.wait; };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let code: string | undefined;
  const opening = start().catch(e => { code = e.code; });
  try {
    await stopping.wait;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(code).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(code, '补偿超时保留启动业务错误').toBe('AUTH_REQUIRED');
    expect(log).toHaveBeenCalledTimes(1);
    expect(exits()).toHaveLength(0);
    expect(dirs).toHaveLength(1);
    expect(existsSync(dirs[0]), '未确认退出前临时目录不得先删').toBe(true);
    await expect(start(), '未归还前仍占住原会话').rejects.toMatchObject({ code: 'CONFLICT' });
  } finally {
    vi.useRealTimers();
    go.release();
    await opening;
  }
  await vi.waitFor(() => expect(existsSync(dirs[0]), '迟到退出后临时目录应删除').toBe(false), { interval: 5 });
  expect(exits(), '启动未成功不得补发 exit').toHaveLength(0);
  // 迟到退出后账号占用已归还，可正常重新启动与释放
  f.intercept = undefined;
  f.beforeStop = undefined;
  const next = await start();
  await next.close();
  await driver.release('a');
});

it('Pi 停止方法已返回却没有确认或错误，仍给受控错误', async () => {
  const { f, start, exits, driver } = await setup('pi');
  const s = await start();
  const stop = vi.spyOn(s.rpc, 'stop').mockResolvedValueOnce(undefined);
  try {
    const first = await s.close().catch(e => e);
    expect(first, '未确认退出不能拒绝 undefined').toMatchObject({ code: 'TIMEOUT' });
    await expect(driver.release('a')).rejects.toBe(first);
    expect(existsSync(s.dir)).toBe(true);
    expect(exits()).toHaveLength(0);
  } finally {
    f.child.end();
    await f.child.process.exited;
  }
  await vi.waitFor(() => expect(exits()).toHaveLength(1), { interval: 5 });
  expect(stop).toHaveBeenCalledTimes(1);
});

it('Kiro 清单业务失败与停止失败并存时仍保留首错', async () => {
  const { f, driver, spec, log } = await setup('kirocli');
  const first = fault('UNSUPPORTED', '清单不可用');
  vi.spyOn(ToolBridge.prototype, 'inventory').mockImplementationOnce(() => { throw first; });
  f.beforeStop = async c => { c.end(); throw new Error('private-stop'); };
  const result = driver.inventory(spec.account, { cwd: spec.cwd, resources: spec.resources });
  await expect(result).rejects.toBe(first);
  expect(log).toHaveBeenCalledTimes(1);
  expect(f.child.ended).toBe(true);
});

it('CodeBuddy 目录超时不能覆盖停止首错或重复删除', async () => {
  const { f, start, driver, exits } = await setup('codebuddy');
  const s = await start();
  const first = fault('INTERNAL', '停止失败');
  f.beforeStop = async c => { c.end(); throw first; };
  const entered = barrier(), go = barrier(), done = barrier();
  const original = fs.rm;
  const remove = vi.spyOn(fs, 'rm').mockImplementationOnce(async (...params) => {
    entered.release();
    await go.wait;
    await original(...params);
    done.release();
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let result: unknown;
  const release = driver.release('a').catch(e => { result = e; });
  try {
    await entered.wait;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(result, '目录超时保留停止首错').toBe(first);
    await expect(s.close()).rejects.toBe(first);
    expect(exits()).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    go.release();
    await done.wait;
    await release;
  }
  await tick();
  await driver.release('a');
  expect(remove).toHaveBeenCalledTimes(1);
  expect(existsSync(s.dir)).toBe(false);
});

it('CodeBuddy 停止和退出分别限时，不能把两步缩成一个总时限', async () => {
  const { f, start, exits } = await setup('codebuddy');
  const s = await start();
  const c = f.child;
  const entered = barrier(), go = barrier();
  const stop = vi.spyOn(c.process, 'stop').mockImplementation(async () => { entered.release(); await go.wait; });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let result: string | undefined;
  const closing = s.close().then(() => { result = 'closed'; }, e => { result = e.code; });
  try {
    await entered.wait;
    await vi.advanceTimersByTimeAsync(29_999);
    go.release();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(result, '退出确认尚未用完自己的等待时间').toBeUndefined();
    expect(exits()).toHaveLength(0);
  } finally {
    vi.useRealTimers();
    go.release();
    c.end();
    await closing;
  }
  expect(result).toBe('closed');
  expect(stop).toHaveBeenCalledTimes(1);
  expect(exits()).toHaveLength(1);
});

it.each(['bridge', 'onClose'] as const)('Pi %s 迟到完成时不重复调用，不提前归还', async step => {
  const { start, driver, exits, returned } = await setup('pi');
  const s = await start();
  const entered = barrier(), go = barrier(), done = barrier();
  const remove = vi.spyOn(fs, 'rm');
  const original = step === 'bridge' ? s.bridge.close.bind(s.bridge) : s.onClose!;
  const held = vi.fn(async () => {
    entered.release();
    await go.wait;
    await original();
    done.release();
  });
  if (step === 'bridge') s.bridge.close = held;
  else s.onClose = held;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let first: unknown;
  const release = driver.release('a').catch(e => { first = e; });
  try {
    await entered.wait;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(first).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    if (step === 'bridge') {
      expect(remove, '桥等待到期应继续目录清理').toHaveBeenCalledTimes(1);
      await release; // 目录删除是独立的真实 I/O。
    }
    expect(first, '收尾步骤不能永久挂起').toMatchObject({ code: 'TIMEOUT' });
    await expect(driver.release('a')).rejects.toBe(first);
    expect(exits()).toHaveLength(1);
  } finally {
    vi.useRealTimers();
    go.release();
    await Promise.all([done.wait, release]);
  }
  await returned(s);
  await driver.release('a');
  expect(held).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledTimes(1);
  expect(exits()).toHaveLength(1);
  expect(existsSync(s.dir)).toBe(false);
});

it.each(['先退出', '后退出'] as const)('Pi 中继%s，桥超时后迟拒，确认退出且桥结算才自动归还', async order => {
  const { start, f, spec, driver, returned, exits } = await setup('pi');
  spec.resources.mcp = [{ name: 'sample', transport: 'stdio', command: 'fixture-mcp' }];
  const s = await start();
  const relay = f.children.find(c => c.command === 'fixture-mcp')!;
  const error = fault('INTERNAL', '中继停止失败');
  const stop = vi.spyOn(relay.process, 'stop').mockRejectedValue(error);
  const report = vi.spyOn(s, 'report');
  const leave = vi.fn(s.onClose!);
  s.onClose = leave;
  const entered = barrier(), go = barrier();
  // 只延迟桥的原始拒绝；pending/released 由 FakeCli 中继的 exited 和实际断连决定。
  const original = s.bridge.close.bind(s.bridge);
  const close = vi.spyOn(s.bridge, 'close').mockImplementationOnce(async () => {
    try { await original(); }
    finally { entered.release(); await go.wait; }
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const release = driver.release('a').catch(e => e);
  try {
    await entered.wait;
    if (order === '先退出') {
      relay.end();
      await relay.process.exited;
      expect(s.bridge.pending).toBeUndefined();
      expect(s.bridge.released).toBe(true);
    }
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await release).toMatchObject({ code: 'TIMEOUT' });
    expect(leave, '桥尚未结算').not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalledWith(error);
    vi.useRealTimers();
    go.release();
    await tick();
    expect(report).toHaveBeenCalledWith(error);
    if (order === '后退出') {
      expect(s.bridge.pending).toBeDefined();
      expect(s.bridge.released).toBe(false);
      expect(leave, '迟拒不能替代退出确认').not.toHaveBeenCalled();
      expect(exits()).toHaveLength(0);
      relay.end();
      await relay.process.exited;
    }
    await vi.waitFor(() => expect(leave).toHaveBeenCalledTimes(1), { interval: 5 });
    await returned(s);
    await tick();
    expect(leave).toHaveBeenCalledTimes(1);
    expect(exits()).toHaveLength(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    go.release();
    if (!relay.ended) relay.end();
    await release;
  }
});

it('Pi dispose 先拒绝也要等另一会话和迟到退出实际归还', async () => {
  const { start, f, spec, driver, returned, exits } = await setup('pi');
  const a = await start();
  const first = f.child;
  const b = await start({ ...spec, sessionId: 'second' });
  const second = f.child;
  const error = fault('INTERNAL', '第一进程停止失败');
  const entered = barrier(), go = barrier();
  const stopA = vi.spyOn(first.process, 'stop').mockImplementation(() => { throw error; });
  const stopB = vi.spyOn(second.process, 'stop').mockImplementation(async () => {
    entered.release();
    await go.wait;
    second.end();
  });
  const disposal = Promise.allSettled([driver.dispose()]);
  try {
    await entered.wait;
    expect(await disposal).toEqual([{ status: 'rejected', reason: error }]);
    expect(exits()).toHaveLength(0);
    expect(existsSync(a.dir) && existsSync(b.dir)).toBe(true);
  } finally {
    first.end();
    go.release();
    await Promise.all([disposal, returned(a), returned(b)]);
  }
  await Promise.all([first.process.exited, second.process.exited]);
  expect(stopA).toHaveBeenCalledTimes(1);
  expect(stopB).toHaveBeenCalledTimes(1);
  expect(existsSync(a.dir) || existsSync(b.dir)).toBe(false);
  await vi.waitFor(() => expect(exits()).toHaveLength(2), { interval: 5 });
});

it.each(['同步抛错', '异步拒绝'] as const)('CodeBuddy onClose %s只重试归还，不能覆盖停止原错', async mode => {
  const { start, driver, f, exits } = await setup('codebuddy');
  const s = await start();
  const first = fault('INTERNAL', '停止失败');
  const later = fault('INTERNAL', '归还失败');
  const stop = vi.spyOn(f.child.process, 'stop').mockImplementation(() => { f.child.end(); throw first; });
  const remove = vi.spyOn(fs, 'rm');
  const leave = s.onClose!;
  const returned = vi.fn((): void | Promise<never> => {
    if (returned.mock.calls.length > 1) return leave();
    if (mode === '同步抛错') throw later;
    return Promise.reject(later);
  });
  s.onClose = returned;
  await expect(driver.release('a')).rejects.toBe(first);
  expect(exits()).toHaveLength(1);
  await driver.release('a');
  expect(returned).toHaveBeenCalledTimes(2);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledTimes(1);
  expect(exits()).toHaveLength(1);
});

it('Pi 排空时限只结束等待，迟到回合自然结束后继续归还', async () => {
  const { start, spec, f, returned, exits } = await setup('pi');
  spec.resources.cosyeeTools = cosyeeTools;
  const s = await start();
  const c = f.child;
  c.send({ type: 'agent_start' });
  const stop = vi.spyOn(c.process, 'stop');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const draining = Promise.allSettled([s.close({ drain: true })]);
  try {
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(await draining).toMatchObject([{ status: 'rejected', reason: { code: 'TIMEOUT' } }]);
    expect(stop).not.toHaveBeenCalled();
    expect(exits()).toHaveLength(0);
  } finally {
    vi.useRealTimers();
    c.send({ type: 'agent_settled' });
    await Promise.all([draining, returned(s)]);
  }
  await vi.waitFor(() => expect(exits()).toHaveLength(1), { interval: 5 });
  expect(stop).toHaveBeenCalledTimes(1);
});

it.each(families)('%s 启动阶段 RPC 报错时不发 exit，StartAttempt 保留脱敏业务错误并归还资源', async type => {
  const { f, spec, driver, exits } = await setup(type);
  const dirs: string[] = [];
  const origMkdir = fs.mkdtemp;
  vi.spyOn(fs, 'mkdtemp').mockImplementation(async (...a) => {
    const dir = await origMkdir(...a);
    dirs.push(dir);
    return dir;
  });
  f.intercept = (m, c) => {
    if ((m.method ?? m.type) !== (type === 'pi' ? 'get_state' : 'initialize')) return false;
    c.reject(m, { message: '401 sk-secret-123 https://api.example.test user@example.test /home/secret' });
    return true;
  };
  const attempt = new StartAttempt();
  const err = await attempt.run(
    emit => driver.start(spec, emit),
    event => {
      f.events.push(event);
      if (event.kind === 'exit') attempt.cancel(fault('ENGINE_UNAVAILABLE', '引擎启动时退出'));
    },
  ).then(() => null, e => e);
  expect(err).toMatchObject({ code: 'AUTH_REQUIRED' });
  expect(err.message).not.toMatch(/sk-secret|api\.example|user@example|\/home\/secret|引擎启动时退出/);
  expect(exits()).toHaveLength(0);
  expect(f.child.ended).toBe(true);
  expect(dirs).toHaveLength(1);
  expect(existsSync(dirs[0])).toBe(false);
  // 资源和账号占用已归还，后续可正常启动与释放
  f.intercept = undefined;
  const next = await driver.start(spec, e => { f.events.push(e); });
  await next.close();
  expect(exits()).toHaveLength(1);
});

it.each(['codebuddy', 'pi'] as const)('%s 启动阶段进程自行崩溃仍报退出错误并归还资源', async type => {
  const { f, spec, driver, exits } = await setup(type);
  f.intercept = (m, c) => {
    if ((m.method ?? m.type) !== (type === 'pi' ? 'get_state' : 'initialize')) return false;
    c.end();
    return true;
  };
  const attempt = new StartAttempt();
  const err = await attempt.run(
    emit => driver.start(spec, emit),
    event => {
      f.events.push(event);
      if (event.kind === 'exit') attempt.cancel(fault('ENGINE_UNAVAILABLE', '引擎启动时退出'));
    },
  ).then(() => null, e => e);
  expect(err).toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  expect(exits()).toHaveLength(0);
  expect(f.child.ended).toBe(true);
  await driver.release('a');
});
