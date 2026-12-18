import { randomUUID } from 'node:crypto';
import {
  applyEngineEvent, type EngineEvent, type EngineSessionState, type EventCursor, type OpenSession,
} from '@cosyee/shared';
import {
  fault, type Engine, type EngineRegistry, type EngineSession, type Link, type RegistryChange, type SessionFilter,
} from '../contract.js';
import { asFault } from './common.js';

type Address = { id: string; generation: string };
type Snapshot = { address: Address; state: EngineSessionState; cursor: EventCursor };

const engineMethods = ['describe', 'accounts', 'quota', 'models', 'tools', 'skills', 'mcp', 'policy', 'setPolicy', 'open'];
const sessionMethods = ['info', 'warm', 'send', 'unqueue', 'sendNow', 'interrupt', 'configure', 'reply',
  'history', 'toolDetail', 'context', 'invoke', 'close', 'remove'];
const reads = ['info', 'history', 'toolDetail', 'context'];

// 连接的鉴权由调用方负责。只导出本机第一层，不转发到第三台机器，不开放注册、注销或销毁。
export function exposeRegistry(link: Link, registry: EngineRegistry) {
  const generations = new WeakMap<object, string>();
  function address(handle: object, id: string) {
    const generation = generations.get(handle) ?? randomUUID();
    generations.set(handle, generation);
    return { id, generation };
  }
  async function session(a: Address) {
    const s = await registry.session(a.id).catch((e) => {
      if (['SESSION_NOT_FOUND', 'ENGINE_UNAVAILABLE'].includes(asFault(e).code)) {
        throw fault('SESSION_CLOSED', '远端会话已释放');
      }
      throw e;
    });
    if (generations.get(s) !== a.generation) throw fault('SESSION_CLOSED', '远端会话已释放');
    return s;
  }
  async function snapshot(s: EngineSession): Promise<Snapshot> {
    const { epoch, lastSeq } = await s.info();
    return { address: address(s, s.sessionId), state: s.state(), cursor: { epoch, seq: lastSeq } };
  }
  const off: (() => void)[] = [];
  const subscriptions = new Map<string, {
    session: EngineSession; controller: AbortController; iterator: AsyncIterator<EngineEvent>; reading: boolean;
  }>();
  function cancel(id: string) {
    const sub = subscriptions.get(id);
    if (!sub) return;
    subscriptions.delete(id);
    sub.controller.abort();
    void sub.iterator.return?.().catch(() => {});
  }
  function dispose() {
    for (const unsubscribe of off.splice(0)) unsubscribe();
    for (const id of subscriptions.keys()) cancel(id);
  }
  try {
    off.push(link.handle('registry.list', () => registry.list()));
    off.push(link.handle('registry.sessions', (filter) => registry.sessions(filter as SessionFilter)));
    off.push(link.handle('registry.get', async (type) => {
      const engine = await registry.get(type as string);
      return address(engine, engine.type);
    }));
    off.push(link.handle('registry.session', async (id) => snapshot(await registry.session(id as string))));
    for (const method of engineMethods) {
      off.push(link.handle('registry.engine.' + method, async (params) => {
        const { address: a, args } = params as { address: Address; args: unknown[] };
        const e = await registry.get(a.id);
        if (generations.get(e) !== a.generation) throw fault('ENGINE_UNAVAILABLE', '远端引擎已注销');
        if (method === 'open') return snapshot(await e.open(args[0] as OpenSession));
        return Reflect.apply(Reflect.get(e, method), e, args);
      }));
    }
    for (const method of sessionMethods) {
      off.push(link.handle('registry.session.' + method, async (params) => {
        const { address: a, args } = params as { address: Address; args: unknown[] };
        const s = await session(a);
        const result = await Reflect.apply(Reflect.get(s, method), s, args.map((arg) => arg ?? undefined));
        if (reads.includes(method) || method === 'remove') return { result };
        try { return { result, snapshot: await snapshot(s) }; }
        catch (e) {
          if (method === 'close' && asFault(e).code === 'SESSION_CLOSED') return { result };
          throw e;
        }
      }));
    }
    // 按需等待第一条，再批量补齐已产生的事件。慢端不在服务端积压独立队列。
    off.push(link.on('registry.unsubscribe', (id) => cancel(id as string)));
    off.push(link.handle('registry.events', async (params, { signal }) => {
      const { id, address: a, after } = params as { id: string; address: Address; after?: EventCursor };
      let sub = subscriptions.get(id);
      if (!sub) {
        const s = await session(a);
        if (signal.aborted || !off.length) return [];
        if (subscriptions.size >= 1024 || subscriptions.has(id)) throw fault('CONFLICT', '远端订阅已满或重复');
        const controller = new AbortController();
        const iterator = s.events(after, { signal: controller.signal })[Symbol.asyncIterator]();
        sub = { session: s, controller, iterator, reading: false };
        subscriptions.set(id, sub);
      }
      if (sub.reading) throw fault('CONFLICT', '同一订阅不能并发读取');
      const abort = () => cancel(id);
      signal.addEventListener('abort', abort, { once: true });
      sub.reading = true;
      try {
        // 已注销的会话不再允许 info()，先前建立的迭代器仍能读到最后的 closed。
        const lastSeq = await sub.session.info().then((info) => info.lastSeq, () => 0);
        const result: EngineEvent[] = [];
        let bytes = 0;
        while (!signal.aborted) {
          const next = await sub.iterator.next();
          if (next.done) { cancel(id); break; }
          const event = next.value;
          result.push(event);
          if (event.seq >= lastSeq || result.length >= 128 || event.kind === 'snapshot') break;
          bytes += Buffer.byteLength(JSON.stringify(event));
          if (bytes >= 256 * 1024) break;
        }
        return result;
      } finally {
        sub.reading = false;
        signal.removeEventListener('abort', abort);
      }
    }));
    off.push(registry.watch((change) => {
      if (change.machine === registry.machine) link.emit('registry.change', change);
    }));
    off.push(link.onState((state) => { if (state === 'closed') dispose(); }));
    return dispose;
  } catch (e) { dispose(); throw asFault(e); }
}

