import type { Duplex } from 'node:stream';
import { EngineFault, fault, type Link } from '../contract.ts';
import { Channel, type LinkOptions } from './channel.ts';
import { LinkStream } from './stream.ts';
import { check, type Message } from './wire.ts';

type Handler = Parameters<Link['handle']>[1];
type StreamHandler = Parameters<Link['onStream']>[1];
type Listener<T> = (data: T) => void;
type Completion = (error?: EngineFault, data?: unknown) => void;
const MAX_CALLS = 4096;
const MAX_STREAMS = 256;

function notify<T>(listeners: Set<Listener<T>> | undefined, value: T): void {
  if (!listeners) return;
  for (const cb of listeners) {
    try {
      const result: unknown = cb(value);
      if (result instanceof Promise) void result.catch(() => {});
    } catch { /* 一个订阅者不能中断其它订阅者或影响链路确认 */ }
  }
}

function register<T>(handlers: Map<string, T>, key: string, fn: T): () => void {
  if (handlers.has(key)) throw fault('CONFLICT', '链路处理器已注册');
  handlers.set(key, fn);
  return () => {
    if (handlers.get(key) === fn) handlers.delete(key);
  };
}

export interface AcceptingLink extends Link {
  /** 仅接收已经鉴权、属于同一对端的承载。每次重连复用同一 Link。 */
  accept(io: Duplex): void;
}

class TransportLink implements AcceptingLink {
  private readonly channel: Channel;
  private readonly states = new Set<Listener<Link['state']>>();
  private readonly events = new Map<string, Set<Listener<unknown>>>();
  private readonly handlers = new Map<string, Handler>();
  private readonly pending = new Map<number, Completion>();
  private readonly running = new Map<number, AbortController>();
  private readonly streamHandlers = new Map<string, StreamHandler>();
  private readonly streams = new Map<number, LinkStream>();
  private readonly opening = new Map<number, Completion>();
  private nextCall = 1;
  private nextStream: number;

  constructor(options: LinkOptions) {
    this.nextStream = options.connect ? 1 : 2;
    this.channel = new Channel(options, state => {
      if (state === 'closed') this.shutdown();
      notify(this.states, state);
      if (state === 'closed') this.states.clear();
    }, frame => this.receive(frame));
  }

  get id(): string { return this.channel.id; }
  get state(): Link['state'] { return this.channel.state; }

  accept(io: Duplex): void { this.channel.accept(io); }
  close(_reason?: string): void { this.channel.close(); }

  private shutdown(): void {
    const error = fault('TRANSPORT_LOST', '链路已关闭，操作结果未知');
    for (const finish of this.pending.values()) finish(error);
    for (const finish of this.opening.values()) finish(error);
    this.opening.clear();
    for (const ctrl of this.running.values()) ctrl.abort(error);
    this.running.clear();
    for (const stream of this.streams.values()) stream.fail(error);
    this.streamHandlers.clear();
    this.handlers.clear();
    this.events.clear();
  }

  private ensureLive(): void {
    if (this.state === 'closed') throw fault('TRANSPORT_LOST', '链路已关闭');
  }

  onState(cb: Listener<Link['state']>): () => void {
    this.ensureLive();
    this.states.add(cb);
    return () => this.states.delete(cb);
  }

  handle(method: string, fn: Handler): () => void {
    this.ensureLive();
    return register(this.handlers, method, fn);
  }

  async call<T = unknown>(
    method: string, params: unknown, { signal, timeoutMs }: Parameters<Link['call']>[2] = {},
  ): Promise<T> {
    this.ensureLive();
    if (signal?.aborted) throw fault('CANCELLED', '链路调用已取消');
    if (timeoutMs !== undefined) {
      if (!Number.isFinite(timeoutMs) || timeoutMs > 2_147_483_647) throw fault('INVALID_ARGUMENT', '调用超时参数无效');
      if (timeoutMs <= 0) throw fault('TIMEOUT', '链路调用已超时');
    }
    if (this.pending.size >= MAX_CALLS) throw fault('RATE_LIMITED', '链路在途调用过多', { retryable: true });
    const id = this.nextCall++;
    const seq = this.channel.send({ t: 'call', id, method, params });
    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const finish: Completion = (error, data) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(data as T);
      };
      const cancel = (error: EngineFault) => {
        if (!this.pending.has(id)) return;
        finish(error);
        try { this.channel.cancel(id, seq); } catch { this.close(); }
      };
      const abort = () => cancel(fault('CANCELLED', '链路调用已取消'));
      this.pending.set(id, finish);
      if (timeoutMs !== undefined) timer = setTimeout(() => cancel(fault('TIMEOUT', '链路调用已超时')), timeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  }

