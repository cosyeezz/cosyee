import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Acp } from './agy/acp.js';
import { createAgyEngine } from './agy/index.js';
import { MainHooks } from './agy/hookCli.js';
import { createPiEngine } from './pi/index.js';
import { createCodexEngine } from './codex/index.js';
import { PiRpcProcess } from '../delegate/piRpc.js';
import { CodexPool } from '../delegate/codexAppServer.js';
import { AcpPool } from '../delegate/acp.js';
import * as proxy from '../proxy/runtime.js';

const { spawn, kill, capabilities } = vi.hoisted(() => ({
  spawn: vi.fn(), kill: vi.fn(), capabilities: vi.fn(),
}));
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(), spawn,
}));
vi.mock('../claude/bin.js', async original => ({
  ...await original<typeof import('../claude/bin.js')>(), killTree: kill, killTreeSync: kill,
}));
vi.mock('../childRegistry.js', async original => ({
  ...await original<typeof import('../childRegistry.js')>(), recordChild: vi.fn(),
}));
vi.mock('../accounts/pi-status.js', async original => ({
  ...await original<typeof import('../accounts/pi-status.js')>(), ensurePiCustomCapabilities: capabilities,
}));

class Child extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill = vi.fn();
  pid: number | undefined = 12345;
  close() { this.emit('close', 0, null); }
  reply(id: number, result: unknown) {
    this.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
  }
}
let dir: string;
let child: Child;
const onExit = vi.fn();
const onNativeId = vi.fn();
function init() {
  return {
    isNew: true, cwd: dir, sessionId: 'session', config: { model: 'test/model', effort: 'low' as const },
    extraEnv: () => ({ COSYEE_API_URL: 'http://127.0.0.1:1' }),
    hooks: { onExit, onEvent: vi.fn(), onTurnEnd: vi.fn(), onStatus: vi.fn(), onSettings: vi.fn() },
  };
}
function codex() {
  return createCodexEngine(init(), { codexPath: path.join(dir, 'fake.mjs'), accountDir: dir, onNativeId });
}
function pi() {
  return createPiEngine(init(), {
    piPath: path.join(dir, 'fake.mjs'), accountDir: dir, sessionFile: path.join(dir, 'session.jsonl'), onNativeId,
  });
}
function agy() {
  return createAgyEngine(init(), { agyPath: 'fake', accountDir: dir, onNativeId });
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
beforeEach(() => {
  vi.clearAllMocks();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'child-lifetime-'));
  vi.stubEnv('COSYEE_HOME', dir);
  fs.writeFileSync(path.join(dir, 'fake.mjs'), '');
  child = new Child();
  spawn.mockReset().mockReturnValue(child);
  vi.spyOn(MainHooks.prototype, 'listen').mockResolvedValue('http://127.0.0.1:1');
});
afterEach(async () => {
  child.close();
  await tick();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

it('ACP 池未产生 PID 的启动错误无需等待 close，迟到 close 不影响替换实例', async () => {
  const pool = new AcpPool({ kill });
  const account = { id: 'a', dir };
  const failed = child;
  failed.pid = undefined;
  try {
    pool.prewarm('fake', dir, account);
    expect(pool.hasAccountProcess('a')).toBe(true);
    failed.emit('error', Error('fake'));
    expect(pool.hasAccountProcess('a')).toBe(false);
    expect(kill).not.toHaveBeenCalled();
    child = new Child();
    spawn.mockReturnValue(child);
    pool.prewarm('fake', dir, account);
    failed.close();
    expect(pool.stats().processes).toBe(1);
    child.close();
    await tick();
    expect(pool.stats().processes).toBe(0);
  } finally {
    pool.dispose();
  }
});

it.each([true, false])('ACP 启动错误无 pid=%s，拒绝请求和关闭通知分离', async missing => {
  if (missing) child.pid = undefined;
  const proc = new Acp('fake', [], dir, {}, vi.fn(), vi.fn(), onExit);
  const request = proc.call('initialize', {});
  child.emit('error', Error('fake'));
  await expect(request).rejects.toThrow();
  expect(proc.closed).toBe(missing);
  expect(onExit).toHaveBeenCalledTimes(missing ? 1 : 0);
  child.close();
  expect(onExit).toHaveBeenCalledTimes(1);
});

it.each(['initialize', 'history'])('Agy %s 失败只请求终止，等真实关闭', async mode => {
  const engine = agy();
  engine.start();
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
  if (mode === 'initialize') child.stdout.write('{"id":1,"error":{"message":"fake"}}\n');
  else engine['persistMessage'](Promise.reject(Error('fake')));
  await vi.waitFor(() => expect(child.kill).toHaveBeenCalled());
  expect(onExit).not.toHaveBeenCalled();
  child.emit('exit', 1);
  child.kill.mockClear();
  engine.killSync();
  expect(child.kill).not.toHaveBeenCalled();
  expect(onExit).not.toHaveBeenCalled();
  child.close();
  await tick();
  expect(onExit).toHaveBeenCalledTimes(1);
});

it('Agy 等待本机桥时关停，迟到的监听结果不能再创建进程', async () => {
  let done!: (value: string) => void;
  const listening = new Promise<string>(resolve => { done = resolve; });
  vi.mocked(MainHooks.prototype.listen).mockReturnValueOnce(listening);
  const engine = agy();
  engine.start();
  await vi.waitFor(() => expect(MainHooks.prototype.listen).toHaveBeenCalled());
  engine.shutdown();
  expect(onExit).not.toHaveBeenCalled();
  done('http://127.0.0.1:1');
  await tick();
  expect(spawn).not.toHaveBeenCalled();
  expect(onExit).toHaveBeenCalledTimes(1);
});

it.each([true, false])('Pi RPC 无 pid=%s，error 和 exit 不代替已有进程的 close', async missing => {
  if (missing) child.pid = undefined;
  const proc = new PiRpcProcess({ cwd: dir, env: {}, command: 'fake', args: [], verbatim: false });
  void proc.exited.then(onExit);
  const request = proc.request('get_state');
  child.emit('error', Error('fake'));
  await expect(request).rejects.toThrow();
  child.emit('exit', 1);
  await tick();
  expect(onExit).toHaveBeenCalledTimes(missing ? 1 : 0);
  expect(proc.alive).toBe(!missing);
  child.close();
  await proc.exited;
  expect(onExit).toHaveBeenCalledTimes(1);
});

it.each([[2, null], [null, 'SIGTERM']] as const)('Pi exit(%s,%s) 立即报告原因，close 才释放', async (code, signal) => {
  const proc = new PiRpcProcess({ cwd: dir, env: {}, command: 'fake', args: [], verbatim: false });
  void proc.exited.then(onExit);
  const pending = proc.request('prompt', {}, 0);
  expect(proc.exitMessage()).toContain('（?）');
  child.emit('exit', code, signal);
  const reason = `（${code ?? signal}）`;
  await expect(pending).rejects.toThrow(reason);
  await expect(proc.request('get_state')).rejects.toThrow(reason);
  expect(proc.alive).toBe(true);
  expect(onExit).not.toHaveBeenCalled();
  child.emit('close', code, signal);
  await proc.exited;
  expect(proc.alive).toBe(false);
  expect(onExit).toHaveBeenCalledOnce();
});

it('Pi 等待代理就绪时关停，迟到结果不启动进程', async () => {
  let done!: () => void;
  vi.spyOn(proxy, 'proxyPending').mockReturnValueOnce(true);
  const wait = vi.spyOn(proxy, 'waitProxyReady').mockReturnValueOnce(new Promise<void>(resolve => { done = resolve; }));
  const engine = pi();
  engine.start();
  const loaded = expect(engine.loadSession()).rejects.toThrow('Pi 已关闭');
  try {
    await vi.waitFor(() => expect(wait).toHaveBeenCalled());
    engine.shutdown();
    engine.killSync();
    expect(onExit).not.toHaveBeenCalled();
  } finally {
    done();
    await loaded;
    await tick();
  }
  expect(spawn).not.toHaveBeenCalled();
  expect(onExit).toHaveBeenCalledTimes(1);
});

it('Pi 等待能力目录时关停，迟到结果不启动进程', async () => {
  let done!: () => void;
  capabilities.mockReturnValueOnce(new Promise<void>(resolve => { done = resolve; }));
  const engine = pi();
  engine.start();
  const loaded = expect(engine.loadSession()).rejects.toThrow('Pi 已关闭');
  try {
    await vi.waitFor(() => expect(capabilities).toHaveBeenCalled());
    engine.shutdown();
    engine.killSync();
    expect(onExit).not.toHaveBeenCalled();
  } finally {
    done();
    await loaded;
    await tick();
  }
  expect(spawn).not.toHaveBeenCalled();
  expect(onExit).toHaveBeenCalledTimes(1);
});

it('Pi 已启动后关闭等管道，不再发布会话', async () => {
  const engine = pi();
  engine.start();
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
  engine.shutdown();
  child.emit('exit', 0);
  kill.mockClear();
  engine.killSync();
  expect(kill).not.toHaveBeenCalled();
  await tick();
  expect(onExit).not.toHaveBeenCalled();
  child.close();
  await tick();
  expect(onExit).toHaveBeenCalledOnce();
  expect(onNativeId).not.toHaveBeenCalled();
});

it.each([true, false])('Codex 无 pid=%s，请求立即失败，真实关闭后通知', async missing => {
  if (missing) child.pid = undefined;
  const proc = codex()['createProc']({});
  proc.onGone(onExit);
  const closed = vi.fn();
  void proc.whenClosed().then(closed);
  child.emit('error', Error('fake'));
  await expect(proc.ready).rejects.toThrow();
  expect(onExit).toHaveBeenCalledTimes(missing ? 1 : 0);
  expect(closed).toHaveBeenCalledTimes(missing ? 1 : 0);
  child.close();
  await proc.whenClosed();
  expect(onExit).toHaveBeenCalledOnce();
  expect(closed).toHaveBeenCalledOnce();
});

it('Codex 已 exit 的 PID 不再终止，仍等待 close', async () => {
  const proc = codex()['createProc']({});
  proc.onGone(onExit);
  child.emit('exit', 0);
  proc.shutdown(Error('stop'), { sync: true });
  expect(kill).not.toHaveBeenCalled();
  expect(onExit).not.toHaveBeenCalled();
  child.close();
  await proc.whenClosed();
  expect(onExit).toHaveBeenCalledOnce();
});

it.each(['shutdown', 'killSync'] as const)('Codex %s 即使只剩 fork 进程仍等关闭', async method => {
  const engine = codex();
  engine['forkProc'] = engine['createProc']({});
  engine[method]();
  expect(kill).toHaveBeenCalled();
  expect(onExit).not.toHaveBeenCalled();
  child.close();
  await tick();
  expect(onExit).toHaveBeenCalledOnce();
});

it.each(['agy', 'pi', 'codex'] as const)('%s 同步 spawn 失败只退出一次', async family => {
  spawn.mockImplementationOnce(() => { throw new Error('fake failure'); });
  const engine = { agy, pi, codex }[family]();
  engine.start();
  await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce());
  expect(spawn).toHaveBeenCalledOnce();
  engine.shutdown();
  await tick();
  expect(onExit).toHaveBeenCalledOnce();
});

it('Codex 初始化尚在等待工具时关停，不会在退出后建进程', async () => {
  const engine = codex();
  engine.start();
  engine.shutdown();
  expect(onExit).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce());
  expect(spawn).not.toHaveBeenCalled();
});

