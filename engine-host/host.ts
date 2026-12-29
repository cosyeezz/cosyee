import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Duplex } from 'node:stream';
import {
  EngineFault, fault, type GuestInstall, type DriverAccount, type DriverContext, type DriverSession, type DriverStart, type EngineDriver, type Link,
} from '../server/src/engine/contract.ts';
import { StartAttempt, trackStartSpawn } from '../server/src/engine/runtime/startAttempt.ts';
import { processes } from './process.ts';
import { listenLoopback, serveLogin, serveWrappers, skillListener } from './ports.ts';
import { serveNamespaceTunnel } from './egress-guest.ts';
import type { MihomoUpstream } from '../server/src/egress/entry/protocol.ts';

type Factory = (ctx: DriverContext) => Promise<EngineDriver>;
export interface Launch {
  type: string;
  machine: string;
  cli: NonNullable<DriverContext['cli']>;
  ports: number[];
  skillPort?: number;
  uid: number;
  gid: number;
  loopbackAddress: string;
  accelerate: boolean;
  env?: Record<string, string>;
  unset?: string[];
  /** 可选：Namespace mihomo 白名单；不提供时完全不注册该流处理器。 */
  egressTunnel?: { namespaceId: string; host?: string; port: number; netns?: string }[];
}

export async function bindDriver(link: Link, ...source: [driver: EngineDriver] | [create: Factory, ctx: DriverContext]) {
  const driver = source.length === 1 ? source[0] : await source[0]({
    ...source[1], spawn: trackStartSpawn(source[1].spawn),
  });
  type Binding = { pending?: StartAttempt; session?: DriverSession; closing?: Promise<unknown> };
  const sessions = new Map<string, Binding>();
  const methods = ['prompt', 'steer', 'retract', 'interrupt', 'configure', 'reply', 'inventory', 'context',
    'rewind', 'fork', 'compact', 'plan', 'stopBackground', 'close'] as const;
  const off = (['probe', 'models', 'quota', 'inventory', 'inspect', 'release'] as const).map(op =>
    link.handle('driver.' + op, async (args, { signal }) => {
      if (!driver[op]) throw fault('UNSUPPORTED', '驱动不支持该操作');
      const params = (args as { args: unknown[] }).args;
      if (op === 'quota') return driver.quota!(params[0] as DriverAccount, { signal });
      if (op === 'inspect') return driver.inspect!(params[0] as DriverAccount, params[1] as string, signal);
      return Reflect.apply(driver[op], driver, params);
    }));
  off.push(link.onState(state => {
    if (state === 'open') return;
    for (const entry of sessions.values()) entry.pending?.cancel(fault('TRANSPORT_LOST', '启动时连接中断'));
  }));
  const cleanupError = () => {
    if (link.state === 'closed') return;
    try { link.emit('driver.log', { level: 'error', message: '启动失败后清理引擎资源失败' }); }
    catch { /* 断链时没有日志接收端 */ }
  };
  off.push(link.handle('driver.start', async (raw, { signal }) => {
    const { id, spec } = raw as { id: string; spec: DriverStart };
    if (sessions.has(id)) throw fault('CONFLICT', '该会话已启动');
    const pending = new StartAttempt();
    const entry: Binding = { pending };
    sessions.set(id, entry);
    try {
      let result!: { native: DriverSession['native']; methods: string[] };
      await pending.run(emit => driver.start(spec, emit), event => {
        if (event.kind === 'exit') {
          sessions.delete(id);
          entry.pending?.cancel(event.data?.error ? new EngineFault(event.data.error) : fault('ENGINE_UNAVAILABLE', '引擎启动时退出'));
        }
        if (link.state !== 'closed') link.emit('driver.event', { id, event });
      }, {
        signal, isCurrent: () => sessions.get(id) === entry,
        commit(live) {
          result = { native: live.native, methods: methods.filter(m => !!live[m]) };
          entry.session = live;
          entry.pending = undefined;
        },
        onCleanupError: cleanupError,
      });
      return result;
    } catch (e) {
      if (sessions.get(id) === entry) sessions.delete(id);
      throw e;
    }
  }));
  function close(id: string, entry: Binding, args: unknown[]) {
    if (entry.pending) { entry.pending.cancel(); return; }
    const session = entry.session!;
    return entry.closing ??= Promise.resolve().then(() => Reflect.apply(session.close, session, args)).then(result => {
      if (sessions.get(id) === entry) sessions.delete(id);
      return result;
    }, e => { entry.closing = undefined; throw e; });
  }
  off.push(link.on('driver.discardStart', async raw => {
    const { id } = raw as { id: string };
    const entry = sessions.get(id);
    if (entry) {
      try { await close(id, entry, []); }
      catch { cleanupError(); }
    }
  }));
  for (const op of methods) {
    off.push(link.handle('session.' + op, async raw => {
      const { id, args } = raw as { id: string; args: unknown[] };
      const entry = sessions.get(id);
      if (op === 'close') return entry && close(id, entry, args);
      const session = entry?.session;
      if (!session) throw fault('SESSION_CLOSED', '会话已关闭');
      if (!session[op]) throw fault('UNSUPPORTED', '会话不支持该操作');
      return Reflect.apply(session[op], session, args);
    }));
  }
  let disposing: Promise<void> | undefined;
  return () => disposing ??= (async () => {
    off.forEach(remove => remove());
    await Promise.allSettled([...sessions].map(([id, entry]) => close(id, entry, [])));
    sessions.clear();
    await driver.dispose();
  })();
}

