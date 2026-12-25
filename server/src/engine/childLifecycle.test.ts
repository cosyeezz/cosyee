import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CodexPool } from '../delegate/codexAppServer.js';
import { AcpPool } from '../delegate/acp.js';

const { spawn, kill } = vi.hoisted(() => ({
  spawn: vi.fn(), kill: vi.fn(),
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
