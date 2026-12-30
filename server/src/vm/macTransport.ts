import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { lstat } from 'node:fs/promises';
import { createConnection, type Socket } from 'node:net';
import { dirname } from 'node:path/posix';
import { PassThrough, Writable } from 'node:stream';
import { fault, type DriverProcess, type VmHost } from '../engine/contract.ts';

export interface MacTransportOptions {
  socketPath: string;
  /** vfkit 已将该 Unix socket 映射到此客体端口；不是宿主网络端口。 */
  port: number;
}
type Options = NonNullable<Parameters<VmHost['exec']>[1]>;
type Exit = Awaited<DriverProcess['exited']>;
export interface MacTransport extends Pick<VmHost, 'exec' | 'spawn' | 'drain'> {
  probe(o?: Pick<Options, 'signal' | 'timeoutMs'>): Promise<void>;
  /** 本实例曾有已提交命令未收到 X；不能凭再次探活清除此状态。 */
  readonly cleanupUncertain: boolean;
}
const uncertain = () => fault('TRANSPORT_LOST', '无法确认虚拟机命令已退出，请重建隔离环境',
  { detail: { cleanupUncertain: true } });
const lost = () => fault('TRANSPORT_LOST', '虚拟机命令通道已断开');
const chunk = 64 * 1024;

// 每条连接一个命令。类型字节 + uint32 BE 长度 + 原始字节；F 只结束 stdin。
function frame(type: string, body: Buffer = Buffer.alloc(0)) {
  const data = Buffer.allocUnsafe(5 + body.length);
  data.writeUInt8(type.charCodeAt(0));
  data.writeUInt32BE(body.length, 1);
  body.copy(data, 5);
  return data;
}

async function* frames(socket: Socket) {
  let data = Buffer.alloc(5), used = 0, type = '';
  for await (const part of socket) {
    let offset = 0;
    while (offset < part.length) {
      const n = part.copy(data, used, offset);
      used += n;
      offset += n;
      if (used !== data.length) continue;
      used = 0;
      if (!type) {
        type = String.fromCharCode(data[0]);
        const size = data.readUInt32BE(1);
        if (!size || size > chunk) throw lost();
        data = Buffer.allocUnsafe(size);
      } else {
        yield { type, data };
        type = '';
        data = Buffer.alloc(5);
      }
    }
  }
}

