import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { DIRECT_NAMESPACE_ID, setupIssueOf, type AccountRef, type EgressInfo } from '@cosyee/shared';
import {
  EngineFault, fault, vmEgress, type AccountGate, type DriverAccount, type DriverContext, type DriverSpawnOptions, type EgressBindings, type EngineAdapter, type EngineDriver, type EngineLog,
  type HostServices, type PathMap, type Placement, type PlacementTarget, type RouteResolver, type SandboxHandle, type SandboxMount,
} from '../contract.js';
import { accountKey, asFault } from './common.js';
import { egressFault, setupFault } from './ready.js';
import { connectSandbox, type SandboxClient, type SandboxOptions } from './sandbox.js';
import { forwardFetch, forwardSpawn } from './forward.js';
import { RuntimeGate } from './gate.js';
import { trackStartSpawn } from './startAttempt.js';

/** 供仅在本机运行的宿主（如无拓扑/无虚拟机的独立引擎装配）使用的固定位置解析器（唯一定义）。 */
export function hostOnlyRouteResolver(): RouteResolver {
  return {
    routeOf: () => ({ place: 'host' }),
    onChange: () => () => {},
  };
}

export interface PlacementOptions {
  bindings: EgressBindings;
  /** resolve/egress/onChange 一律由 RouteResolver 决定，不再从 namespaceOf 猜本机 */
  route: RouteResolver;
  sandbox?: SandboxOptions;
  machine?: string;
  workRoot?: string;
  log?: EngineLog;
  spawn?: DriverContext['spawn'];
  /** 由宿主根据已核对的账号选本机启动器，驱动不能通过环境变量更换引擎身份。 */
  spawnFor?(ref: AccountRef): DriverContext['spawn'];
  fetch?: typeof globalThis.fetch;
}

type Site = Awaited<ReturnType<Placement['driver']>> & {
  dispose(): Promise<void>;
  handle?: SandboxHandle;
  client?: SandboxClient;
};

function blocked(cause?: unknown, ref?: AccountRef) {
  // 带上引擎错误的文字，才能区分安装失败和断网；普通异常可能含路径或地址，只留在 cause。
  const detail = cause instanceof EngineFault && cause.code !== 'EGRESS_BLOCKED' ? `：${cause.message}` : '';
  const message = `沙箱或网络出口不可用${detail}`;
  // 没有原因或已取消的是并发收尾，重发即可，不算没配置。
  if (!ref || (cause instanceof EngineFault && ['CANCELLED', 'SESSION_CLOSED'].includes(cause.code))) {
    return fault('EGRESS_BLOCKED', message, { cause });
  }
  const need = setupIssueOf(cause)?.need ?? (cause instanceof EngineFault && cause.code === 'EGRESS_BLOCKED' ? 'network' : 'vm');
  return setupFault('EGRESS_BLOCKED', message, need, ref, cause);
}

function same(a: PlacementTarget, b: PlacementTarget) {
  return a.mode === 'host' ? b.mode === 'host' : b.mode === 'vm' && a.namespaceId === b.namespaceId;
}

interface Cached {
  ref: AccountRef;
  target: PlacementTarget;
  ready: Promise<Site>;
  opening: boolean;
  startVm: boolean;
  closing?: Promise<void>;
}

export class RuntimePlacement implements Placement {
  private readonly sites = new Map<string, Cached>();
  private readonly transfers = new Set<{ type: string; stop(): Promise<void> }>();
  private readonly logins = new Set<{ ref: AccountRef; stop: () => Promise<void> }>();
  private readonly forwarding: Pick<AccountGate, 'enter'>;
  constructor(
    readonly options: PlacementOptions,
    private readonly adapter: (type: string) => EngineAdapter,
    private readonly services: (ref: AccountRef) => HostServices,
    gate: AccountGate = new RuntimeGate(),
  ) {
    this.forwarding = { enter: async (ref, holder) => {
      const leave = await gate.enter(ref, holder);
      // 排空期间等待登记的请求也要复查引擎是否已经注销。
      try { this.adapter(ref.type); } catch (e) { leave(); throw asFault(e); }
      const transfer = { type: ref.type, stop: () => holder.stop() };
      this.transfers.add(transfer);
      return () => { this.transfers.delete(transfer); leave(); };
    } };
  }

