import { expect, it, vi } from 'vitest';
import { FakeCli } from '../acp/fake.js';
import { Rpc } from '../acp/rpc.js';
import { spawnHost } from '../../runtime/process.js';
import { createPiDriver, PiSession } from './driver.js';

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// Windows Job 覆盖主动脱离父进程的子进程；POSIX 独立子进程组语义不同。
it.runIf(process.platform === 'win32').each([
  'normal', 'error', 'timeout', 'cancel', 'hang', 'crash', 'exit', 'optional', 'optionalError', 'afterOpen',
])('探测 %s 只在正常完成时自然关闭，父子均退出', async mode => {
  const f = new FakeCli('pi');
  const ac = new AbortController();
  let parent = 0, child = 0, stops = 0;
  const code = `
    const g = require('node:child_process').spawn(process.execPath, ['-e','setTimeout(()=>{},20000)'],
      { detached:true, stdio:'ignore', windowsHide:true });
    g.unref();
    console.error('PID:' + g.pid);
    const mode = '${mode}';
    let queries = 0;
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {type, id} = JSON.parse(line);
      if (type === 'get_available_models' && mode === 'crash') process.exit(3);
      const levels = type === 'get_available_thinking_levels';
      if (['timeout','cancel'].includes(mode) || (levels && mode === 'optional')) return;
      const success = mode !== 'error' && !(levels && ++queries === 2 && mode === 'optionalError');
      const model = {id:'one', provider:'test'};
      console.log(JSON.stringify({type:'response', id, success, error:success ? undefined : 'probe', data:{model, models:[model]}}));
    });
    process.stdin.on('end', () => { if (mode !== 'hang') process.exit(mode === 'exit' ? 3 : 0); });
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
  const boot = PiSession.prototype.boot;
  vi.spyOn(PiSession.prototype, 'boot').mockImplementation(function (this: PiSession, ...params) {
    Object.assign(this, { seen: { tools: [] } });
    return boot.apply(this, params);
  });
  if (mode === 'afterOpen') {
    const open = PiSession.prototype.open;
    vi.spyOn(PiSession.prototype, 'open').mockImplementation(async function (this: PiSession, ...params) {
      await open.apply(this, params);
      throw new Error('cancel');
    });
  }
  const request = Rpc.prototype.request;
  vi.spyOn(Rpc.prototype, 'request').mockImplementation(function (this: Rpc, method, params) {
    return request.call(this, method, params, method === 'get_available_thinking_levels' ? 300 : 3500);
  });
  try {
    const models = driver.models((await f.spec()).account);
    if (['normal', 'hang', 'exit', 'optional', 'optionalError'].includes(mode)) await expect(models).resolves.toHaveLength(1);
    else await expect(models).rejects.toMatchObject({ code: mode === 'timeout' ? 'TIMEOUT' : 'ENGINE_UNAVAILABLE' });
    await driver.dispose();
    expect(child).toBeGreaterThan(0);
    expect([alive(parent), alive(child), stops]).toEqual([false, false, mode === 'normal' ? 0 : 1]);
  } finally {
    vi.restoreAllMocks();
    await driver.dispose();
    for (const pid of [child, parent]) if (pid && alive(pid)) process.kill(pid);
    f.cleanup();
  }
}, 20000);
