import type { EngineError } from '@cosyee/shared';
import { fault } from '../contract.ts';

export const LINK_VERSION = 1;
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;
export const CHUNK_BYTES = 24 * 1024;

export type Control =
  | { t: 'hello'; id: string; peer?: string; generation: number; ack: number; contract: number }
  | { t: 'ack'; ack: number }
  | { t: 'ping' }
  | { t: 'lost' };

export type Message =
  | { t: 'call'; id: number; method: string; params: unknown }
  | { t: 'result'; id: number; data?: unknown; error?: EngineError }
  | { t: 'cancel'; id: number }
  | { t: 'event'; channel: string; data: unknown }
  | { t: 'open'; id: number; name: string; meta?: unknown }
  | { t: 'ready' | 'end'; id: number }
  | { t: 'credit'; id: number; bytes: number }
  | { t: 'reset'; id: number; error: EngineError }
  | { t: 'data'; id: number; data: Buffer };

export type Frame = Control | (Message & { seq: number });

export function check(ok: unknown): asserts ok {
  if (!ok) throw fault('TRANSPORT_LOST', '链路帧格式或顺序错误');
}

function counter(n: number): boolean {
  return Number.isSafeInteger(n) && n >= 0;
}

function validError(e: EngineError): boolean {
  return !!e && typeof e.code === 'string' && typeof e.message === 'string' && typeof e.retryable === 'boolean';
}

function validate(f: Frame): void {
  check(f && typeof f === 'object');
  switch (f.t) {
    case 'hello':
      check(typeof f.id === 'string' && f.id.length > 0 && f.id.length <= 64 &&
        (f.peer === undefined || typeof f.peer === 'string') && counter(f.generation) && f.generation > 0 &&
        counter(f.ack) && counter(f.contract));
      return;
    case 'ack': return check(counter(f.ack));
    case 'ping':
    case 'lost': return;
  }
  check(counter(f.seq) && f.seq > 0);
  if (f.t === 'event') return check(typeof f.channel === 'string');
  check(counter(f.id) && f.id > 0);
  switch (f.t) {
    case 'call': return check(typeof f.method === 'string');
    case 'result': return check(f.error === undefined || validError(f.error));
    case 'cancel':
    case 'ready':
    case 'end': return;
    case 'open': return check(typeof f.name === 'string');
    case 'credit': return check(counter(f.bytes) && f.bytes > 0);
    case 'reset': return check(validError(f.error));
    case 'data': return check(Buffer.isBuffer(f.data) && f.data.length > 0 && f.data.length <= CHUNK_BYTES);
    default: check(false);
  }
}

// 大端长度（不含自身）、版本、编码。字节流直接跟序号、流号和原始数据，避免 JSON 展开二进制。
export function encode(frame: Frame): Buffer {
  const binary = frame.t === 'data';
  const json = binary ? '' : JSON.stringify(frame);
  const size = binary ? 16 + frame.data.length : Buffer.byteLength(json);
  if (size + 2 > MAX_FRAME_BYTES) throw fault('TRANSPORT_LOST', '链路帧超过大小上限');
  const buf = Buffer.allocUnsafe(6 + size);
  buf.writeUInt32BE(size + 2);
  buf[4] = LINK_VERSION;
  buf[5] = binary ? 1 : 0;
  if (binary) {
    buf.writeDoubleBE(frame.seq, 6);
    buf.writeDoubleBE(frame.id, 14);
    frame.data.copy(buf, 22);
  } else {
    buf.write(json, 6);
  }
  return buf;
}

function decode(buf: Buffer): Frame {
  check(buf[0] === LINK_VERSION);
  let f: Frame;
  if (buf[1] === 1) {
    check(buf.length > 18 && buf.length <= 18 + CHUNK_BYTES);
    f = { t: 'data', seq: buf.readDoubleBE(2), id: buf.readDoubleBE(10), data: buf.subarray(18) };
  } else {
    check(buf[1] === 0);
    f = JSON.parse(buf.toString('utf8', 2));
  }
  validate(f);
  return f;
}

// 分片只拷贝一次；每条新承载重新解码，从不把旧连接的半帧带进下一次握手。
export class Decoder {
  private header = Buffer.allocUnsafe(4);
  private body?: Buffer;
  private offset = 0;
  private first = true;

  read(chunk: Buffer, receive: (frame: Frame) => boolean): void {
    check(Buffer.isBuffer(chunk));
    for (let i = 0; i < chunk.length;) {
      const target = this.body ?? this.header;
      const n = Math.min(chunk.length - i, target.length - this.offset);
      chunk.copy(target, this.offset, i, i + n);
      this.offset += n;
      i += n;
      if (this.offset !== target.length) continue;
      this.offset = 0;
      if (!this.body) {
        const size = target.readUInt32BE();
        check(size > 2 && size <= (this.first ? 1024 : MAX_FRAME_BYTES));
        this.body = Buffer.allocUnsafe(size);
      } else {
        this.first = false;
        this.body = undefined;
        if (!receive(decode(target))) return;
      }
    }
  }
}
