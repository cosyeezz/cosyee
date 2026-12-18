import { spawn } from 'node:child_process';
import { connect as tcp } from 'node:net';
import { Duplex } from 'node:stream';
import { EngineFault, fault, type Link } from '../server/src/engine/contract.ts';
import {
  parseTunnelTarget, parseUpstream, TUNNEL_ACK, TUNNEL_MAX_STREAMS, TUNNEL_STREAM,
  type MihomoUpstream, type NamespaceTunnelOptions,
} from '../server/src/egress/entry/protocol.ts';

export type NamespaceDial = (upstream: MihomoUpstream, signal: AbortSignal) => Promise<Duplex>;

function unavailable(cause?: unknown): EngineFault {
  return fault('EGRESS_BLOCKED', '无法连接 Namespace 网关', { cause, retryable: true });
}

/** 已在该 Namespace netns 内时直接连 mihomo 回环入站。 */
async function dialDirect(upstream: MihomoUpstream, signal: AbortSignal): Promise<Duplex> {
  if (signal.aborted) throw fault('CANCELLED', '连接 Namespace 网关已取消');
  return new Promise<Duplex>((resolve, reject) => {
    const socket = tcp({ host: upstream.host, port: upstream.port, allowHalfOpen: true });
    // 调用方随后会挂自己的 error 监听；这里先吞掉建立前的未处理错误。
    socket.on('error', () => {});
    let settled = false;
    const cleanup = () => {
      socket.off('connect', onConnect);
      socket.off('error', onError);
      signal.removeEventListener('abort', onAbort);
    };
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(unavailable(err));
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(fault('CANCELLED', '连接 Namespace 网关已取消'));
    };
    socket.once('connect', onConnect);
    socket.once('error', onError);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

// node -e 默认按 CommonJS 执行；在目标 netns 里连接回环 mihomo，并把 stdin/stdout 当作原始字节流。
const BRIDGE_SCRIPT = `
const net = require('node:net');
const host = process.argv[process.argv.length - 2];
const port = Number(process.argv[process.argv.length - 1]);
const socket = net.connect({ host, port, allowHalfOpen: true });
socket.once('connect', () => process.stderr.write('OK\\n'));
socket.once('error', () => process.exit(1));
process.stdin.on('error', () => {});
process.stdout.on('error', () => {});
process.stdin.pipe(socket);
socket.pipe(process.stdout);
socket.once('close', () => process.exit(0));
`.trim();

export function nsenterArgs(upstream: MihomoUpstream, execPath = process.execPath): string[] {
  if (!upstream.netns) throw fault('INVALID_ARGUMENT', '缺少 Namespace netns');
  return ['--net=' + upstream.netns, '--', execPath, '-e', BRIDGE_SCRIPT, upstream.host, String(upstream.port)];
}

class ChildBridge extends Duplex {
  private killed = false;
  constructor(private readonly child: ReturnType<typeof spawn>) {
    super({ allowHalfOpen: true, highWaterMark: 64 * 1024 });
    const stdout = child.stdout!;
    const stdin = child.stdin!;
    stdin.on('error', () => {});
    stdout.on('error', err => this.destroy(unavailable(err)));
    stdout.on('data', chunk => {
      if (!this.push(chunk)) stdout.pause();
    });
    stdout.on('end', () => {
      if (!this.readableEnded) this.push(null);
    });
    child.once('close', (code, signal) => {
      if (this.destroyed) return;
      if (code === 0 || signal === 'SIGTERM') {
        if (!this.readableEnded) this.push(null);
        if (!this.writableEnded) this.end();
      } else {
        this.destroy(unavailable(new Error(`nsenter 桥接退出 (${code ?? signal})`)));
      }
    });
  }

  override _read(): void {
    this.child.stdout!.resume();
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void): void {
    if (this.killed) { done(fault('TRANSPORT_LOST', 'Namespace 网关连接已关闭')); return; }
    const stdin = this.child.stdin!;
    if (stdin.write(chunk)) done();
    else stdin.once('drain', () => done());
  }

  override _final(done: (error?: Error | null) => void): void {
    if (this.killed) { done(); return; }
    this.child.stdin!.end(() => done());
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void): void {
    this.killed = true;
    if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill();
    done(error);
  }
}

/** VM 根 netns 中无法直接连接目标 netns 的回环，用 nsenter 进入后桥接。 */
async function dialThroughNetns(upstream: MihomoUpstream, signal: AbortSignal): Promise<Duplex> {
  if (signal.aborted) throw fault('CANCELLED', '进入 Namespace 网络已取消');
  const child = spawn('nsenter', nsenterArgs(upstream), {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  let ready = false;
  let stderr = '';
  let settled = false;
  const kills = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  };
  try {
    await new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        child.stderr!.off('data', onData);
        child.off('error', onError);
        child.off('exit', onExit);
      };
      const finish = (err?: EngineFault) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve();
      };
      const onData = (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
        if (stderr.length > 4096) stderr = stderr.slice(-4096);
        if (stderr.includes('OK\n')) { ready = true; finish(); }
      };
      const onError = (err: Error) => finish(unavailable(err));
      const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
        finish(unavailable(new Error(`nsenter 退出 (${code ?? sig})`)));
      };
      const onAbort = () => finish(fault('CANCELLED', '进入 Namespace 网络已取消'));
      timer = setTimeout(() => finish(fault('TIMEOUT', '连接 Namespace 网关超时', { retryable: true })), 10_000);
      timer.unref();
      signal.addEventListener('abort', onAbort, { once: true });
      child.stderr!.on('data', onData);
      child.once('error', onError);
      child.once('exit', onExit);
      if (signal.aborted) onAbort();
      // 等待期间的错误流不能再触发未处理错误。
      child.stdout!.on('error', () => {});
    });
  } catch (err) {
    if (!ready) kills();
    throw err;
  }
  const bridge = new ChildBridge(child);
  bridge.on('error', () => {});
  // nsenter 的 stdin/stdout 从这里开始承载数据。
  child.stderr!.resume();
  return bridge;
}

