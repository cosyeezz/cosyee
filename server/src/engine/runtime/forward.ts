import type { AccountRef } from '@cosyee/shared';
import { fault, type AccountGate, type DriverProcess } from '../contract.js';
import { asFault } from './common.js';

type ForwardGate = Pick<AccountGate, 'enter'>;

// 登录命令和 HTTP 请求在拿到进程句柄或响应头时仍然占用账号。
async function reserve(gate: ForwardGate, ref: AccountRef, label: string, input?: AbortSignal | null) {
  const controller = new AbortController();
  const signal = input ? AbortSignal.any([input, controller.signal]) : controller.signal;
  let resolve!: (stop?: () => Promise<void>) => void;
  const ready = new Promise<(() => Promise<void>) | undefined>((done) => { resolve = done; });
  const leave = await gate.enter(ref, { label, async stop() {
    controller.abort();
    await (await ready)?.();
  } }, signal);
  let released = false;
  const done = () => {
    if (released) return;
    released = true;
    resolve();
    leave();
  };
  if (signal.aborted) {
    done();
    throw fault('CANCELLED', '账号操作已取消');
  }
  return { signal, done, onStop: resolve };
}

export async function forwardSpawn(gate: ForwardGate, ref: AccountRef, input: AbortSignal | undefined,
    start: (signal: AbortSignal) => Promise<DriverProcess>) {
  const lease = await reserve(gate, ref, '账号命令', input);
  try {
    const child = await start(lease.signal);
    lease.onStop(async () => {
      await child.stop();
      await child.exited;
    });
    void child.exited.then(lease.done, lease.done);
    return child;
  } catch (e) {
    lease.done();
    throw asFault(e);
  }
}

export async function forwardFetch(gate: ForwardGate, ref: AccountRef, input: AbortSignal | null | undefined,
    start: (signal: AbortSignal) => Promise<Response>) {
  const lease = await reserve(gate, ref, '账号请求', input);
  const { signal } = lease;
  try {
    const response = await start(signal);
    if (!response.body) {
      lease.done();
      return response;
    }
    const reader = response.body.getReader();
    const done = () => {
      signal.removeEventListener('abort', abort);
      lease.done();
    };
    let cancelling: Promise<void> | undefined;
    const cancel = (reason?: unknown) => cancelling ??= reader.cancel(reason).finally(done);
    let sink: ReadableStreamDefaultController<Uint8Array>;
    function abort() {
      sink.error(fault('CANCELLED', '账号请求已取消'));
      void cancel().catch(() => {});
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { sink = controller; },
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (cancelling) return;
          if (chunk.done) { controller.close(); done(); }
          else controller.enqueue(chunk.value);
        } catch (e) { controller.error(e); done(); }
      },
      cancel,
    });
    lease.onStop(cancel);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    const result = new Response(stream, response);
    for (const key of ['url', 'redirected', 'type'] as const) {
      Object.defineProperty(result, key, { value: response[key] });
    }
    return result;
  } catch (e) {
    lease.done();
    throw signal.aborted ? fault('CANCELLED', '账号请求已取消') : asFault(e);
  }
}