export class RemoteRegistry {
  private readonly stop: (() => void)[];
  private readonly disconnect = new AbortController();

  constructor(readonly machine: string, readonly link: Link, notify: (change: RegistryChange) => void,
      readonly detach: () => void) {
    this.stop = [
      link.on('registry.change', (data) => {
        const change = data as RegistryChange;
        if (change.machine === machine) notify(change);
      }),
      link.onState((state) => { if (state === 'closed') this.dispose(); }),
    ];
  }

  dispose() {
    if (this.disconnect.signal.aborted) return;
    this.disconnect.abort();
    for (const off of this.stop) off();
    this.detach();
  }

  private async call<T>(method: string, params: unknown, signal?: AbortSignal) {
    const lost = this.disconnect.signal;
    if (lost.aborted || this.link.state === 'closed') throw fault('TRANSPORT_LOST', '远程机器未连接');
    try {
      const result = await this.link.call<T>(method, params, { signal: signal ? AbortSignal.any([lost, signal]) : lost });
      if (lost.aborted) throw fault('TRANSPORT_LOST', '远程机器未连接');
      return result;
    } catch (e) {
      if (lost.aborted) throw fault('TRANSPORT_LOST', '远程机器未连接');
      throw asFault(e);
    }
  }

  list() { return this.call<Awaited<ReturnType<EngineRegistry['list']>>>('registry.list', {}); }
  sessions(filter: SessionFilter) {
    return this.call<Awaited<ReturnType<EngineRegistry['sessions']>>>('registry.sessions', filter);
  }

  async get(type: string): Promise<Engine> {
    const address = await this.call<Address>('registry.get', type);
    const invoke = <T>(method: string, ...args: unknown[]) => this.call<T>('registry.engine.' + method, { address, args });
    return {
      machine: this.machine, type,
      describe: () => invoke('describe'), accounts: () => invoke('accounts'),
      quota: (a, o) => invoke('quota', a, o), models: (o) => invoke('models', o),
      tools: (o) => invoke('tools', o), skills: (o) => invoke('skills', o), mcp: (o) => invoke('mcp', o),
      policy: () => invoke('policy'), setPolicy: (p) => invoke('setPolicy', p),
      open: async (o) => this.handle(await invoke('open', o)),
    };
  }

  async session(id: string) { return this.handle(await this.call<Snapshot>('registry.session', id)); }

  private handle(initial: Snapshot): EngineSession {
    const { address } = initial;
    let { state, cursor } = initial;
    let closed = false;
    const check = () => { if (closed) throw fault('SESSION_CLOSED', '远端会话已释放'); };
    const invoke = async <T>(method: string, ...args: unknown[]) => {
      check();
      const reply = await this.call<{ result: T; snapshot?: Snapshot }>('registry.session.' + method, { address, args });
      const next = reply.snapshot;
      if (next && next.cursor.seq >= cursor.seq) {
        state = next.state;
        cursor = next.cursor;
      }
      if (method === 'remove' || (method === 'close' && !next)) closed = true;
      return reply.result;
    };
    const read = (id: string, after?: EventCursor, signal?: AbortSignal) =>
      this.call<EngineEvent[]>('registry.events', { id, address, after }, signal);
    const { link, disconnect } = this;
    return {
      sessionId: address.id, machine: this.machine,
      state() { check(); return structuredClone(state); },
      async *events(after, o) {
        check();
        const id = randomUUID();
        let disposed = false;
        const stop = () => {
          if (disposed) return;
          disposed = true;
          disconnect.signal.removeEventListener('abort', stop);
          o?.signal?.removeEventListener('abort', stop);
          if (link.state !== 'closed') {
            try { link.emit('registry.unsubscribe', id); } catch { /* 断链由对端清理 */ }
          }
        };
        disconnect.signal.addEventListener('abort', stop, { once: true });
        o?.signal?.addEventListener('abort', stop, { once: true });
        try {
          while (!o?.signal?.aborted) {
            let batch: EngineEvent[];
            try { batch = await read(id, after, o?.signal); }
            catch (e) { if (o?.signal?.aborted) return; throw e; }
            if (!batch.length) return;
            for (const event of batch) {
              if (o?.signal?.aborted) return;
              after = { epoch: event.epoch, seq: event.seq };
              if (event.kind === 'snapshot' ? event.seq >= cursor.seq : event.seq === cursor.seq + 1) {
                state = applyEngineEvent(state, structuredClone(event));
                cursor = after;
              }
              yield event;
            }
          }
        } finally { stop(); }
      },
      info: () => invoke('info'), warm: () => invoke('warm'), send: (m) => invoke('send', m),
      unqueue: (id) => invoke('unqueue', id), sendNow: (id) => invoke('sendNow', id),
      interrupt: (o) => invoke('interrupt', o), configure: (p) => invoke('configure', p),
      reply: (id, r) => invoke('reply', id, r), history: (q) => invoke('history', q),
      toolDetail: (id) => invoke('toolDetail', id), context: () => invoke('context'),
      invoke: (cap, op, p) => invoke('invoke', cap, op, p),
      close: (o) => invoke('close', o), remove: () => invoke('remove'),
    };
  }
}