async function defaultDial(upstream: MihomoUpstream, signal: AbortSignal): Promise<Duplex> {
  return upstream.netns ? dialThroughNetns(upstream, signal) : dialDirect(upstream, signal);
}

/**
 * guest 侧流隧道：只接受白名单里的 namespaceId，转接到该 Namespace 的 mihomo 入站。
 * 目标只能由白名单表给出，绝不从 open 流的 meta 读取 host:port。
 */
export function serveNamespaceTunnel(link: Link, options: NamespaceTunnelOptions): () => void {
  const allow = new Map<string, MihomoUpstream>();
  const rows = options.namespaces instanceof Map ? [...options.namespaces.entries()] : Object.entries(options.namespaces);
  for (const [id, raw] of rows) {
    const upstream = parseUpstream(raw);
    if (!parseTunnelTarget({ namespaceId: id }) || !upstream) {
      throw fault('INVALID_ARGUMENT', '隧道白名单配置无效');
    }
    allow.set(id, upstream);
  }
  const maxStreams = options.maxStreams ?? TUNNEL_MAX_STREAMS;
  if (!Number.isInteger(maxStreams) || maxStreams < 1 || maxStreams > TUNNEL_MAX_STREAMS) {
    throw fault('INVALID_ARGUMENT', '隧道并发流上限无效');
  }
  const dial: NamespaceDial = options.dial ?? defaultDial;
  const active = new Set<() => void>();

  const off = link.onStream(TUNNEL_STREAM, (stream, meta) => {
    const target = parseTunnelTarget(meta);
    const upstream = target ? allow.get(target.namespaceId) : undefined;
    if (!target || !upstream) {
      stream.on('error', () => {});
      stream.destroy(fault('EGRESS_BLOCKED', '目标不在允许列表'));
      return;
    }
    if (active.size >= maxStreams) {
      stream.on('error', () => {});
      stream.destroy(fault('RATE_LIMITED', '隧道并发流已达上限', { retryable: true }));
      return;
    }
    const abort = new AbortController();
    let socket: Duplex | undefined;
    let closed = false;
    const detach = () => {
      if (closed) return;
      closed = true;
      active.delete(close);
    };
    const close = () => {
      if (closed) return;
      closed = true;
      abort.abort();
      active.delete(close);
      if (socket && !socket.destroyed) socket.destroy();
      if (!stream.destroyed) stream.destroy();
    };
    active.add(close);
    const onStreamError = (err: Error) => {
      abort.abort();
      if (socket && !socket.destroyed) {
        socket.destroy(err instanceof EngineFault ? err : fault('CANCELLED', '字节流已中止'));
      }
      close();
    };
    stream.on('error', onStreamError);
    stream.once('close', () => {
      abort.abort();
      if (socket && !socket.destroyed) socket.destroy();
      detach();
    });
    // 保留占位以便清理；上面 active 存的是 close 函数。

    void (async () => {
      try {
        const dialed = await dial(upstream, abort.signal);
        if (closed || stream.destroyed) { dialed.destroy(); return; }
        socket = dialed;
        socket.on('error', () => {
          if (!stream.destroyed) stream.destroy(fault('EGRESS_BLOCKED', 'Namespace 网关连接失败', { retryable: true }));
        });
        // mihomo 连上后才发确认；宿主读到确认才把流交给代理入口。
        stream.write(Buffer.from([TUNNEL_ACK]));
        stream.pipe(socket);
        socket.pipe(stream);
        // socket 正常关闭时 pipe 已把 end 传给流；保留流直到它自己关闭，
        // 以免在宿主还没读完尾部数据时提前 reset。
        socket.once('close', () => { if (!closed) socket = undefined; });
      } catch (err) {
        if (!stream.destroyed) {
          stream.on('error', () => {});
          stream.destroy(err instanceof EngineFault ? err : unavailable(err));
        }
        detach();
      }
    })();
  });

  return () => {
    off();
    for (const close of [...active]) close();
  };
}
