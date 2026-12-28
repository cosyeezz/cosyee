import { expect, it, vi } from 'vitest';
import { FakeCli } from '../acp/fake.js';
import { Rpc } from '../acp/rpc.js';
import { spawnHost } from '../../runtime/process.js';
import { createPiDriver } from './driver.js';

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// Windows 的 taskkill /T 依赖仍然存在的父进程；POSIX 的独立进程组语义不同。
it.runIf(process.platform === 'win32').each(['error', 'timeout', 'cancel', 'hang'])('探测异常 %s 在 EOF 前停止整棵树', async mode => {
  const f = new FakeCli('pi');
  const ac = new AbortController();
  let parent = 0, child = 0, stops = 0;
  const code = `
    const g = require('node:child_process').spawn(process.execPath, ['-e','setTimeout(()=>{},20000)'],
      { detached:true, stdio:'ignore', windowsHide:true });
    g.unref();
    console.error('PID:' + g.pid);
    process.stdin.on('data', d => {
      if (['error','hang'].includes('${mode}')) console.log(JSON.stringify({type:'response', id:JSON.parse(d).id, success:false, error:'probe'}));
    });
    process.stdin.on('end', () => { if ('${mode}' !== 'hang') process.exit(0); });
    setTimeout(()=>process.exit(1),20000);
  `;
  const driver = createPiDriver({ ...f.ctx, spawn() {
    const proc = spawnHost(process.execPath, ['-e', code], { cwd: f.root, signal: ac.signal });
    parent = proc.pid!;
    proc.child.stderr!.on('data', data => {
      const pid = String(data).match(/PID:(\d+)/);
      if (!pid) return;
      child = Number(pid[1]);
      if (mode === 'cancel') ac.abort();
    });
    return { ...proc, stop() { stops++; return proc.stop(); } };
  } }, { command: process.execPath });
  const request = Rpc.prototype.request;
  vi.spyOn(Rpc.prototype, 'request').mockImplementation(function (this: Rpc, method, params) {
    return request.call(this, method, params, 3500);
  });
  try {
    await expect(driver.models((await f.spec()).account)).rejects.toMatchObject({ code: mode === 'timeout' ? 'TIMEOUT' : 'ENGINE_UNAVAILABLE' });
    await driver.dispose();
    expect(child).toBeGreaterThan(0);
    expect([alive(parent), alive(child), stops]).toEqual([false, false, 1]);
  } finally {
    vi.restoreAllMocks();
    await driver.dispose();
    for (const pid of [child, parent]) if (pid && alive(pid)) process.kill(pid);
    f.cleanup();
  }
}, 20000);
