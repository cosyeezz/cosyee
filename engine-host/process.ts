import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Readable, type Duplex } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import {
  fault, type DriverContext, type DriverProcess, type DriverSpawnOptions, type Link,
} from '../server/src/engine/contract.ts';

export function processes(link: Link) {
  const tasks = new Set<DriverProcess>();
  const children = new Map<string, DriverProcess>();
  const start: DriverContext['spawn'] = (cmd, args, o = {}) => {
    if (o.mounts?.length) throw fault('UNSUPPORTED', '额外挂载需先通过 SandboxHandle.mount 完成');
    if (o.signal?.aborted) throw fault('CANCELLED', '已取消启动');
    const child = spawn(cmd, args, { cwd: o.cwd, env: { ...process.env, ...o.env }, detached: true });
    child.stdin.on('error', () => {});
    const pid = child.pid ?? -1;
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
      child.once('close', (code, signal) => resolve({ code, signal }));
      child.once('error', () => resolve({ code: -1, signal: null }));
    });
    const kill = (sig: NodeJS.Signals) => {
      if (pid <= 1) return;
      try { process.kill(-pid, sig); } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err;
      }
    };
    let stopping: Promise<void> | undefined;
    const task: DriverProcess = {
      child, pid, exited,
      stop(o) {
        return stopping ??= (async () => {
          if (!tasks.has(task)) return;
          kill('SIGTERM');
          await Promise.race([exited, wait(o?.graceMs ?? 1500, undefined, { ref: false })]);
          if (tasks.has(task)) kill('SIGKILL');
          await exited;
        })();
      },
    };
    tasks.add(task);
    const abort = () => { void task.stop(); };
    o.signal?.addEventListener('abort', abort, { once: true });
    void exited.then(() => {
      if (process.platform !== 'win32') kill('SIGKILL');
      tasks.delete(task);
      o.signal?.removeEventListener('abort', abort);
    });
    return task;
  };

  link.handle('vm.stop', async raw => {
    const { id, graceMs } = raw as { id: string; graceMs?: number };
    await children.get(id)?.stop({ graceMs });
  });
  link.handle('vm.spawn', async (raw, { signal }) => {
    const { id, command, args, options, unset } = raw as {
      id: string; command: string; args: string[]; options?: DriverSpawnOptions; unset: string[];
    };
    const env = { ...options?.env };
    for (const key of unset) env[key] = undefined;
    if (options?.mounts?.length) throw fault('UNSUPPORTED', '额外挂载需先通过 SandboxHandle.mount 完成');
    if (signal.aborted) throw fault('CANCELLED', '已取消启动');
    const streams: Duplex[] = [];
    let task: DriverProcess | undefined;
    try {
      const [stdin, stdout, stderr] = await Promise.all(['stdin', 'stdout', 'stderr'].map(
        name => link.openStream('vm.' + id + '.' + name).then(io => { streams.push(io); return io; })));
      // Open the transport streams before starting the child. A fast process
      // closes (and discards) its stdio if nobody is consuming it yet.
      task = start(command, args, { ...options, env, signal });
      children.set(id, task);
      const child = task.child;
      stdin.end();
      stdout.resume();
      stderr.resume();
      void pipeline(stdin, child.stdin!).catch(() => {});
      const output = Promise.all([pipeline(child.stdout!, stdout), pipeline(child.stderr!, stderr)]);
      const running = task;
      void output.catch(() => running.stop());
      void running.exited.then(async result => {
        children.delete(id);
        if (!stdin.readableEnded) stdin.destroy();
        await output.catch(() => {});
        if (link.state !== 'closed') link.emit('vm.exit.' + id, result);
      });
      return { pid: running.pid };
    } catch (err) {
      if (task) {
        children.delete(id);
        await task.stop().catch(() => {});
      }
      for (const stream of streams) stream.destroy();
      throw err;
    }
  });
  link.handle('vm.fetch', async (raw, { signal }) => {
    const { id, url, init, upload } = raw as { id: string; url: string; init: RequestInit; upload: boolean };
    const body = upload ? await link.openStream('vm.' + id + '.request') : undefined;
    body?.end();
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal, body, duplex: 'half' } as RequestInit);
    } catch {
      body?.destroy();
      if (signal.aborted) throw fault('CANCELLED', '沙箱 HTTP 请求已取消');
      throw fault('EGRESS_BLOCKED', '沙箱内 HTTP 请求失败');
    }
    if (response.body) {
      const stream = await link.openStream('vm.' + id + '.response').catch(async err => {
        await response.body?.cancel().catch(() => {});
        throw err;
      });
      stream.resume();
      void pipeline(Readable.fromWeb(response.body as never), stream).catch(() => stream.destroy());
    }
    const headers = [...response.headers].filter(([key]) => key !== 'set-cookie');
    for (const value of response.headers.getSetCookie()) headers.push(['set-cookie', value]);
    return { status: response.status, statusText: response.statusText, headers, body: !!response.body,
      url: response.url, type: response.type, redirected: response.redirected };
  });
  return { start, stop: async () => { await Promise.all([...tasks].map(task => task.stop())); } };
}
