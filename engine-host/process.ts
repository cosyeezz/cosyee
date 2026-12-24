import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { Readable, type Duplex } from 'node:stream';
import {
  fault, type DriverContext, type DriverProcess, type DriverSpawnOptions, type Link,
} from '../server/src/engine/contract.ts';

type Exit = Awaited<DriverProcess['exited']>;
interface Channels { id: string; stdin: Duplex; stdout: Duplex; stderr: Duplex }
interface Runtime {
  spawn(command: string, args: readonly string[], options: SpawnOptionsWithoutStdio): ChildProcessWithoutNullStreams;
  kill?: (group: number, signal: NodeJS.Signals) => void;
}

const guest: Runtime = { spawn, kill: process.platform === 'win32' ? undefined : process.kill };
const DEFAULT_GRACE_MS = 1500;
const MAX_GRACE_MS = 10_000;
const KILL_MS = 1500;
const DRAIN_MS = 1500;

function cleanup(action: () => void) {
  try { action(); } catch { console.warn('进程托管清理失败'); }
}

// Both milestones only resolve. Cancel the losing timer even on a fast exit.
function within(done: Promise<unknown>, ms: number) {
  return new Promise<boolean>(resolve => {
    const timer = setTimeout(() => resolve(false), ms);
    timer.unref();
    void done.then(() => { clearTimeout(timer); resolve(true); });
  });
}

// 客体基础环境由客体侧决定；宿主进程里其余变量（代理、令牌、COSYEE_* 等）一律不带入子进程。
const BASE_ENV = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TERM', 'TZ', 'PWD', 'TMPDIR',
  'USE_BUILTIN_RIPGREP', 'NO_COLOR', 'FORCE_COLOR',
]);
export type ChildBase = { env?: Record<string, string>; unset?: string[] };

function noPath(key: string, what: string): never {
  throw fault('INVALID_ARGUMENT', `${what}不能包含 ${key}：客体 PATH 由 guard.py 统一生成，账号环境不得覆盖或删除它`);
}
function assertNoPath(env: Record<string, unknown> | undefined, unset: readonly string[] = [], what = '账号 site.env') {
  for (const key of Object.keys(env ?? {})) if (key.toUpperCase() === 'PATH') noPath(key, what);
  for (const key of unset) if (key.toUpperCase() === 'PATH') noPath(key, what);
}

function baseEnv(source: NodeJS.ProcessEnv, baseStart?: ChildBase): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(source)) {
    if (BASE_ENV.has(key) || key.startsWith('LC_') || key.startsWith('XDG_')) env[key] = source[key];
  }
  assertNoPath(baseStart?.env, baseStart?.unset);
  if (baseStart?.env) for (const [key, value] of Object.entries(baseStart.env)) env[key] = value;
  for (const key of baseStart?.unset ?? []) delete env[key];
  return env;
}

/** VM 分支唯一的子进程环境构造函数：客体基础变量 + 子进程 overlay（overlay 里 undefined 表示删除）。
 * 只有账号 site.env/unset 在 baseEnv 里禁止 PATH；用户 stdio MCP 配置等子进程自身的 overlay 允许带 PATH。 */
