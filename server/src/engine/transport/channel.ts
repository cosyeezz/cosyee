import { randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { ENGINE_CONTRACT_VERSION } from '@cosyee/shared';
import { EngineFault, fault, type Link } from '../contract.ts';
import { check, Decoder, encode, type Frame, type Message } from './wire.ts';

export interface LinkOptions {
  /** 有 connect 的一端负责拨号；另一端每次收到新承载时调用 accept。 */
  connect?: (signal: AbortSignal) => Duplex | Promise<Duplex>;
  maxBufferedFrames?: number;
  maxBufferedBytes?: number;
  reconnectDelayMs?: number;
  handshakeTimeoutMs?: number;
  heartbeatMs?: number;
}

const lost = encode({ t: 'lost' });
const ping = encode({ t: 'ping' });

function discard(io: Duplex): void {
  io.on('error', () => {});
  io.destroy();
}

// 一条物理连接只活一代。握手通过前的新连接不能抢占正在工作的连接。
class Connection {
  readonly decoder = new Decoder();
  readonly timeout: NodeJS.Timeout;
  next = 1;
  blocked = false;
  ackDue = false;
  pingDue = false;
  quiet = 0;
  stopped = false;
  immediate?: NodeJS.Immediate;

  constructor(
    readonly io: Duplex,
    timeoutMs: number,
    readonly disconnected: () => void,
    readonly writable: () => void,
    readonly data: (chunk: Buffer) => void,
  ) {
    this.timeout = setTimeout(disconnected, timeoutMs).unref();
    io.on('error', disconnected).once('close', disconnected).once('end', disconnected)
      .on('drain', writable).on('data', data);
  }

  write(buf: Buffer): void {
    try {
      this.blocked = !this.io.write(buf);
    } catch {
      this.disconnected();
    }
  }

  stop(notify = false): void {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.timeout);
    clearImmediate(this.immediate);
    const { io, disconnected } = this;
    io.off('error', disconnected).off('close', disconnected).off('end', disconnected)
      .off('drain', this.writable).off('data', this.data);
    if (notify && io.writable) {
      // 尽力通知另一端永久关闭。坏掉的承载不能阻塞资源释放。
      const timer = setTimeout(() => io.destroy(), 1000).unref();
      io.once('close', () => clearTimeout(timer)).on('error', () => {});
      try {
        io.end(lost, () => io.destroy());
        return;
      } catch { /* 承载已断开 */ }
    }
    discard(io);
  }
}

export class Channel {
  readonly id = randomUUID();
  state: Link['state'] = 'reconnecting';
  private readonly options: Required<Omit<LinkOptions, 'connect'>>;
  private readonly connect?: LinkOptions['connect'];
  private active?: Connection;
  private readonly candidates = new Set<Connection>();
  private peer?: string;
  private generation = 0;
  private dial?: AbortController;
  private retry?: NodeJS.Timeout;
  private heartbeat?: NodeJS.Timeout;
  private attempts = 0;

  // 每方向独立的累计确认。已写入承载和对端已交付必须分开计数。
  private received = 0;
  private assigned = 0;
  private written = 0;
  private confirmed = 0;
  private readonly outbox = new Map<number, Buffer>();
  private bytes = 0;
  private scheduled = false;

  constructor(
    options: LinkOptions,
    private readonly changed: (state: Link['state']) => void,
    private readonly deliver: (message: Message) => void,
  ) {
    this.connect = options.connect;
    this.options = {
      maxBufferedFrames: options.maxBufferedFrames ?? 32_768,
      maxBufferedBytes: options.maxBufferedBytes ?? 32 * 1024 * 1024,
      reconnectDelayMs: options.reconnectDelayMs ?? 100,
      handshakeTimeoutMs: options.handshakeTimeoutMs ?? 10_000,
      heartbeatMs: options.heartbeatMs ?? 15_000,
    };
    for (const n of Object.values(this.options)) {
      if (!Number.isSafeInteger(n) || n <= 0) throw fault('INVALID_ARGUMENT', '链路上限和超时须为正整数');
    }
    if (this.connect) queueMicrotask(() => void this.dialOnce());
  }

