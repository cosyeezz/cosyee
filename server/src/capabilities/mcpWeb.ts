import type { McpServerSpec } from '@cosyee/shared';
import type { McpConnection } from './mcpConnection.js';

type Frame = Record<string, unknown>;
const limit = 8 * 1024 * 1024;
const failure = () => new Error('MCP web transport failed');
const object = (value: unknown): value is Frame => !!value && typeof value === 'object' && !Array.isArray(value);
const media = (response: Response) => response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();

// Bound bytes before decoding, even for an unterminated line. CRLF can straddle chunks.
async function* frames(response: Response, sse: boolean) {
  if (!response.body) throw failure();
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = Buffer.allocUnsafe(4096), used = 0, lineStart = true, cr = false;
  function append(bytes: Uint8Array) {
    const end = used + bytes.length;
    if (end > limit) throw failure();
    if (end > buffer.length) {
      const next = Buffer.allocUnsafe(Math.min(limit, Math.max(end, buffer.length * 2)));
      buffer.copy(next, 0, 0, used);
      buffer = next;
    }
    buffer.set(bytes, used);
    used = end;
  }
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      let start = 0;
      if (sse) for (let i = 0; i < value.length; i++) {
        const byte = value[i], paired = cr && byte === 10;
        cr = byte === 13;
        if (paired) {
          if (!used && start === i) start++;
          continue;
        }
        const newline = cr || byte === 10;
        if (newline && lineStart) {
          append(value.subarray(start, i));
          if (used) yield decoder.decode(buffer.subarray(0, used));
          start = i + 1;
          used = 0;
        }
        lineStart = newline;
      }
      append(value.subarray(start));
    }
    if (!sse) yield decoder.decode(buffer.subarray(0, used));
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function* events(response: Response) {
  if (media(response) !== 'text/event-stream') throw failure();
  for await (const frame of frames(response, true)) {
    let event = 'message';
    const data: string[] = [];
    for (const line of frame.split(/\r\n|\r|\n/)) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (data.length) yield { event, data: data.join('\n') };
  }
}

