import type { McpServerSpec } from '@cosyee/shared';
import type { DriverContext, DriverProcess } from '../engine/contract.js';
import type { McpConnection } from './mcpConnection.js';

type Frame = Record<string, unknown>;
const limit = 8 * 1024 * 1024;
const failure = () => new Error('MCP stdio transport failed');
const object = (v: unknown): v is Frame => !!v && typeof v === 'object' && !Array.isArray(v);

export async function connectProcess(
  spec: Extract<McpServerSpec, { transport: 'stdio' }>, ctx: Pick<DriverContext, 'spawn'>,
  cwd: string, unset: readonly string[], signal: AbortSignal,
): Promise<McpConnection> {
  if (signal.aborted) throw failure();
  let proc: DriverProcess;
  try {
    const env = Object.fromEntries(unset.map(key => [key, undefined]));
    proc = ctx.spawn(spec.command, spec.args ?? [], { cwd, env: { ...env, ...spec.env } });
  } catch { throw failure(); }

  const { child } = proc;
  const { stdin, stdout, stderr } = child;
  const pending = new Map<number, (result?: Frame) => void>();
  let sequence = 0, changed: (() => void) | undefined, stopping: Promise<void> | undefined;
  function close() {
    if (!stopping) {
      stopping = Promise.resolve().then(() => proc.stop()).catch(() => { throw failure(); });
      void stopping.catch(() => {});
      stdout?.off('data', receive);
      for (const finish of pending.values()) finish();
    }
    return stopping;
  }
  function disconnect() {
    if (stopping) return;
    void close();
    changed?.();
  }
  child.on('error', disconnect);
  stdin?.on('error', disconnect).once('close', disconnect);
  stdout?.on('error', disconnect).once('end', disconnect).once('close', disconnect);
  stderr?.on('error', disconnect).resume();
  void proc.exited.then(disconnect, disconnect);
  if (!stdin || !stdout || signal.aborted) { await close(); throw failure(); }

  function dispatch(line: string) {
    if (!line.trim()) return;
    const frame: unknown = JSON.parse(line);
    if (!object(frame) || frame.jsonrpc !== '2.0') throw failure();
    if ('method' in frame) {
      if (typeof frame.method !== 'string' || 'id' in frame) throw failure();
      if (frame.method === 'notifications/tools/list_changed') changed?.();
      return;
    }
    if (typeof frame.id !== 'number' || !Number.isSafeInteger(frame.id) || frame.id < 1 || frame.id > sequence) throw failure();
    // IDs are never reused. Late replies to cancelled requests cannot settle a later call.
    pending.get(frame.id)?.(!('error' in frame) && object(frame.result) ? frame.result : undefined);
  }

  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = Buffer.allocUnsafe(4096), used = 0;
  function receive(chunk: Buffer) {
    try {
      for (let start = 0; start < chunk.length && !stopping;) {
        const newline = chunk.indexOf(10, start);
        const end = newline < 0 ? chunk.length : newline;
        const size = used + end - start;
        if (size > limit) throw failure();
        if (size > buffer.length) {
          const next = Buffer.allocUnsafe(Math.min(limit, Math.max(size, buffer.length * 2)));
          buffer.copy(next, 0, 0, used);
          buffer = next;
        }
        chunk.copy(buffer, used, start, end);
        used = size;
        if (newline < 0) break;
        dispatch(decoder.decode(buffer.subarray(0, used)));
        used = 0;
        if (buffer.length > 256 * 1024) buffer = Buffer.allocUnsafe(4096);
        start = end + 1;
      }
    } catch { disconnect(); }
  }
  stdout.on('data', receive);

  function send(frame: Frame, written?: (ok: boolean) => void) {
    try {
      const line = JSON.stringify({ jsonrpc: '2.0', ...frame });
      if (stopping || !stdin?.writable || stdin.writableLength + Buffer.byteLength(line) > limit) throw failure();
      stdin.write(line + '\n', err => {
        if (err) disconnect();
        written?.(!err && !stopping);
      });
    } catch { throw failure(); }
  }

  return {
    request(method, params, caller) {
      return new Promise((resolve, reject) => {
        if (stopping || caller.aborted || pending.size >= 256) return reject(failure());
        const id = ++sequence;
        function finish(result?: Frame) {
          pending.delete(id);
          caller.removeEventListener('abort', cancel);
          if (result) resolve(result);
          else reject(failure());
        }
        function cancel() {
          finish();
          if (method === 'initialize') return disconnect();
          try { send({ method: 'notifications/cancelled', params: { requestId: id } }); }
          catch { disconnect(); }
        }
        pending.set(id, finish);
        caller.addEventListener('abort', cancel, { once: true });
        try { send({ id, method, params }); } catch { finish(); }
      });
    },
    async notify(method, params, caller) {
      if (caller.aborted) throw failure();
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(failure());
        send({ method, params }, ok => {
          caller.removeEventListener('abort', abort);
          if (ok) resolve();
          else reject(failure());
        });
        caller.addEventListener('abort', abort, { once: true });
      });
    },
    close,
    onToolsChanged(invalidate) {
      changed = invalidate;
      if (stopping) invalidate();
    },
  };
}