  resolve(ref: AccountRef): PlacementTarget {
    const route = this.options.route.routeOf(ref);
    if (route.place === 'host') return { mode: 'host' };
    if (route.via === 'unset') return { mode: 'vm', namespaceId: '' };
    if (route.via === 'direct') return { mode: 'vm', namespaceId: DIRECT_NAMESPACE_ID };
    return { mode: 'vm', namespaceId: this.options.bindings.namespaceOf(ref) ?? '' };
  }

  egress(ref: AccountRef): EgressInfo {
    try {
      const route = this.options.route.routeOf(ref);
      if (route.place === 'host') return { mode: 'direct', placement: 'host', label: '直连', state: 'ok' };
      if (route.via === 'unset') return { mode: 'proxy', state: 'blocked', reason: '请先为账号选择网络', need: 'network' };
      return this.options.bindings.info(ref);
    } catch (e) {
      const err = asFault(e);
      return { mode: 'proxy', state: 'blocked', reason: err.message };
    }
  }

  check(ref: AccountRef, expected?: PlacementTarget) {
    const target = this.resolve(ref);
    const info = this.egress(ref);
    if ((this.options.machine !== undefined && ref.machine !== this.options.machine)
        || (expected && !same(target, expected))
        || (target.mode === 'vm' ? !this.options.sandbox || !target.namespaceId || !vmEgress(info) : vmEgress(info))
        || info.state !== 'ok') {
      throw info.state === 'ok' ? fault('EGRESS_BLOCKED', info.reason ?? '出口尚未放行') : egressFault(info, ref);
    }
    return target;
  }

  async prepare(ref: AccountRef, o?: { startVm?: boolean }) {
    const target = this.resolve(ref);
    const info = this.egress(ref);
    // applying 可能是别人正在建立网关，等同一次结果；正在切换节点时 ensure 会拒绝，仍按当前状态报错。
    const joining = info.state === 'applying';
    if (target.mode === 'vm' && target.namespaceId && vmEgress(info) && (info.state === 'idle' || joining)
        && (!this.options.machine || ref.machine === this.options.machine) && this.options.sandbox?.network) {
      try { await this.options.sandbox.network.ensure(target.namespaceId, o); }
      catch (e) {
        if (joining) this.check(ref, target);
        throw blocked(e, ref);
      }
    }
    return this.check(ref, target);
  }

  onChange(cb: Parameters<Placement['onChange']>[0]) {
    const notify = (refs: AccountRef[]) => {
      for (const account of refs) {
        let target: PlacementTarget;
        try {
          target = this.resolve(account);
        } catch {
          target = { mode: 'vm', namespaceId: '' };
        }
        cb({ account, target, egress: this.egress(account) });
      }
    };
    return this.options.route.onChange(notify);
  }

