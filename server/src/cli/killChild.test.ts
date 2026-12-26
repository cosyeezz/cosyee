// 取消查询时，包装脚本（.cmd / sh）和它拉起的实际进程都要退出，查询在退出之后才返回。
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { stubFixtureHome } from '../../test-setup/fixture-home.js';
import { fetchCliModels } from '../cliModels.js';
import { fetchUsage } from '../usage.js';
import { killChild } from './process.js';

let tmp: string;
let pidFile: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-kill-child-'));
  stubFixtureHome(tmp);
  // 查询以主目录为 cwd，目录须存在
  for (const name of ['HOME', 'USERPROFILE']) fs.mkdirSync(path.join(tmp, name));
  pidFile = path.join(tmp, 'pid');
  // 不理会 stdin 关闭；30 秒后自行退出，测试失败也不留进程
  const js = path.join(tmp, 'fake.cjs');
  fs.writeFileSync(js, `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);`);
  const win = process.platform === 'win32';
  const bin = path.join(tmp, win ? 'fake.cmd' : 'fake.sh');
  fs.writeFileSync(bin, win ? `@"${process.execPath}" "${js}"\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${js}"\n`, { mode: 0o755 });
  vi.stubEnv('COSYEE_CLAUDE', bin);
});

afterEach(() => {
  vi.unstubAllEnvs();
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch { /* Windows 句柄释放稍慢 */ }
});

it('子进程已退出时不再按编号终止，免得误杀重用该编号的进程', async () => {
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });
  const closed = once(other, 'exit');
  try {
    for (const state of [{ exitCode: 0, signalCode: null }, { exitCode: null, signalCode: 'SIGKILL' }]) {
      killChild({ pid: other.pid, ...state } as ChildProcess);
    }
    await new Promise(r => setTimeout(r, 1500));
    expect(alive(other.pid!)).toBe(true);
  } finally {
    killChild(other);
    await closed;
  }
});

it.each([['模型表', (s: AbortSignal) => fetchCliModels(null, undefined, s)], ['额度', (s: AbortSignal) => fetchUsage(null, s)]] as const)(
  '包装进程已退出、后代还占着管道时，取消%s查询仍会返回', async (_name, run) => {
    fs.writeFileSync(path.join(tmp, 'fake.cjs'), `
const child = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'],
  { stdio: ['ignore', 'inherit', 'ignore'], detached: true, windowsHide: true });
require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
child.unref();`);
    const stop = new AbortController();
    const query = run(stop.signal);
    const pid = await vi.waitFor(() => {
      const value = Number(fs.readFileSync(pidFile, 'utf8'));
      expect(value).toBeGreaterThan(0);
      return value;
    }, { timeout: 10_000 });
    try {
      // 等包装进程退出
      await new Promise(r => setTimeout(r, 1500));
      stop.abort();
      const late = new Promise(r => setTimeout(r, 5000, '没有返回'));
      expect(await Promise.race([query, late])).toBeNull();
      // 后代还在，说明走的是已退出分支
      expect(alive(pid)).toBe(true);
    } finally {
      if (alive(pid)) process.kill(pid);
    }
  });

it('终止后包装进程退出而后代还占着管道时，关闭本端管道', () => {
  const pipe = new PassThrough();
  const proc = Object.assign(new EventEmitter(), {
    exitCode: null, signalCode: null, stdio: [null, pipe, null], kill: vi.fn(() => true),
  });
  killChild(proc as unknown as ChildProcess);
  expect(proc.kill).toHaveBeenCalledOnce();
  expect(pipe.destroyed).toBe(false);
  proc.emit('exit', null, 'SIGKILL');
  expect(pipe.destroyed).toBe(true);
});

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

it.each([['模型表', (s: AbortSignal) => fetchCliModels(null, undefined, s)], ['额度', (s: AbortSignal) => fetchUsage(null, s)]] as const)(
  '取消%s查询会终止整棵进程树，退出后才返回', async (_name, run) => {
    const stop = new AbortController();
    const query = run(stop.signal);
    const pid = await vi.waitFor(() => {
      const value = Number(fs.readFileSync(pidFile, 'utf8'));
      expect(value).toBeGreaterThan(0);
      return value;
    }, { timeout: 10_000 });
    expect(alive(pid)).toBe(true);
    stop.abort();
    await expect(query).resolves.toBeNull();
    expect(alive(pid)).toBe(false);
  });
