import { fault, type Link } from '../contract.js';

// 只模拟契约的调用、事件和断开。数据过一次结构化复制，避免两侧共享可变对象。
export function memoryPair() {
  const endpoints: ReturnType<typeof endpoint>[] = [];
  function endpoint(i: number) {
    const handlers = new Map<string, Parameters<Link['handle']>[1]>();
    const channels = new Map<string, Set<(data: unknown) => void>>();
    const states = new Set<Parameters<Link['onState']>[0]>();
    const lost = new AbortController();
    const peer = () => endpoints[1 - i];
    const link: Link = {
      id: 'memory-' + i,
      get state() { return lost.signal.aborted ? 'closed' : 'open'; },
      async call<T>(method: string, params: unknown, o?: { signal?: AbortSignal }) {
        const handler = peer().handlers.get(method);
        if (lost.signal.aborted) throw fault('TRANSPORT_LOST', '连接已断开');
        if (!handler) throw fault('UNSUPPORTED', '未知方法');
        const signal = o?.signal ? AbortSignal.any([lost.signal, o.signal]) : lost.signal;
        const result = await handler(structuredClone(params), { signal });
        if (lost.signal.aborted) throw fault('TRANSPORT_LOST', '连接已断开');
        return structuredClone(result) as T;
      },
      handle(method, fn) {
        if (handlers.has(method)) throw fault('CONFLICT', '重复绑定');
        handlers.set(method, fn);
        return () => { handlers.delete(method); };
      },
      emit(name, data) {
        if (lost.signal.aborted) throw fault('TRANSPORT_LOST', '连接已断开');
        for (const callback of peer().channels.get(name) ?? []) callback(structuredClone(data));
      },
      on(name, cb) {
        const group = channels.get(name) ?? new Set();
        channels.set(name, group);
        group.add(cb);
        return () => { group.delete(cb); };
      },
      async openStream() { throw fault('UNSUPPORTED', '未模拟字节流'); },
      onStream() { throw fault('UNSUPPORTED', '未模拟字节流'); },
      onState(cb) { states.add(cb); return () => { states.delete(cb); }; },
      close() {
        if (lost.signal.aborted) return;
        lost.abort();
        for (const cb of states) cb('closed');
        peer().link.close();
      },
    };
    return { link, handlers, channels };
  }
  endpoints.push(endpoint(0), endpoint(1));
  return endpoints.map((e) => e.link);
}