export async function connectWeb(
  spec: Extract<McpServerSpec, {transport:'http'|'sse'}>, fetcher: typeof globalThis.fetch, signal: AbortSignal,
  onAuthRequired?: () => void,
): Promise<McpConnection> {
  signal.throwIfAborted();
  const lifetime = new AbortController();
  const legacy = spec.transport === 'sse';
  const pending = new Map<number, (frame: Frame) => void>();
  let endpoint: URL, headers: Headers;
  let session: string | null = null, version: string | undefined, sequence = 0;
  let changed: (() => void) | undefined;
  let initializing = false;
  try {
    endpoint = new URL(spec.url);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw failure();
    headers = new Headers(spec.headers);
    for (const name of ['host', 'content-length', 'transfer-encoding', 'mcp-session-id', 'mcp-protocol-version']) headers.delete(name);
  } catch { throw failure(); }

  async function send(url: URL, abort: AbortSignal, body?: string, method = body ? 'POST' : 'GET') {
    abort.throwIfAborted();
    const h = new Headers(headers);
    h.set('accept', body ? 'application/json, text/event-stream' : 'text/event-stream');
    if (body) h.set('content-type', 'application/json');
    if (session) h.set('mcp-session-id', session);
    if (version) h.set('mcp-protocol-version', version);
    const response = await fetcher(url.href, {
      method, headers: h, body, signal: abort, redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
    });
    if (!response.ok || response.redirected) {
      void response.body?.cancel().catch(() => {});
      if (method !== 'DELETE') {
        if (response.status === 401 || response.status === 403) onAuthRequired?.();
        if (response.status === 404 && h.has('mcp-session-id')) {
          session = null; // The server no longer owns this session; skip DELETE on close.
          disconnect();
        }
      }
      throw failure();
    }
    return response;
  }

  // Cleanup must outlive the aborted request, but never retry or block shutdown indefinitely.
  const cancellations = new Set<Promise<void>>();
  let closing: Promise<void> | undefined;
  async function cleanup(method: 'POST' | 'DELETE', body?: string) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(); }, 350);
    });
    // An injected fetcher may ignore abort. Dispose even a late response.
    const request = send(endpoint, controller.signal, body, method).then(response => {
      void response.body?.cancel().catch(() => {});
    }).catch(() => {});
    await Promise.race([request, deadline]);
    clearTimeout(timer);
  }
  function cancelRequest(requestId: number) {
    const task = cleanup('POST', JSON.stringify({jsonrpc:'2.0', method:'notifications/cancelled', params:{requestId}}));
    cancellations.add(task);
    void task.then(() => cancellations.delete(task));
  }
  function close() {
    if (!closing) {
      stop();
      closing = Promise.all(cancellations).then(async () => {
        if (!legacy && session) await cleanup('DELETE');
      });
    }
    return closing;
  }

  function parse(data: string): Frame | undefined {
    const frame: unknown = JSON.parse(data);
    if (!object(frame) || frame.jsonrpc !== '2.0') throw failure();
    if ('method' in frame) {
      if ('id' in frame || typeof frame.method !== 'string') throw failure();
      if (frame.method === 'notifications/tools/list_changed') changed?.();
      return;
    }
    if (typeof frame.id !== 'number') throw failure();
    return frame;
  }

  // The handshake signal is not the lifetime of the shared legacy GET.
  async function openLegacy() {
    const response = await send(endpoint, lifetime.signal);
    const stream = events(response);
    const first = await stream.next();
    if (first.done || first.value.event !== 'endpoint') throw failure();
    const target = new URL(first.value.data, endpoint);
    if (target.origin !== endpoint.origin || target.username || target.password) throw failure();
    endpoint = target;
    void (async () => {
      for await (const { event, data } of stream) {
        if (event !== 'message') throw failure();
        const frame = parse(data);
        if (!frame) continue;
        const resolve = pending.get(frame.id as number);
        if (!resolve) {
          // A cancelled request may still deliver a late reply on the shared GET.
          if (Number.isSafeInteger(frame.id) && Number(frame.id) > 0 && Number(frame.id) <= sequence) continue;
          throw failure();
        }
        pending.delete(frame.id as number);
        resolve(frame);
      }
    })().then(disconnect, disconnect);
  }
  function disconnect() {
    if (lifetime.signal.aborted) return;
    stop();
    changed?.();
  }
  function stop() { lifetime.abort(failure()); }
  if (legacy) {
    signal.addEventListener('abort', stop, { once: true });
    try { await openLegacy(); signal.throwIfAborted(); }
    catch { stop(); signal.throwIfAborted(); throw failure(); }
    finally { signal.removeEventListener('abort', stop); }
  }

  async function exchange(method: string, params: Frame, caller: AbortSignal, id?: number): Promise<Frame> {
    const operation = new AbortController();
    const abort = AbortSignal.any([caller, lifetime.signal, operation.signal]);
    let cancel: (() => void) | undefined;
    let notifyCancel: (() => void) | undefined;
    let streaming = false;
    const initialize = method === 'initialize';
    if (initialize && (initializing || version || id === undefined)) throw failure();
    if (initialize) initializing = true;
    try {
      abort.throwIfAborted();
      const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      if (Buffer.byteLength(body) > limit) throw failure();
      let reply: Promise<Frame> | undefined;
      if (legacy && id !== undefined) {
        // Register before POST: the GET may deliver the result before the HTTP ack.
        reply = new Promise((resolve, reject) => {
          pending.set(id, resolve);
          cancel = () => reject(failure());
          abort.addEventListener('abort', cancel, { once: true });
        });
      }
      if (id !== undefined && method !== 'initialize' && (legacy || version)) {
        notifyCancel = () => {
          if (!lifetime.signal.aborted) cancelRequest(id);
        };
        caller.addEventListener('abort', notifyCancel, { once: true });
      }
      const [response, received] = await Promise.all([send(endpoint, abort, body), reply]);
      abort.throwIfAborted();
      if (id === undefined) return {};
      let frame = received;
      if (!legacy) {
        if (media(response) === 'application/json') {
          for await (const data of frames(response, false)) frame = parse(data);
        } else {
          streaming = media(response) === 'text/event-stream';
          for await (const { event, data } of events(response)) {
            if (event !== 'message') throw failure();
            if (!data) continue;
            frame = parse(data);
            if (frame) { streaming = false; break; }
          }
        }
      }
      abort.throwIfAborted();
      if (!frame || frame.id !== id || 'error' in frame || !object(frame.result)) throw failure();
      if (method === 'initialize') {
        const protocol = frame.result.protocolVersion;
        const token = response.headers.get('mcp-session-id');
        if (typeof protocol !== 'string' || !/^[!-~]+$/.test(protocol) || (token !== null && !/^[!-~]+$/.test(token))) throw failure();
        version = protocol;
        session = token;
      }
      return frame.result;
    } catch {
      if (streaming && !abort.aborted) changed?.();
      caller.throwIfAborted();
      throw failure(); // Never surface response text, URLs, headers or nested fetch errors.
    } finally {
      if (initialize) initializing = false;
      if (notifyCancel) caller.removeEventListener('abort', notifyCancel);
      if (cancel) abort.removeEventListener('abort', cancel);
      if (id !== undefined) pending.delete(id);
      operation.abort();
    }
  }
  return {
    request: (method, params, caller) => exchange(method, params, caller, ++sequence),
    async notify(method, params, caller) { await exchange(method, params, caller); },
    close,
    onToolsChanged(invalidate) {
      changed = invalidate;
      if (lifetime.signal.aborted) invalidate();
    },
  };
}