  private async invoke({ id, method, params }: Extract<Message, { t: 'call' }>): Promise<void> {
    const fn = this.handlers.get(method);
    const ctrl = new AbortController();
    try {
      if (!fn) throw fault('UNSUPPORTED', '未注册此链路方法');
      if (this.running.size >= MAX_CALLS) throw fault('RATE_LIMITED', '对端在途调用过多', { retryable: true });
      this.running.set(id, ctrl);
      const data = await fn(params, { signal: ctrl.signal });
      if (!ctrl.signal.aborted) this.channel.send({ t: 'result', id, data });
    } catch (e) {
      if (!ctrl.signal.aborted) {
        const error = e instanceof EngineFault ? e : fault('INTERNAL', '对端调用失败');
        this.reply({ t: 'result', id, error: error.error });
      }
    } finally {
      this.running.delete(id);
    }
  }

  emit(channel: string, data: unknown): void {
    this.channel.send({ t: 'event', channel, data });
  }

  on(channel: string, cb: Listener<unknown>): () => void {
    this.ensureLive();
    const set = this.events.get(channel) ?? new Set<Listener<unknown>>();
    this.events.set(channel, set);
    set.add(cb);
    return () => {
      if (set.delete(cb) && !set.size) this.events.delete(channel);
    };
  }

  onStream(name: string, cb: StreamHandler): () => void {
    this.ensureLive();
    return register(this.streamHandlers, name, cb);
  }

  async openStream(name: string, meta?: unknown): Promise<Duplex> {
    this.ensureLive();
    if (this.streams.size >= MAX_STREAMS) throw fault('RATE_LIMITED', '链路字节流过多', { retryable: true });
    const id = this.nextStream;
    this.nextStream += 2;
    this.channel.send({ t: 'open', id, name, meta });
    const stream = this.makeStream(id);
    return new Promise((resolve, reject) => {
      this.opening.set(id, error => {
        this.opening.delete(id);
        if (error) reject(error);
        else resolve(stream);
      });
    });
  }

  private makeStream(id: number): LinkStream {
    const stream = new LinkStream(id, frame => this.reply(frame), () => this.streams.delete(id));
    this.streams.set(id, stream);
    return stream;
  }

  private acceptStream({ id, name, meta }: Extract<Message, { t: 'open' }>): void {
    check(id % 2 !== this.nextStream % 2 && !this.streams.has(id));
    const handler = this.streamHandlers.get(name);
    if (!handler || this.streams.size >= MAX_STREAMS) {
      const error = handler ? fault('RATE_LIMITED', '对端字节流过多') : fault('UNSUPPORTED', '未注册此字节流');
      this.reply({ t: 'reset', id, error: error.error });
      return;
    }
    const stream = this.makeStream(id);
    this.reply({ t: 'ready', id });
    if (stream.destroyed) return;
    stream.start();
    const fail = () => { stream.destroy(fault('INTERNAL', '字节流处理失败')); };
    try {
      const result: unknown = handler(stream, meta);
      if (result instanceof Promise) void result.catch(fail);
    } catch { fail(); }
  }

  // 回包或流控消息不能静默丢弃。异步回调中没有同步调用方可接收错误，统一终止链路。
  private reply(frame: Message): void {
    try { this.channel.send(frame); } catch { this.close(); }
  }

  private receive(f: Message): void {
    switch (f.t) {
      case 'event': return notify(this.events.get(f.channel), f.data);
      case 'call':
        check(!this.running.has(f.id));
        return void this.invoke(f);
      case 'result': return this.pending.get(f.id)?.(f.error && new EngineFault(f.error), f.data);
      case 'cancel': return this.running.get(f.id)?.abort(fault('CANCELLED', '对端已取消调用'));
      case 'open': return this.acceptStream(f);
      case 'ready':
        check(this.opening.has(f.id));
        this.streams.get(f.id)!.start();
        return this.opening.get(f.id)!(undefined);
      case 'reset': {
        const error = new EngineFault(f.error);
        this.opening.get(f.id)?.(error);
        return this.streams.get(f.id)?.fail(error);
      }
      // 主动 destroy 和对端已发出的流帧可以交错，已释放的流不再处理。
      case 'data': return this.streams.get(f.id)?.receive(f.data);
      case 'credit': return this.streams.get(f.id)?.credit(f.bytes);
      case 'end': return this.streams.get(f.id)?.finishRead();
    }
  }
}

export function createLink(options: LinkOptions & { connect: NonNullable<LinkOptions['connect']> }): Link;
export function createLink(options?: LinkOptions & { connect?: undefined }): AcceptingLink;
export function createLink(options: LinkOptions = {}): Link {
  return new TransportLink(options);
}