  private async create(ref: AccountRef, target: PlacementTarget, o?: { startVm?: boolean }): Promise<Site> {
    const adapter = this.adapter(ref.type);
    const site = await adapter.site(ref.accountId, target.mode === 'host' ? 'host' : 'sandbox');
    const account = { accountId: ref.accountId, home: site.home, env: site.env, unset: site.unset, ...(site.auth && { auth: site.auth }) };
    if (target.mode === 'vm') {
      const sandbox = this.options.sandbox!;
      const install = await adapter.guestInstall();
      const key = createHash('sha256').update(JSON.stringify([target.namespaceId, accountKey(ref)])).digest('hex');
      this.check(ref, target);
      let handle: SandboxHandle | undefined;
      try {
        handle = await sandbox.host.open({
          key,
          namespaceId: target.namespaceId,
          type: ref.type,
          site,
          ...(o?.startVm === false ? { startVm: false } : {}),
        });
        this.check(ref, target);
        const client = await (sandbox.connect ?? connectSandbox)(handle.link, this.services(ref), ref, install, sandbox.vmUse);
        const { driver } = client;
        return { account, driver, handle, client, paths: sandbox.paths, dispose: async () => {
          try {
            try { await driver.release(ref.accountId); }
            finally { await driver.dispose(); }
          } finally { await handle!.close(); }
        } };
      } catch (e) {
        await handle?.close();
        throw blocked(e, ref);
      }
    }
    const workDir = await mkdtemp(join(this.options.workRoot ?? tmpdir(), 'engine-driver-'));
    // 探测进程以它为工作目录。Windows 上进程刚结束时目录仍可能被占用，稍后重试。
    const clean = () => rm(workDir, { force: true, recursive: true, maxRetries: 10, retryDelay: 50 });
    try {
      this.check(ref, target);
      const driver = await adapter.createDriver({
        platform: process.platform, machine: ref.machine, workDir, host: this.services(ref),
        spawn: trackStartSpawn((command, args, o) => {
          this.check(ref, target);
          const spawn = this.options.spawnFor?.(ref) ?? this.options.spawn;
          if (!spawn) throw fault('UNSUPPORTED', '未提供进程启动器');
          return spawn(command, args, o);
        }),
        fetch: (input, init) => {
          this.check(ref, target);
          return (this.options.fetch ?? globalThis.fetch)(input, init);
        },
        log: this.options.log ?? (() => {}),
      });
      return { account, driver, dispose: async () => {
        try {
          try { await driver.release(ref.accountId); }
          finally { await driver.dispose(); }
        } finally { await clean(); }
      } };
    } catch (e) {
      await clean();
      throw asFault(e);
    }
  }

  private async site(ref: AccountRef, target: PlacementTarget, retryClosed = true, o?: { startVm?: boolean }): Promise<Site> {
    this.check(ref, target);
    const key = accountKey(ref);
    const wantStart = o?.startVm !== false;
    let item = this.sites.get(key);
    if (item?.closing || (item && !same(item.target, target))) throw blocked();
    let joinedReadOpen = false;
    if (!item) {
      const created: Cached = {
        ref,
        target,
        opening: true,
        startVm: wantStart,
        ready: Promise.resolve() as unknown as Promise<Site>,
      };
      created.ready = this.create(ref, target, o).then(
        res => { created.opening = false; return res; },
        err => {
          created.opening = false;
          if (this.sites.get(key) === created) this.sites.delete(key);
          throw err;
        },
      );
      created.ready.catch(() => {});
      item = created;
      this.sites.set(key, item);
    } else if (wantStart && item.opening && !item.startVm && target.mode === 'vm' && this.options.sandbox?.vmUse) {
      joinedReadOpen = true;
    }
    let result: Site;
    if (joinedReadOpen) {
      // 读取建沙箱期间有真实发送加入：补记一次活动占用，使空闲计时以真实发送为准。
      const joinLease = await this.options.sandbox!.vmUse.acquire(
        { kind: 'session', id: `site-join:${key}` },
        { start: true },
      );
      try {
        result = await item.ready;
      } finally {
        joinLease.release();
      }
    } else {
      result = await item.ready;
    }
    this.check(ref, target);
    if (item.closing) throw blocked();
    if (result.handle?.link.state === 'closed') {
      await this.releaseAccount(ref);
      if (retryClosed) {
        const refreshed = await this.prepare(ref, o);
        return this.site(ref, refreshed, false, o);
      }
      throw blocked();
    }
    return result;
  }