export function childEnvironment(base: NodeJS.ProcessEnv, overlay?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const [key, value] of Object.entries(overlay ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

export function processes(link: Link, runtime: Runtime = guest, baseStart?: ChildBase) {
  const base = baseEnv(process.env, baseStart);
  const tasks = new Set<DriverProcess>();
  const children = new Map<string, Pick<DriverProcess, 'stop'>>();
  let closing: Promise<void> | undefined;
  function checkStart(o: DriverSpawnOptions) {
    if (o.mounts?.length) throw fault('UNSUPPORTED', '额外挂载需先通过 SandboxHandle.mount 完成');
    if (closing || link.state === 'closed' || o.signal?.aborted) throw fault('CANCELLED', '已取消启动');
  }

  function launch(cmd: string, args: readonly string[], o: DriverSpawnOptions, io?: Channels): DriverProcess {
    checkStart(o);
    const child = runtime.spawn(cmd, args, {
      cwd: o.cwd, env: childEnvironment(base, o.env), detached: !!runtime.kill, windowsHide: true,
    });
    const pid = child.pid ?? -1;
    let signalable = Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff;
    let failure: Error | undefined;
    let result: Exit | undefined;
    let drained = false;
    let finished = false;
    let stopping: Promise<void> | undefined;
    let reap!: () => void;
    let finish!: (value: Exit) => void;
    const reaped = new Promise<void>(resolve => { reap = resolve; });
    const exited = new Promise<Exit>(resolve => { finish = resolve; });

    function kill(sig: NodeJS.Signals) {
      if (!signalable) return;
      if (sig === 'SIGKILL') signalable = false;
      try {
        if (runtime.kill) runtime.kill(-pid, sig);
        else if (!result) child.kill(sig);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ESRCH') { signalable = false; return; }
        const reason = code && /^E[A-Z]{1,24}$/.test(code) ? code : 'UNKNOWN';
        failure = fault('INTERNAL', `进程组 ${sig} 失败 (${reason})`, { cause: err });
        console.warn(failure.message);
      }
    }
    function complete() {
      if (finished || !result || !drained) return;
      finished = true;
      child.off('exit', onExit).off('close', onClose).off('error', onError);
      child.stdin?.off('error', ignoreInputError);
      o.signal?.removeEventListener('abort', abort);
      finish(result);
      if (!io) { tasks.delete(task); return; }
      try {
        if (link.state !== 'closed') link.emit('vm.exit.' + io.id, result);
      } catch {
        failure = fault('TRANSPORT_LOST', '进程退出通知发送失败');
        console.warn(failure.message);
        // The caller waits for this event even after vm.stop returns.
        cleanup(() => link.close());
      } finally { children.delete(io.id); }
    }
    function onExit(code: number | null, signal: NodeJS.Signals | null) {
      if (result) return;
      result = { code, signal };
      // Inherited pipes delay close. Release the group here, never from a
      // later timer, stream callback or close event using a historical PID.
      kill('SIGKILL');
      reap();
      if (io) cleanup(() => io.stdin.destroy());
      complete();
    }
    function onClose(code: number | null, signal: NodeJS.Signals | null) {
      signalable = false;
      if (!io) drained = true;
      if (!result) onExit(code, signal);
      else complete();
    }
    function discard() {
      for (const stream of [child.stdin, child.stdout, child.stderr, io?.stdin, io?.stdout, io?.stderr]) {
        if (stream && !stream.destroyed) cleanup(() => stream.destroy());
      }
      drained = true;
      complete();
    }
    function onError() {
      if (result) return;
      if (child.pid === undefined) {
        onExit(-1, null);
        discard();
      } else {
        // A running child can also emit error (e.g. a failed signal).
        kill('SIGKILL');
        abort();
      }
    }
    async function stop(requested = DEFAULT_GRACE_MS) {
      if (!result) {
        kill('SIGTERM');
        const grace = Number.isFinite(requested) ? Math.min(requested, MAX_GRACE_MS) : DEFAULT_GRACE_MS;
        if (signalable && grace > 0 && !result) await within(reaped, grace);
        if (!result) kill('SIGKILL');
        if (!result && !await within(reaped, KILL_MS)) {
          discard();
          // Keep the ID and exit observer until a real exit, but don't hold
          // shutdown open with a process we could not reap.
          o.signal?.removeEventListener('abort', abort);
          child.unref();
          console.warn('强制停止后未确认进程退出');
          throw failure ?? fault('TIMEOUT', '强制停止后未确认进程退出');
        }
      }
      if (!finished && !await within(exited, DRAIN_MS)) discard();
      if (failure) throw failure;
    }
    const task: DriverProcess = {
      child, pid, exited,
      stop: options => stopping ??= Promise.resolve().then(() => stop(options?.graceMs)),
    };
    const abort = () => { void task.stop().catch(() => {}); };
    const ignoreInputError = () => {};
    child.stdin?.on('error', ignoreInputError);
    child.on('error', onError).once('exit', onExit).once('close', onClose);
    o.signal?.addEventListener('abort', abort, { once: true });
    if (io) {
      children.set(io.id, task);
      // Failed spawn may have neither a PID nor stdio. Its error settles it.
      if (child.pid !== undefined) {
        void pipeline(io.stdin, child.stdin).catch(ignoreInputError);
        void Promise.all([
          pipeline(child.stdout, io.stdout).catch(abort),
          pipeline(child.stderr, io.stderr).catch(abort),
        ]).then(() => { drained = true; complete(); });
      }
    } else tasks.add(task);
    if (closing || o.signal?.aborted) abort();
    return task;
  }
  const start: DriverContext['spawn'] = (cmd, args, o = {}) => launch(cmd, args, o);

  const offStop = link.handle('vm.stop', async raw => {
    const { id, graceMs } = raw as { id: string; graceMs?: number };
    await children.get(id)?.stop({ graceMs });
  });
  const offSpawn = link.handle('vm.spawn', async (raw, { signal }) => {
    const { id, command, args, options, unset } = raw as {
      id: string; command: string; args: string[]; options?: DriverSpawnOptions; unset: string[];
    };
    const env = { ...options?.env };
    for (const key of unset) env[key] = undefined;
    const opts = { ...options, env, signal };
    checkStart(opts);
    if (typeof id !== 'string' || !id) throw fault('INVALID_ARGUMENT', '进程 id 无效');
    if (children.has(id)) throw fault('CONFLICT', '重复的进程 id');
    const streams: Duplex[] = [];
    let cancelled = false;
    let reject!: (err: Error) => void;
    const cancellation = new Promise<never>((_, fail) => { reject = fail; });
    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      reject(fault('CANCELLED', '已取消启动'));
    };
    const pending = { async stop() { cancel(); } };
    children.set(id, pending);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      // openStream has no cancellation API. A late stream still belongs to
      // this attempt, even if a later attempt has already reused the ID.
      const opening = Promise.all(['stdin', 'stdout', 'stderr'].map(async (name, index) => {
        const stream = await link.openStream('vm.' + id + '.' + name);
        if (cancelled) stream.destroy();
        else {
          streams[index] = stream;
          stream.once('error', cancel).once('close', cancel);
          if (stream.destroyed) cancel();
        }
      }));
      await Promise.race([opening, cancellation]);
      const [stdin, stdout, stderr] = streams;
      stdin.end();
      stdout.resume();
      stderr.resume();
      if (cancelled || streams.some(stream => stream.destroyed)) throw fault('CANCELLED', '已取消启动');
      const task = launch(command, args, opts, { id, stdin, stdout, stderr });
      return { pid: task.pid };
    } catch (err) {
      cancelled = true;
      if (children.get(id) === pending) children.delete(id);
      streams.forEach(stream => cleanup(() => stream.destroy()));
      throw err;
    } finally {
      signal.removeEventListener('abort', cancel);
      streams.forEach(stream => stream.off('error', cancel).off('close', cancel));
      streams.length = 0;
    }
  });
  const offFetch = link.handle('vm.fetch', async (raw, { signal }) => {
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
  const stop = () => closing ??= Promise.resolve().then(async () => {
    for (const off of [offState, offSpawn, offFetch]) cleanup(off);
    await Promise.allSettled([...tasks, ...children.values()].map(task => task.stop()));
    cleanup(offStop);
  });
  const offState = link.onState(state => { if (state === 'closed') void stop(); });
  return { start, stop };
}
