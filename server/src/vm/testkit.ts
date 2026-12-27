import { ChildProcess } from 'node:child_process';
import { Socket } from 'node:net';
import { mkdtemp, rm, rmdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair, type Duplex } from 'node:stream';
import { fault, type DriverContext, type DriverStart, type EngineDriver, type Link, type PathMap, type ResourceResolver, type SandboxMount } from '../engine/contract.ts';
import { createLink } from '../engine/transport/index.ts';

export async function tempDir(prefix: string) {
  const path = await mkdtemp(join(tmpdir(), prefix));
  return {
    path,
    async remove() { await rm(path, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }); },
  };
}

/** Junctions are links on Windows; always remove the link itself before the tree. */
export async function junction(target: string, link: string) {
  await symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  return async () => {
    try {
      if (process.platform === 'win32') await rmdir(link);
      else await (await import('node:fs/promises')).unlink(link);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  };
}

type Handler = Parameters<Link['handle']>[1];

/** In-process Link with real backpressured Duplex streams and structured cloning. */
export function memoryLink() {
  interface End {
    handlers: Map<string, Handler>;
    events: Map<string, Set<(data: unknown) => void>>;
    streams: Map<string, Set<(stream: Duplex, meta: unknown) => void>>;
    states: Set<(state: Link['state']) => void>;
    aborted: AbortController;
    closed: boolean;
    peer?: End;
    link: Link;
  }
  function make(): End {
    const end: End = {
      handlers: new Map(), events: new Map(), streams: new Map(), states: new Set(),
      aborted: new AbortController(), closed: false, link: undefined as unknown as Link,
    };
    const link: Link = {
      id: 'memory-' + Math.random().toString(36).slice(2),
      get state() { return end.closed ? 'closed' : 'open'; },
      async call<T>(method: string, params: unknown, o?: { signal?: AbortSignal }): Promise<T> {
        if (end.closed) throw fault('TRANSPORT_LOST', '连接已断开');
        const handler = end.peer!.handlers.get(method);
        if (!handler) throw fault('UNSUPPORTED', '未知方法');
        const signal = o?.signal ? AbortSignal.any([end.aborted.signal, o.signal]) : end.aborted.signal;
        const result = await handler(structuredClone(params), { signal });
        if (end.closed) throw fault('TRANSPORT_LOST', '连接已断开');
        return structuredClone(result) as T;
      },
      handle(method, fn) {
        if (end.handlers.has(method)) throw fault('CONFLICT', '重复绑定');
        end.handlers.set(method, fn);
        return () => { end.handlers.delete(method); };
      },
      emit(name, data) {
        if (end.closed) throw fault('TRANSPORT_LOST', '连接已断开');
        for (const cb of end.peer!.events.get(name) ?? []) cb(structuredClone(data));
      },
      on(name, cb) {
        const group = end.events.get(name) ?? new Set();
        end.events.set(name, group);
        group.add(cb);
        return () => { group.delete(cb); };
      },
      async openStream(name, meta) {
        if (end.closed) throw fault('TRANSPORT_LOST', '连接已断开');
        const listeners = end.peer!.streams.get(name);
        if (!listeners?.size) throw fault('UNSUPPORTED', '未注册字节流');
        const [mine, theirs] = duplexPair();
        mine.once('close', () => { if (!theirs.destroyed) theirs.destroy(); });
        theirs.once('close', () => { if (!mine.destroyed) mine.destroy(); });
        const listener = [...listeners][0];
        listener(theirs, structuredClone(meta));
        return mine;
      },
      onStream(name, cb) {
        const group = end.streams.get(name) ?? new Set();
        end.streams.set(name, group);
        group.add(cb);
        return () => { group.delete(cb); };
      },
      onState(cb) {
        end.states.add(cb);
        return () => { end.states.delete(cb); };
      },
      close() {
        if (end.closed) return;
        end.closed = true;
        end.aborted.abort();
        for (const cb of [...end.states]) cb('closed');
        end.peer?.link.close();
      },
    };
    end.link = link;
    return end;
  }
  const a = make();
  const b = make();
  a.peer = b;
  b.peer = a;
  return { a: a.link, b: b.link };
}

/** 真实注册中心和跨端驱动协议。拦截进程级 I/O，限串行测试，结束必须 dispose。 */
export async function syntheticVm(type: string, options: {
  paths?: PathMap; resources?: ResourceResolver; missingCli?: boolean;
  guest?: EngineDriver;
} = {}) {
  const [{ bindDriver }, { createEngineRegistry }, { fakeAdapter }, { createTestResources }, { testMailbox }] = await Promise.all([
    import('../../../engine-host/host.js'), import('../engine/runtime/index.js'),
    import('../engine/runtime/fake-adapter.js'), import('../engine/runtime/testing.js'),
    import('../engine/testing/mailbox.js'),
  ]);
  const { a, b } = memoryLink();
  const cli = fakeAdapter();
  const mounts: SandboxMount[] = [];
  const starts: DriverStart[] = [];
  const hostIO: ('fetch' | 'connect' | 'spawn')[] = [];
  const fetch: DriverContext['fetch'] = async () => { hostIO.push('fetch'); throw fault('INTERNAL', '误用本机网络'); };
  const spawn: DriverContext['spawn'] = () => { hostIO.push('spawn'); throw fault('INTERNAL', '误用本机进程'); };
  const registry: ReturnType<typeof createEngineRegistry> = createEngineRegistry({ machine: 'local', database: ':memory:', resources: options.resources ?? createTestResources(),
    createMailbox: testMailbox(() => registry),
    fetch, spawn,
    bindings: { namespaceOf: () => 'direct', info: () => ({ mode: 'direct', placement: 'vm', state: 'ok' }), onChange: () => () => {} },
    route: { routeOf: () => ({ place: 'vm', via: 'direct' }), onChange: () => () => {} },
    sandbox: { paths: options.paths ?? { toGuest: () => '/project', toHost: () => null },
      vmUse: { acquire: async () => ({ release() {} }) }, network: { ensure: async () => ({ netns: 'test' }) },
      host: { open: async () => {
        if (options.missingCli) throw fault('VM_CLI_REQUIRED', '需要安装虚拟机命令行');
        return { link: a, mount: async batch => { mounts.push(...batch); }, close: async () => a.close() };
      } },
    },
  });
  const unexpected = (): never => { throw fault('INTERNAL', '合成驱动不应调用外部服务'); };
  const guest = options.guest ?? await cli.adapter.createDriver({ machine: 'local', platform: 'linux', workDir: '/work',
    host: { api: unexpected, call: unexpected, callTool: unexpected }, log() {}, spawn: unexpected, fetch: unexpected });
  const start = guest.start.bind(guest);
  guest.start = (spec, emit) => { starts.push(spec); return start(spec, emit); };
  const dispose = await bindDriver(b, guest);
  b.handle('driver.init', async () => {});
  b.handle('driver.dispose', dispose);
  registry.register({ ...cli.adapter, type,
    accounts: async () => [{ ref: { machine: 'local', type, accountId: 'a' }, label: 'a', state: 'ready', isDefault: true }],
    guestInstall: async () => ({ kind: 'npm', package: 'fake', version: '1', bin: 'fake' }),
  });
  // 捕获绕过注册中心注入点的直接调用。只记录操作类型，不保留参数、地址或凭据。
  const { vi } = await import('vitest');
  const network = vi.spyOn(Socket.prototype, 'connect').mockImplementation(() => {
    hostIO.push('connect'); throw fault('INTERNAL', '误用本机连接');
  });
  // Node 的 spawn / execFile 都经过这个未暴露于类型声明的实例方法。
  const child = ChildProcess.prototype as ChildProcess & { spawn(options: unknown): void };
  const processStart = vi.spyOn(child, 'spawn').mockImplementation(() => {
    hostIO.push('spawn'); throw fault('INTERNAL', '误用本机进程');
  });
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation(fetch);
  return { registry, cli, starts, mounts, hostIO, async dispose() {
    try { await registry.dispose(); }
    finally {
      a.close();
      request.mockRestore(); processStart.mockRestore(); network.mockRestore();
    }
  } };
}

/** Real A2 transport over an in-memory carrier, including handshake and flow control. */
export function transportPair() {
  const sockets: Duplex[] = [];
  const server = createLink();
  const client = createLink({
    reconnectDelayMs: 5, handshakeTimeoutMs: 2000,
    connect() {
      const [mine, theirs] = duplexPair();
      sockets.push(mine);
      server.accept(theirs);
      return mine;
    },
  });
  return {
    client, server, sockets,
    async open() {
      if (client.state === 'open') return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('链路未打开')), 5000);
        const off = client.onState(state => {
          if (state === 'open') { clearTimeout(timer); off(); resolve(); }
        });
      });
    },
    close() {
      client.close();
      server.close();
      for (const socket of sockets.splice(0)) socket.destroy();
    },
  };
}

export async function waitFor(condition: () => boolean, timeoutMs = 5000) {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待条件超时');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