  private setState(state: Link['state']): void {
    if (this.state === state) return;
    this.state = state;
    this.changed(state);
  }

  close(notify = true): void {
    if (this.state === 'closed') return;
    this.dial?.abort();
    clearTimeout(this.retry);
    clearInterval(this.heartbeat);
    this.active?.stop(notify);
    this.active = undefined;
    for (const c of this.candidates) c.stop(notify);
    this.candidates.clear();
    this.outbox.clear();
    this.bytes = 0;
    this.setState('closed');
  }

  private ensureLive(): void {
    if (this.state === 'closed') throw fault('TRANSPORT_LOST', '链路已关闭');
  }

  send(message: Message): number {
    this.ensureLive();
    const seq = this.assigned + 1;
    let buf: Buffer;
    try {
      buf = encode({ ...message, seq });
    } catch (e) {
      if (!(e instanceof EngineFault)) throw fault('INVALID_ARGUMENT', '链路消息无法序列化');
      this.close();
      throw e;
    }
    // JSON.stringify 可能执行调用方的 getter 或 toJSON，期间链路可以被关闭或另发一帧。
    this.ensureLive();
    if (seq !== this.assigned + 1) throw fault('INVALID_ARGUMENT', '链路消息序列化期间发生嵌套发送');
    if (this.outbox.size >= this.options.maxBufferedFrames || this.bytes + buf.length > this.options.maxBufferedBytes) {
      this.close();
      throw fault('TRANSPORT_LOST', '链路未确认消息超过缓冲上限');
    }
    this.assigned = seq;
    this.outbox.set(seq, buf);
    this.bytes += buf.length;
    this.schedule();
    return seq;
  }

  cancel(id: number, seq: number): void {
    // 断线期间已取消的调用不应在恢复后才开始执行。保留序号，避免在接收端留下缺口。
    const queued = this.outbox.get(seq);
    if (queued) {
      const replacement = encode({ t: 'cancel', id, seq });
      this.bytes += replacement.length - queued.length;
      this.outbox.set(seq, replacement);
      if (seq > this.written) return;
    }
    // 原请求可能已经到达，只是 ACK 尚在路上。
    this.send({ t: 'cancel', id });
  }

