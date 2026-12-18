import { Duplex } from 'node:stream';
import { EngineFault, fault } from '../contract.ts';
import { CHUNK_BYTES, check, type Message } from './wire.ts';

const WINDOW = 64 * 1024;
type Done = (error?: Error | null) => void;

/** 窗口只约束本流。另一方向和其它流不需要等这个流的消费者。 */
export class LinkStream extends Duplex {
  private tx = 0;
  private rx = WINDOW;
  private ended = false;
  private reset = false;
  private pending?: { chunk: Buffer; offset: number; done: Done };

  constructor(
    private readonly id: number,
    private readonly send: (message: Message) => void,
    private readonly remove: () => void,
  ) {
    super({ allowHalfOpen: true, highWaterMark: WINDOW });
    // 远端可能在 openStream 的调用方装上监听器之前就已关闭。
    this.on('error', () => {});
  }

  start(): void {
    this.credit(WINDOW);
  }

  credit(bytes: number): void {
    check(this.tx + bytes <= WINDOW);
    this.tx += bytes;
    this.flush();
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: Done): void {
    this.pending = { chunk, offset: 0, done };
    this.flush();
  }

  private flush(): void {
    const p = this.pending;
    if (!p) return;
    while (this.tx && p.offset < p.chunk.length && !this.destroyed) {
      const n = Math.min(this.tx, CHUNK_BYTES, p.chunk.length - p.offset);
      this.tx -= n;
      const data = p.chunk.subarray(p.offset, p.offset + n);
      p.offset += n;
      this.send({ t: 'data', id: this.id, data });
    }
    if (!this.destroyed && p.offset === p.chunk.length) {
      this.pending = undefined;
      p.done();
    }
  }

  override _final(done: Done): void {
    this.send({ t: 'end', id: this.id });
    done(this.destroyed ? fault('TRANSPORT_LOST', '链路已关闭') : null);
  }

  receive(data: Buffer): void {
    check(!this.ended && this.rx >= data.length);
    this.rx -= data.length;
    if (this.push(data)) this.refill();
  }

  finishRead(): void {
    check(!this.ended);
    this.ended = true;
    this.push(null);
  }

  override _read(): void {
    this.refill();
  }

  private refill(): void {
    // push 返回 false 后只有下次 _read 才继续授信。最多预读一个窗口。
    if (this.rx > WINDOW / 2 || this.ended || this.destroyed) return;
    const bytes = WINDOW - this.rx;
    this.rx = WINDOW;
    this.send({ t: 'credit', id: this.id, bytes });
  }

  fail(error: EngineFault): void {
    this.reset = true;
    this.destroy(error);
  }

  override _destroy(error: Error | null, done: Done): void {
    this.remove();
    const reason = error instanceof EngineFault ? error : fault('CANCELLED', '字节流已中止');
    if (!this.reset && !(this.readableEnded && this.writableFinished)) {
      this.send({ t: 'reset', id: this.id, error: reason.error });
    }
    const p = this.pending;
    this.pending = undefined;
    p?.done(reason);
    done(error);
  }
}