  async driver(ref: AccountRef, options?: { startVm?: boolean }): Promise<{ driver: EngineDriver; account: DriverAccount; paths?: PathMap }> {
    if (options?.startVm === false) {
      return this.withDriver(ref, { startVm: false }, async site => site);
    }
    const { driver, account, paths } = await this.site(ref, await this.prepare(ref));
    return { driver, account, paths };
  }

  async withDriver<T>(
    ref: AccountRef,
    options: { startVm?: boolean },
    fn: (site: { driver: EngineDriver; account: DriverAccount; paths?: PathMap }) => Promise<T>,
  ): Promise<T> {
    if (options.startVm === false) {
      const target = this.resolve(ref);
      if (target.mode === 'vm' && this.options.sandbox?.vmUse) {
        // 非活动占用必须覆盖整个读取过程（含内层网络与沙箱建立），避免读取重置空闲计时或途中被空闲停机。
        const lease = await this.options.sandbox.vmUse.acquire(
          { kind: 'background', id: `read:${accountKey(ref)}` },
          { start: false },
        );
        try {
          const readOpts = { startVm: false as const };
          const { driver, account, paths } = await this.site(ref, await this.prepare(ref, readOpts), true, readOpts);
          return await fn({ driver, account, paths });
        } finally {
          lease.release();
        }
      }
    }
    const { driver, account, paths } = await this.site(ref, await this.prepare(ref));
    return await fn({ driver, account, paths });
  }

  /** 已建好驱动（含正在建）的账号 */
  accounts(type?: string) {
    return [...this.sites.values()].filter((item) => !item.closing && (type === undefined || item.ref.type === type))
      .map((item) => ({ ...item.ref }));
  }

  async releaseAccount(ref: AccountRef) {
    const key = accountKey(ref);
    const logins = this.stopLogins((item) => accountKey(item) === key);
    const item = this.sites.get(key);
    if (!item) { await logins; return; }
    if (item.closing) { await logins; return item.closing; }
    return item.closing = Promise.all([item.ready.then((s) => s.dispose()), logins]).then(() => {
      if (this.sites.get(key) === item) this.sites.delete(key);
    });
  }

  async release(type: string) {
    await Promise.all([
      ...[...this.transfers].filter((t) => t.type === type).map((t) => t.stop()),
      this.stopLogins((ref) => ref.type === type),
    ]);
    await Promise.all([...this.sites.values()].filter((item) => item.ref.type === type)
      .map((item) => this.releaseAccount(item.ref)));
  }

  private async stopLogins(match: (ref: AccountRef) => boolean) {
    await Promise.all([...this.logins].filter((item) => match(item.ref)).map((item) => item.stop()));
  }

  async mount(ref: AccountRef, mounts: SandboxMount[], cwd?: string) {
    const target = this.check(ref);
    if (target.mode === 'host') return;
    const { handle, paths } = await this.site(ref, target);
    const extra: SandboxMount[] = [];
    if (cwd) {
      const guestCwd = paths!.toGuest(cwd);
      // 资源策略已显式声明只读挂载时不能再追加可写挂载。
      if (!mounts.some(m => m.host === cwd && m.guest === guestCwd && m.mode === 'ro')) {
        extra.push({ host: cwd, guest: guestCwd, mode: 'rw' });
      }
      extra.push(...await this.adapter(ref.type).projectMounts?.(ref.accountId, { hostCwd: cwd, guestCwd }) ?? []);
    }
    this.check(ref, target);
    try { await handle!.mount([...extra, ...mounts]); }
    catch (e) { throw blocked(e); }
    this.check(ref, target);
  }

  async fetch(ref: AccountRef, input: string | URL, init?: RequestInit) {
    return forwardFetch(this.forwarding, ref, init?.signal, async (signal) => {
      const target = await this.prepare(ref);
      const fetch = target.mode === 'host' ? this.options.fetch ?? globalThis.fetch
        : (await this.site(ref, target)).client?.fetch;
      this.check(ref, target);
      if (signal.aborted) throw fault('CANCELLED', '账号请求已取消');
      if (!fetch) throw blocked();
      return fetch(input, { ...init, signal });
    });
  }