export async function start(link: Link, spec: Launch, createDriver: Factory) {
  // start.json 里的 env/unset 是 site.env 与账号 unset 在客体侧的落地点：接到进程托管上，
  // 直接 spawn 与 vm.spawn 子进程都以此为基（账号 site.env/unset 不得覆盖或删除守卫设置的 PATH）。
  const tasks = processes(link, undefined, { env: spec.env, unset: spec.unset });
  let workDir: string;
  try {
    workDir = await mkdtemp(join(tmpdir(), 'driver-'));
  } catch (err) {
    await tasks.stop().catch(() => {});
    throw err;
  }
  const cleanups: (() => void | Promise<void>)[] = [
    () => rm(workDir, { recursive: true, force: true }), tasks.stop,
  ];
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
  })();
  try {
    link.onState(state => {
      if (state === 'closed') void close().finally(() => process.exit());
    });
    if (spec.egressTunnel !== undefined) {
      if (!Array.isArray(spec.egressTunnel)) {
        throw fault('INVALID_ARGUMENT', '隧道白名单配置无效');
      }
      const namespaces = new Map<string, MihomoUpstream>();
      for (const row of spec.egressTunnel) {
        if (!row || typeof row !== 'object' || Array.isArray(row)
          || typeof row.namespaceId !== 'string' || namespaces.has(row.namespaceId)) {
          throw fault('INVALID_ARGUMENT', '隧道白名单配置无效');
        }
        const upstream: MihomoUpstream = {
          host: (row.host ?? '127.0.0.1') as '127.0.0.1',
          port: row.port,
        };
        if (row.netns !== undefined) upstream.netns = row.netns;
        namespaces.set(row.namespaceId, upstream);
      }
      cleanups.push(serveNamespaceTunnel(link, { namespaces }));
    }
    for (const port of spec.ports) cleanups.push(port === spec.skillPort
      ? skillListener(link, port, spec.loopbackAddress) : await listenLoopback(link, port, spec.loopbackAddress));
    cleanups.push(serveLogin(link));
    if (spec.accelerate) cleanups.push(await serveWrappers(link));
    cleanups.push(await bindDriver(link, createDriver, {
      machine: spec.machine, platform: 'linux', workDir, cli: spec.cli, spawn: tasks.start,
      fetch: globalThis.fetch,
      host: {
        callTool: (call, o) => link.call('host.callTool', call, { signal: o?.signal }),
        toolResult: (output, o) => link.call('host.toolResult', output, { signal: o?.signal }),
        api: sessionId => link.call('host.api', { sessionId }),
        call: (op, payload, o) => link.call('host.call', { op, payload, sessionId: o?.sessionId }, { signal: o?.signal }),
      },
      log: (level, message, fields) => link.emit('driver.log', { level, message, fields }),
    }));
    link.handle('driver.dispose', close);
    link.handle('vm.mountpoints', async raw => {
      const { items } = raw as { items: { guest: string; file: boolean }[] };
      for (const item of items) {
        const { guest } = item;
        if (typeof guest !== 'string' || !guest.startsWith('/') || /[\\\0\r\n]/.test(guest)
          || guest.split('/').slice(1).some(part => !part || part === '.' || part === '..')
          || /^\/(usr|bin|sbin|lib(?:64)?|etc|proc|dev|sys|engine|cli|ipc|start\.json|run)(\/|$)/.test(guest)
          || typeof item.file !== 'boolean')
          throw fault('INVALID_ARGUMENT', '无效的挂载目标');
        // Validation only: creation and attachment happen in sandbox.py via
        // dir_fd with O_NOFOLLOW, so this precheck never resolves paths to
        // create targets and cannot itself be raced into writing elsewhere.
        const parts = guest.split('/').slice(1);
        const directories = item.file ? parts.slice(0, -1) : parts;
        let current = '';
        let missing = false;
        for (const part of directories) {
          current += '/' + part;
          const info = await lstat(current).catch(err => {
            if (err.code === 'ENOENT') return null;
            throw err;
          });
          if (!info) { missing = true; break; }
          if (info.isSymbolicLink() || !info.isDirectory()) throw fault('INVALID_ARGUMENT', '挂载目标不是目录');
        }
        if (item.file && !missing) {
          const info = await lstat(guest).catch(err => {
            if (err.code === 'ENOENT') return null;
            throw err;
          });
          if (info && (info.isSymbolicLink() || !info.isFile()))
            throw fault('INVALID_ARGUMENT', '挂载目标不是普通文件');
        }
      }
    });
  } catch (err) {
    await close().catch(() => {});
    throw err;
  }
}