export function createMacTransport({ socketPath, port }: MacTransportOptions): MacTransport {
  if (typeof socketPath !== 'string' || !socketPath.startsWith('/') || socketPath.includes('\0') ||
      Buffer.byteLength(socketPath) > 103 || !Number.isInteger(port) || port < 1 || port >= 0xffffffff)
    throw fault('INVALID_ARGUMENT', '虚拟机通道配置无效');

  const active = new Set<{ stop(): void; force(): void; exited: Promise<Exit> }>();
  let draining = false, cleanupUncertain = false;
  let drained: Promise<void> | undefined;
  function drain() {
    draining = true;
    return drained ??= Promise.resolve().then(async () => {
      const tasks = [...active];
      // 包括已在等待较长 grace 的 stop；排空总预算不随并发数增加。
      const deadline = setTimeout(() => { for (const task of tasks) task.force(); }, 2000);
      try {
        for (const task of tasks) task.stop();
        await Promise.all(tasks.map(task => task.exited));
      } finally { clearTimeout(deadline); }
      if (cleanupUncertain) throw uncertain();
    });
  }

  function open(argv: readonly string[] | null) {
    if (draining) throw fault('CANCELLED', '虚拟机通道正在关闭');
    if (argv && (!argv[0] || argv.some(arg => typeof arg !== 'string' || arg.includes('\0'))))
      throw fault('INVALID_ARGUMENT', '虚拟机命令无效');
    const request = Buffer.from(JSON.stringify({ port, argv }));
    if (request.length > 1024 * 1024) throw fault('INVALID_ARGUMENT', '虚拟机命令过长');
    let socket: Socket | undefined, closed = false, stopping = false;
    let finish!: (exit: Exit) => void;
    const exited = new Promise<Exit>(resolve => { finish = resolve; });
    const stdout = new PassThrough(), stderr = new PassThrough();
    let submitted = false, confirmed = false, unconfirmed = false;
    let pending: (() => void) | undefined;
    // 一次最多一个 I 在途。W 表示客体已消费该块，T/K 不受子进程 stdin 背压阻塞。
    let credit: (() => void) | undefined;
    let unblock: (() => void) | undefined;
    const stdin = new Writable({
      write(data: Buffer, _encoding, done) {
        let offset = 0;
        const send = () => {
          if (closed || stopping || offset >= data.length) return done();
          if (!socket) { pending = send; return; }
          const part = data.subarray(offset, offset + chunk);
          offset += part.length;
          credit = send;
          socket.write(frame('I', part));
        };
        send();
      },
      final(done) {
        const end = () => { if (!closed && !stopping) socket?.write(frame('F')); done(); };
        if (socket || closed) end(); else pending = end;
      },
    });
    stdin.on('error', () => {});
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, pid: -1,
      kill: () => { stop(0); return true; },
    });
    const timer = setTimeout(() => close(), 10_000);
    let force: ReturnType<typeof setTimeout> | undefined;
    const task = { stop: () => stopping ? kill() : stop(500), force: () => close(), exited };
    active.add(task);
    let sentKill = false;
    function kill() {
      if (closed || sentKill) return;
      sentKill = true;
      clearTimeout(force);
      force = setTimeout(() => close(), 500);
      socket?.write(frame('K'));
    }
    function stop(grace: number) {
      if (closed || stopping) return;
      stopping = true;
      unblock?.();
      if (!submitted || !socket) return close();
      if (grace > 0) {
        force = setTimeout(kill, grace);
        socket.write(frame('T'));
      } else kill();
    }
    function close(code: number | null = -1, signal: NodeJS.Signals | null = null) {
      if (closed) return;
      closed = true;
      active.delete(task);
      unblock?.();
      if (submitted && !confirmed) unconfirmed = cleanupUncertain = true;
      clearTimeout(timer);
      clearTimeout(force);
      socket?.destroy();
      stdin.destroy();
      credit?.();
      credit = undefined;
      pending?.();
      pending = undefined;
      stdout.end();
      stderr.end();
      finish({ code, signal });
      child.emit('exit', code, signal);
      child.emit('close', code, signal);
    }
    async function run() {
      const uid = process.getuid?.();
      const [dir, file] = await Promise.all([lstat(dirname(socketPath)), lstat(socketPath)]);
      if (closed) return;
      if (uid === undefined || !dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077) ||
          !file.isSocket() || file.uid !== uid) throw lost();
      const io = socket = createConnection({ path: socketPath });
      io.on('error', () => close());
      io.once('close', () => close());
      submitted = argv !== null;
      io.write(frame('Q', request));
      pending?.();
      pending = undefined;
      let started = false;
      for await (const { type, data } of frames(io)) {
        if (closed) return;
        if (!started) {
          if (type !== 'A' || data.length !== 4 || data.readUInt32BE() !== port) throw lost();
          clearTimeout(timer);
          if (!argv) return close(0);
          started = true;
        } else if (type === 'W' && data.length === 1 && data[0] === 1 && credit) {
          const send = credit;
          credit = undefined;
          send();
        } else if (type === 'X' && data.length === 4) {
          const code = data.readInt32BE();
          if (code < -64 || code > 255) throw lost();
          confirmed = true;
          return code < 0 ? close(null, dataSignal(-code)) : close(code);
        } else if (type === 'O' || type === 'E') {
          if (stopping) continue;
          const target = type === 'O' ? stdout : stderr;
          if (!target.write(data) && !stopping && !closed && !target.destroyed) await new Promise<void>(resolve => {
            const resume = () => {
              unblock = undefined;
              target.off('drain', resume);
              target.off('close', resume);
              resolve();
            };
            unblock = resume;
            target.once('drain', resume);
            target.once('close', resume);
          });
        } else throw lost();
      }
      close();
    }
    void run().catch(() => close());
    // 与 sandboxSpawn 一样仅提供流和生命周期；没有可供宿主发信号的 PID。
    const proc: DriverProcess = {
      child: child as unknown as ChildProcess, pid: -1, exited,
      async stop(o) {
        stop(Math.min(30_000, Math.max(0, o?.graceMs ?? 1500)));
        await exited;
        if (unconfirmed) throw uncertain();
      },
    };
    return { proc, stdin, stdout, stderr, close, cancel: () => stop(0), isUncertain: () => unconfirmed };
  }

  async function collect(argv: readonly string[] | null, o: Options = {}) {
    const cancelled = () => fault('CANCELLED', '虚拟机操作已取消');
    if (o.signal?.aborted) throw cancelled();
    const { proc, stdin, stdout, stderr, close, cancel, isUncertain } = open(argv);
    const out: Buffer[] = [], err: Buffer[] = [];
    let bytes = 0, problem: ReturnType<typeof fault> | undefined;
    const fail = (error: ReturnType<typeof fault>) => { problem ??= error; cancel(); };
    const abort = () => fail(cancelled());
    const timer = setTimeout(() => fail(fault('TIMEOUT', '虚拟机命令超时')), o.timeoutMs ?? 30_000);
    o.signal?.addEventListener('abort', abort, { once: true });
    const append = (buffers: Buffer[]) => {
      let block: Buffer, used = chunk;
      return (data: Buffer) => {
        bytes += data.length;
        if (bytes > 8 * 1024 * 1024) return fail(fault('ENGINE_UNAVAILABLE', '虚拟机命令输出超限'));
        if (used + data.length > chunk) {
          block = Buffer.allocUnsafe(chunk);
          buffers.push(block);
          used = 0;
        }
        used += data.copy(block, used);
        buffers[buffers.length - 1] = block.subarray(0, used);
      };
    };
    try {
      stdout.on('data', append(out));
      stderr.on('data', append(err));
      if (argv) stdin.end(o.input);
      const { code, signal } = await proc.exited;
      if (isUncertain()) throw problem
        ? fault(problem.code, problem.message, { detail: { cleanupUncertain: true } }) : uncertain();
      if (problem) throw problem;
      if (draining) throw cancelled();
      if (code === -1 && !signal) throw lost();
      return { code: code ?? -1, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() };
    } finally {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', abort);
      close();
    }
  }
  return {
    drain,
    get cleanupUncertain() { return cleanupUncertain; },
    probe: async (o?: Pick<Options, 'signal' | 'timeoutMs'>) => { await collect(null, { timeoutMs: 3000, ...o }); },
    exec: (argv, o?: Options) => collect(argv, o),
    spawn: argv => open(argv).proc,
  };
}

// 客体使用 Linux 信号编号，不使用 Darwin 宿主的编号表。
function dataSignal(n: number): NodeJS.Signals | null {
  return ({ 1: 'SIGHUP', 2: 'SIGINT', 6: 'SIGABRT', 9: 'SIGKILL', 11: 'SIGSEGV',
    13: 'SIGPIPE', 15: 'SIGTERM' } as Record<number, NodeJS.Signals>)[n] ?? null;
}
