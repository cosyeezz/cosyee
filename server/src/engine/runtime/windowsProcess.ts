import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { EngineFault, fault, type DriverContext, type DriverProcess } from '../contract.js';
import { windowsCommand } from './windowsCommand.js';
import { createJob, windowsApi, type WindowsJob } from './windowsJob.js';

// 正常由流的 EOF 唤醒。孙进程继承管道时可能没有 EOF，共享低频检查避免长期占用 libuv worker。
const idle = new Set<() => void>();
let tick: NodeJS.Timeout | undefined;
function watch(poll: () => void) {
  idle.add(poll);
  tick ??= setInterval(() => { for (const check of idle) check(); }, 500);
}
function unwatch(poll: () => void) {
  if (idle.delete(poll) && !idle.size) {
    clearInterval(tick);
    tick = undefined;
  }
}

function supervise(owner: WindowsJob, argv: string[], signal?: AbortSignal): DriverProcess {
  const { pid, streams: [stdin, stdout, stderr] } = owner;
  const outputs = [stdout, stderr];
  // 生命周期统一交给 DriverProcess.stop，不让调用方绕过 Job 或单独脱离宿主。
  const unsupported = (): never => { throw fault('UNSUPPORTED', 'Windows 托管进程仅支持标准流和 DriverProcess.stop'); };
  const stdio: ChildProcess['stdio'] = [stdin, stdout, stderr, undefined, undefined];
  const child = Object.assign(new EventEmitter(), {
    pid, stdin, stdout, stderr, stdio, spawnfile: argv[0], spawnargs: argv,
    connected: false, exitCode: null as number | null, signalCode: null, killed: false,
    [Symbol.dispose]: () => force(),
    kill: unsupported, send: unsupported, disconnect: unsupported, ref: unsupported, unref: unsupported,
  }) satisfies ChildProcess;
  child.on('error', () => {});
  let resolve!: (result: Awaited<DriverProcess['exited']>) => void;
  let reject!: (error: EngineFault) => void;
  const exited: DriverProcess['exited'] = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  void exited.catch(() => {});
  let released = false;
  let finished = false;
  let stopping: Promise<void> | undefined;
  let grace: NodeJS.Timeout | undefined;
  let timer: NodeJS.Timeout | undefined;
  let retries = 0;
  let deadline = 0;

  function release() {
    released = true;
    clearTimeout(timer);
    clearTimeout(grace);
    unwatch(poll);
    stdout.off('end', wake);
    stderr.off('end', wake);
    owner.close();
    stdin.destroy();
  }

  function cleanup() {
    finished = true;
    signal?.removeEventListener('abort', abort);
    for (const stream of outputs) {
      stream.off('end', drained);
      stream.off('close', drained);
    }
  }

  function deliver() {
    if (finished) return;
    cleanup();
    resolve({ code: child.exitCode, signal: null });
    child.emit('exit', child.exitCode, null);
  }

  function drained() {
    // 让本轮 end 的其余监听器（包括 readline 的末行处理）先执行完。
    if (outputs.every(stream => stream.readableEnded || stream.destroyed)) queueMicrotask(deliver);
  }

  function interrupt() {
    for (const stream of outputs) stream.destroy();
    deliver();
  }

  function failed(cause: unknown) {
    const error = fault('INTERNAL', 'Windows 引擎进程托管失败', { cause });
    release();
    cleanup();
    stdout.destroy();
    stderr.destroy();
    reject(error);
    child.emit('error', error);
  }

  function poll() {
    let code: number | undefined;
    try {
      code = owner.poll();
      if (code === undefined) {
        if (owner.terminating) {
          deadline ||= performance.now() + 3000;
          if (performance.now() >= deadline) throw new Error('等待 Windows 进程树退出超时');
        } else if (!retries) {
          // 无人读取的大输出可在进程退出前写满管道。只排空从未被接管且已满的流。
          for (const stream of outputs) {
            if (stream.readableFlowing === null && stream.readableLength >= stream.readableHighWaterMark) stream.resume();
          }
          watch(poll);
          return;
        } else {
          if (retries === 3) owner.notifyExit(notified);
          retries--;
        }
        unwatch(poll);
        timer = setTimeout(poll, 5);
        return;
      }
    } catch (cause) { failed(cause); return; }
    child.exitCode = code;
    release();
    if (stopping || child.killed) return interrupt();
    // 先归还 Job 和 stdin。自然退出时保留消费端的背压，等两路末尾均已交付。
    for (const stream of outputs) {
      if (stream.readableEnded || stream.destroyed) continue;
      stream.once('end', drained);
      stream.once('close', drained);
      if (stream.readableFlowing === null) stream.resume();
    }
    drained();
  }

  function notified() {
    if (released) return;
    clearTimeout(timer);
    unwatch(poll);
    poll();
  }

  function wake() {
    if (owner.terminating) return;
    retries = 3;
    notified();
  }

  function force() {
    if (finished) return;
    if (released) return interrupt();
    if (owner.terminating) return;
    clearTimeout(grace);
    clearTimeout(timer);
    unwatch(poll);
    try { owner.terminate(); child.killed = true; }
    catch (cause) { failed(cause); return; }
    deadline = performance.now() + 3000;
    timer = setTimeout(poll, 1);
  }

  const stop: DriverProcess['stop'] = (options) => {
    if (stopping) return stopping;
    stopping = exited.then(() => {});
    if (!finished && released) interrupt();
    else if (!finished && !owner.terminating) {
      const ms = options?.graceMs ?? 0;
      if (Number.isFinite(ms) && ms > 0) {
        grace = setTimeout(force, Math.min(ms, 0x7fffffff));
        stdin.end();
      } else force();
    }
    return stopping;
  };
  function abort() {
    force();
    void stop().catch(() => {});
  }
  stdout.once('end', wake);
  stderr.once('end', wake);
  signal?.addEventListener('abort', abort, { once: true });
  watch(poll);
  if (signal?.aborted) abort();
  return { child, pid, exited, stop };
}

export function createWindowsSpawn(native: unknown): DriverContext['spawn'] {
  let api: ReturnType<typeof windowsApi>;
  try { api = windowsApi(native); }
  catch (cause) { throw fault('ENGINE_UNAVAILABLE', '无法加载 Windows 进程托管支持', { cause }); }
  return (command, args, options = {}) => {
    if (options.signal?.aborted) throw fault('CANCELLED', '启动已取消');
    let owner: WindowsJob | undefined;
    try {
      const spec = windowsCommand(command, args, options, api.systemDir);
      owner = createJob(api, spec);
      return supervise(owner, spec.argv, options.signal);
    } catch (cause) {
      owner?.close();
      if (owner) for (const stream of owner.streams) stream.destroy();
      if (cause instanceof EngineFault) throw cause;
      throw fault('ENGINE_UNAVAILABLE', '无法启动 Windows 引擎进程', { cause });
    }
  };
}