  private schedule(): void {
    if (!this.active || this.scheduled || this.active.blocked || this.active.immediate) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      if (this.active) this.flush(this.active);
    });
  }

  private flush(c: Connection): void {
    if (c.stopped || c.blocked) return;
    if (c.pingDue) {
      c.pingDue = false;
      c.write(ping);
    }
    if (c.ackDue && !c.blocked && !c.stopped) {
      c.ackDue = false;
      c.write(encode({ t: 'ack', ack: this.received }));
    }
    for (let count = 0; !c.blocked && !c.stopped && c.next <= this.assigned; count++) {
      if (count === 256) {
        c.immediate = setImmediate(() => {
          c.immediate = undefined;
          this.flush(c);
        });
        return;
      }
      const seq = c.next++;
      this.written = Math.max(this.written, seq);
      c.write(this.outbox.get(seq)!);
    }
  }

  private confirm(ack: number): void {
    check(ack >= this.confirmed && ack <= this.written);
    while (this.confirmed < ack) {
      const seq = ++this.confirmed;
      this.bytes -= this.outbox.get(seq)!.length;
      this.outbox.delete(seq);
    }
  }

  private reconnect(): void {
    if (!this.connect || this.retry || this.state === 'closed') return;
    const delay = Math.min(5000, this.options.reconnectDelayMs * 2 ** Math.min(this.attempts++, 8));
    this.retry = setTimeout(() => {
      this.retry = undefined;
      void this.dialOnce();
    }, delay).unref();
  }

  private async dialOnce(): Promise<void> {
    if (!this.connect || this.state === 'closed') return;
    const dial = this.dial = new AbortController();
    const timer = setTimeout(() => dial.abort(), this.options.handshakeTimeoutMs).unref();
    dial.signal.addEventListener('abort', () => {
      clearTimeout(timer);
      this.reconnect();
    }, { once: true });
    try {
      const io = await this.connect(dial.signal);
      if (dial.signal.aborted) return discard(io);
      if (io.destroyed || !io.readable || !io.writable) {
        discard(io);
        return this.reconnect();
      }
      const c = this.attach(io);
      this.generation++;
      c.write(this.hello());
    } catch (e) {
      if (dial.signal.aborted) return;
      if (e instanceof EngineFault && e.code === 'AUTH_REQUIRED') this.close();
      else this.reconnect();
    } finally {
      clearTimeout(timer);
      if (this.dial === dial) this.dial = undefined;
    }
  }

  accept(io: Duplex): void {
    if (this.connect || this.state === 'closed') {
      discard(io);
      throw fault(this.connect ? 'CONFLICT' : 'TRANSPORT_LOST', '此链路无法接收新承载');
    }
    if (io.destroyed || !io.readable || !io.writable || this.candidates.size >= 8) return discard(io);
    this.attach(io);
  }

  private attach(io: Duplex): Connection {
    const c = new Connection(io, this.options.handshakeTimeoutMs, () => {
      this.candidates.delete(c);
      c.stop();
      if (this.active === c) {
        this.active = undefined;
        clearInterval(this.heartbeat);
        this.setState('reconnecting');
      }
      this.reconnect();
    }, () => {
      c.blocked = false;
      if (this.active === c) this.schedule();
    }, chunk => {
      if (c.stopped) return;
      try {
        c.decoder.read(chunk, frame => {
          c.quiet = 0;
          this.receive(c, frame);
          return !c.stopped;
        });
      } catch {
        if (this.active === c || this.connect) this.close();
        else {
          this.candidates.delete(c);
          c.stop(true);
        }
      }
    });
    this.candidates.add(c);
    return c;
  }

  private hello(): Buffer {
    return encode({
      t: 'hello', id: this.id, peer: this.peer, generation: this.generation,
      ack: this.received, contract: ENGINE_CONTRACT_VERSION,
    });
  }

  private receive(c: Connection, frame: Frame): void {
    if (frame.t === 'lost') {
      if (this.active === c || this.connect) this.close(false);
      else c.disconnected();
      return;
    }
    if (this.active !== c) {
      check(frame.t === 'hello' && frame.contract === ENGINE_CONTRACT_VERSION);
      if (!this.connect && frame.id === this.peer && frame.generation <= this.generation) {
        // 较早拨出的连接晚到，丢弃它；不能影响当前连接或用旧 ACK 回滚游标。
        c.disconnected();
        return;
      }
      if ((this.peer && this.peer !== frame.id) || (frame.peer !== undefined && frame.peer !== this.id)) {
        this.close();
        return;
      }
      if (this.connect) check(frame.generation === this.generation && frame.peer === this.id);
      this.confirm(frame.ack);
      this.peer = frame.id;
      this.generation = frame.generation;
      this.active?.stop();
      this.candidates.delete(c);
      clearTimeout(c.timeout);
      this.active = c;
      c.next = this.confirmed + 1;
      if (!this.connect) c.write(this.hello());
      if (c.stopped) return;
      this.attempts = 0;
      clearInterval(this.heartbeat);
      this.heartbeat = setInterval(() => {
        if (++c.quiet >= 3) return c.disconnected();
        c.pingDue = true;
        this.schedule();
      }, this.options.heartbeatMs).unref();
      this.setState('open');
      this.schedule();
      return;
    }

    switch (frame.t) {
      case 'hello': return check(false);
      case 'ping':
        c.ackDue = true;
        break;
      case 'ack': return this.confirm(frame.ack);
      default:
        check(frame.seq <= this.received + 1);
        if (frame.seq === this.received + 1) {
          this.received++;
          this.deliver(frame);
        }
        c.ackDue = true;
    }
    this.schedule();
  }
}