it('Codex 初始化失败不早退，主进程与 fork 任一未关闭都继续占用', async () => {
  const engine = codex();
  const main = child;
  engine.start();
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
  child = new Child();
  spawn.mockReturnValue(child);
  engine['forkProc'] = engine['createProc']({});
  main.emit('error', Error('fake'));
  engine.shutdown();
  main.close();
  await tick();
  expect(onExit).not.toHaveBeenCalled();
  child.close();
  await tick();
  expect(onExit).toHaveBeenCalledOnce();
});

it.each(['error', 'close'])('Codex 已连接后 %s 允许复用，最终关停等退场中的旧实例', async mode => {
  const engine = codex();
  const first = child;
  function prepare(proc: Child) {
    proc.stdin.on('data', line => {
      const msg = JSON.parse(line.toString());
      if (msg.id == null) return;
      const result = msg.method.startsWith('thread/') ? { thread: { id: 'saved' } }
        : msg.method === 'initialize' ? { userAgent: 'codex/0.162.0' } : {};
      queueMicrotask(() => proc.reply(msg.id, result));
    });
  }
  prepare(first);
  await engine.loadSession();
  if (mode === 'error') first.emit('error', Error('fake'));
  else first.close();
  await tick();
  expect(engine.alive).toBe(true);
  expect(onExit).not.toHaveBeenCalled();
  child = new Child();
  prepare(child);
  spawn.mockReturnValue(child);
  await engine.loadSession();
  expect(spawn).toHaveBeenCalledTimes(2);
  engine.shutdown();
  child.close();
  await tick();
  if (mode === 'error') {
    expect(onExit).not.toHaveBeenCalled();
    first.close();
    await tick();
  }
  expect(onExit).toHaveBeenCalledOnce();
});

it('Codex 池逻辑失效立即归还名额，延迟关闭仍按账号统计', async () => {
  const pool = new CodexPool({ maxProcsPerCwd: 1, kill });
  const old = child;
  const warm = () => pool.prewarm('fake', dir, { id: 'account', dir });
  try {
    warm();
    expect(pool.stopAccount('account')).toBe(true);
    expect(pool.stats('account').processes).toBe(1);
    expect(pool.stats('other').processes).toBe(0);
    child = new Child();
    spawn.mockReturnValue(child);
    warm();
    expect(pool.stats('account').processes).toBe(2);
    old.close();
    expect(pool.stats('account').processes).toBe(1);
    pool.dispose();
    expect(pool.stats().processes).toBe(1);
    child.close();
    expect(pool.stats().processes).toBe(0);
  } finally {
    pool.dispose();
    old.close();
    child.close();
    await tick();
  }
});
