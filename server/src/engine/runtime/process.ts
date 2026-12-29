import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fault, type DriverContext } from '../contract.js';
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

/** 仅供直连位置使用。独立进程组保证 POSIX 上连同 CLI 的工具子进程一起退出。 */
export const spawnHost: DriverContext['spawn'] = (command, args, o) => {
  if (o?.signal?.aborted) throw fault('CANCELLED', '启动已取消');
  const windows = process.platform === 'win32';
  const child = spawn(command, args, { env: engineEnv(o?.env), cwd: o?.cwd, detached: !windows, windowsHide: true, stdio: 'pipe' });
  const pid = child.pid;
  if (!pid) {
    child.once('error', () => {});
    throw fault('ENGINE_UNAVAILABLE', '无法启动引擎进程');
  }
  let done = false;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => {
      done = true;
      o?.signal?.removeEventListener('abort', abort);
      resolve({ code, signal });
    });
    child.once('error', () => {});
  });
  let stopping: Promise<void> | undefined;
  async function terminate(grace: number) {
    if (done) return;
    if (windows) {
      const taskkill = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
      await new Promise<void>((resolve, reject) => {
        const killer = spawn(taskkill, ['/pid', String(pid), '/T', '/F'], { env: engineEnv(), windowsHide: true, stdio: 'ignore' });
        const fail = () => reject(fault('INTERNAL', '停止引擎进程树失败'));
        killer.once('error', fail);
        killer.once('exit', (code) => code === 0 || done ? resolve() : fail());
      });
    } else {
      const kill = (signal: NodeJS.Signals) => {
        try { process.kill(-pid!, signal); }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e; }
      };
      if (grace > 0) {
        kill('SIGTERM');
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([exited, new Promise<void>((resolve) => { timer = setTimeout(resolve, grace); })]);
        clearTimeout(timer);
      }
      kill('SIGKILL');
    }
    await exited;
  }
  const stop = (options?: { graceMs?: number }) => stopping ??= terminate(options?.graceMs ?? 1000);
  function abort() { void stop().catch(() => {}); }
  o?.signal?.addEventListener('abort', abort, { once: true });
  return { child, pid, exited, stop };
};

