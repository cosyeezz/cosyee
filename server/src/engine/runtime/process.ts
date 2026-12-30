import { spawn } from 'node:child_process';
import { fault, type DriverContext } from '../contract.js';
import { loadWindowsNative } from './windowsNative.js';
import { createWindowsSpawn } from './windowsProcess.js';

import { stripTrialEnv } from '../../../../shared/src/hubTrialGate.js';

export function engineEnv(overrides?: NodeJS.ProcessEnv) {
  const windows = process.platform === 'win32';
  const env = { ...process.env };
  for (const [name, value] of Object.entries(overrides ?? {})) {
    if (windows) {
      const old = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase());
      if (old) delete env[old];
    }
    if (value !== undefined) env[name] = value;
    else delete env[name];
  }
  return stripTrialEnv(env);
}

let windowsSpawn: DriverContext['spawn'] | undefined;

/** 直连宿主持有整棵树，根进程先退出时也必须回收后代。 */
export const spawnHost: DriverContext['spawn'] = (command, args, o) => {
  if (o?.signal?.aborted) throw fault('CANCELLED', '启动已取消');
  if (process.platform === 'win32') {
    windowsSpawn ??= createWindowsSpawn(loadWindowsNative());
    return windowsSpawn(command, args, o);
  }
  const env = engineEnv(o?.env);
  const child = spawn(command, args, { env, cwd: o?.cwd, detached: true, stdio: 'pipe' });
  const pid = child.pid;
  if (!pid) {
    child.once('error', () => {});
    throw fault('ENGINE_UNAVAILABLE', '无法启动引擎进程');
  }
  function kill(signal: NodeJS.Signals) {
    try { process.kill(-pid!, signal); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e; }
  }
  let done = false;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('exit', (code, signal) => {
      done = true;
      o?.signal?.removeEventListener('abort', abort);
      try { kill('SIGKILL'); } catch (error) { reject(error); return; }
      resolve({ code, signal });
    });
    child.once('error', () => {});
  });
  let stopping: Promise<void> | undefined;
  async function terminate(grace: number) {
    if (!done && grace > 0) {
      kill('SIGTERM');
      let timer: NodeJS.Timeout | undefined;
      try { await Promise.race([exited, new Promise<void>(resolve => { timer = setTimeout(resolve, grace); })]); }
      finally { clearTimeout(timer); }
    }
    if (!done) kill('SIGKILL');
    await exited;
  }
  const stop = (options?: { graceMs?: number }) => stopping ??= terminate(options?.graceMs ?? 1000);
  function abort() { void stop().catch(() => {}); }
  o?.signal?.addEventListener('abort', abort, { once: true });
  return { child, pid, exited, stop };
};