  async spawn(ref: AccountRef, command: string, args: readonly string[], o?: Omit<DriverSpawnOptions, 'mounts'>) {
    return forwardSpawn(this.forwarding, ref, o?.signal, async (signal) => {
      const target = await this.prepare(ref);
      const spawn = target.mode === 'host' ? this.options.spawnFor?.(ref) ?? this.options.spawn : (await this.site(ref, target)).client?.spawn;
      this.check(ref, target);
      if (signal.aborted) throw fault('CANCELLED', '启动已取消');
      if (!spawn) throw target.mode === 'host' ? fault('UNSUPPORTED', '未提供进程启动器') : blocked();
      return spawn(command, args, { ...o, signal });
    });
  }

  async forwardLogin(ref: AccountRef, port: number) {
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw fault('INVALID_ARGUMENT', '登录回调端口无效');
    }
    const target = await this.prepare(ref);
    if (target.mode === 'host') return async () => {};
    const loginLease = await this.options.sandbox?.vmUse?.acquire(
      { kind: 'login', id: `forward-login:${accountKey(ref)}:${port}` },
      { start: true },
    );
    let handle: SandboxHandle | undefined;
    try {
      handle = (await this.site(ref, target)).handle;
    } catch (e) {
      loginLease?.release();
      throw e;
    }
    if (!handle) {
      loginLease?.release();
      throw blocked();
    }
    const link = handle.link;
    const linkClosed = () => link.state === 'closed';
    if (linkClosed()) {
      loginLease?.release();
      throw blocked();
    }

    const sockets = new Set<Socket>();
    const streams = new Set<Duplex>();
    let stopping = false;
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      sockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.once('close', () => sockets.delete(socket));
      void (async () => {
        let stream: Duplex;
        try {
          if (stopping || linkClosed()) { socket.destroy(); return; }
          stream = await link.openStream('vm.login', port);
        } catch {
          socket.destroy();
          return;
        }
        if (stopping || socket.destroyed) { stream.destroy(); return; }
        streams.add(stream);
        stream.once('close', () => {
          streams.delete(stream);
          socket.destroy();
        });
        stream.on('error', () => socket.destroy());
        socket.once('close', () => stream.destroy());
        socket.pipe(stream).pipe(socket);
      })();
    });
    const closeAll = async () => {
      stopping = true;
      loginLease?.release();
      const closed = server.listening
        ? new Promise<void>((resolve) => server.close(() => resolve())) : undefined;
      for (const stream of [...streams]) stream.destroy();
      streams.clear();
      for (const socket of [...sockets]) socket.destroy();
      sockets.clear();
      await closed;
    };
    try {
      await new Promise<void>((resolve, reject) => {
        const fail = (err: Error) => reject(err);
        server.once('error', fail);
        server.listen({ host: '127.0.0.1', port }, () => {
          server.off('error', fail);
          resolve();
        });
      });
    } catch (e) {
      await closeAll();
      if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') {
        throw fault('CONFLICT', '本机登录回调端口已被占用', { cause: e });
      }
      throw asFault(e);
    }
    const key = accountKey(ref);
    if (this.sites.get(key)?.closing || linkClosed()) {
      await closeAll();
      throw blocked();
    }
    try { this.check(ref, target); }
    catch (e) { await closeAll(); throw e; }
    let entry: { ref: AccountRef; stop: () => Promise<void> } | undefined;
    let closing: Promise<void> | undefined;
    const stop = () => {
      if (closing) return closing;
      if (entry) this.logins.delete(entry);
      return closing = closeAll();
    };
    server.on('error', () => { void stop(); });
    entry = { ref, stop };
    this.logins.add(entry);
    return stop;
  }
}