interface Transport {
  createLink(): Link & { accept(stream: Duplex): void };
  MAX_FRAME_BYTES: number;
  acceptWebSocket(link: Link & { accept(stream: Duplex): void }, ws: WebSocket,
    authorize: () => boolean): Promise<boolean>;
}

export async function serve(transport: Transport, drivers: Map<string, Factory>) {
  const spec: Launch = JSON.parse(await readFile('/start.json', 'utf8'));
  if (!Number.isInteger(spec.uid) || !Number.isInteger(spec.gid) || spec.uid !== spec.gid
    || spec.uid < 1001 || spec.uid > 1253
    || !/^127\.0\.0\.(?:[2-9]|[1-9]\d|1\d\d|2[0-4]\d|25[0-4])$/.test(spec.loopbackAddress ?? '')) {
    process.exit(1);
  }
  const factory = drivers.get(spec.type);
  if (!factory) process.exit(1);
  const link = transport.createLink();
  let initialized = false;
  link.handle('driver.init', async raw => {
    const { ref, install } = raw as { ref: { type: string; machine: string }; install: GuestInstall };
    if (initialized || ref.type !== spec.type || ref.machine !== spec.machine ||
        install.version !== spec.cli.version || '/cli/bin/' + install.bin !== spec.cli.command)
      throw fault('CONFLICT', '沙箱已初始化或驱动与安装信息不一致');
    initialized = true;
    await start(link, spec, factory);
  });
  const ready = link.onState(state => {
    if (state === 'open') {
      ready();
      link.emit('vm.ready', {});
    }
  });
  const server = createServer();
  const ws = new WebSocketServer({ server, perMessageDeflate: false, maxPayload: transport.MAX_FRAME_BYTES + 4 });
  // sandbox.py moves this socket into the root-only control directory before
  // the first upgrade. Only its authenticated bridge can reach the server.
  ws.on('connection', socket => void transport.acceptWebSocket(link, socket, () => true));
  server.listen('/ipc/host');
}
