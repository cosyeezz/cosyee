import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PiRpcProcess } from '../delegate/piRpc.js';
import { CodexPool } from '../delegate/codexAppServer.js';
import { AcpPool } from '../delegate/acp.js';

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
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
beforeEach(() => {
  vi.clearAllMocks();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'child-lifetime-'));
  vi.stubEnv('COSYEE_HOME', dir);
  fs.writeFileSync(path.join(dir, 'fake.mjs'), '');
  child = new Child();
  spawn.mockReset().mockReturnValue(child);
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
