import type { Duplex } from 'node:stream';
import { EngineFault, fault } from '../../engine/contract.js';

export interface ReadExactOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * 从暂停态的流里精确读出 size 字节，不吞掉后续数据。
 * 读取期间的取消、超时、对端 reset 都会以 EngineFault 结束。
 */
export function readExact(stream: Duplex, size: number, options: ReadExactOptions = {}): Promise<Buffer> {
  if (size === 0) return Promise.resolve(Buffer.alloc(0));
  if (options.signal?.aborted) return Promise.reject(fault('CANCELLED', '操作已取消'));
  if (stream.errored) {
    const err = stream.errored;
    return Promise.reject(err instanceof EngineFault ? err : fault('TRANSPORT_LOST', '字节流已断开', { cause: err, retryable: true }));
  }
  if (stream.destroyed) return Promise.reject(fault('TRANSPORT_LOST', '字节流已断开', { retryable: true }));

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let got = 0;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      stream.off('readable', onReadable);
      stream.off('end', onClosed);
      stream.off('close', onClosed);
      stream.off('error', onError);
      options.signal?.removeEventListener('abort', onAbort);
      if (timer) clearTimeout(timer);
    };
    const finish = (error?: EngineFault, value?: Buffer) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value!);
    };
    const drain = () => {
      while (got < size) {
        const chunk = stream.read(size - got) as Buffer | string | null;
        if (chunk === null) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (buf.length === 0) continue;
        chunks.push(buf);
        got += buf.length;
      }
      finish(undefined, Buffer.concat(chunks, got));
    };
    const onReadable = () => drain();
    const onClosed = () => {
      drain();
      if (!settled) finish(fault('TRANSPORT_LOST', '字节流意外结束', { retryable: true }));
    };
    const onError = (err: Error) => {
      finish(err instanceof EngineFault ? err : fault('TRANSPORT_LOST', '字节流已断开', { cause: err, retryable: true }));
    };
    const onAbort = () => finish(fault('CANCELLED', '操作已取消'));

    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => finish(fault('TIMEOUT', '读取字节流超时', { retryable: true })), options.timeoutMs);
      timer.unref();
    }
    options.signal?.addEventListener('abort', onAbort, { once: true });
    stream.on('readable', onReadable);
    stream.on('end', onClosed);
    stream.on('close', onClosed);
    stream.on('error', onError);
    drain();
  });
}
