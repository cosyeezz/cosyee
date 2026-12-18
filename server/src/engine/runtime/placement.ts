import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccountRef } from '@cosyee/shared';
import {
  fault, type AccountGate, type DriverContext, type DriverSpawnOptions, type EgressBindings, type EngineAdapter, type EngineLog,
  type HostServices, type Placement, type PlacementTarget, type SandboxHandle, type SandboxMount,
} from '../contract.js';
import { accountKey, asFault } from './common.js';
import { connectSandbox, type SandboxClient, type SandboxOptions } from './sandbox.js';
import { forwardFetch, forwardSpawn } from './forward.js';
import { RuntimeGate } from './gate.js';

export interface PlacementOptions {
  bindings: EgressBindings;
  sandbox?: SandboxOptions;
  machine?: string;
  workRoot?: string;
  log?: EngineLog;
  spawn?: DriverContext['spawn'];
  fetch?: typeof globalThis.fetch;
}

type Site = Awaited<ReturnType<Placement['driver']>> & {
  dispose(): Promise<void>;
  handle?: SandboxHandle;
  client?: SandboxClient;
};

function blocked(cause?: unknown) {
  return fault('EGRESS_BLOCKED', '沙箱或网络出口不可用', { cause });
}

function same(a: PlacementTarget, b: PlacementTarget) {
  return a.mode === 'host' ? b.mode === 'host' : b.mode === 'vm' && a.namespaceId === b.namespaceId;
}

interface Cached {
  ref: AccountRef;
  target: PlacementTarget;
  ready: Promise<Site>;
  closing?: Promise<void>;
}

export class RuntimePlacement implements Placement {
  private readonly sites = new Map<string, Cached>();
  private readonly transfers = new Set<{ type: string; stop(): Promise<void> }>();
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

  resolve(ref: AccountRef) {
    const namespaceId = this.options.bindings.namespaceOf(ref);
    return namespaceId === null ? { mode: 'host' as const } : { mode: 'vm' as const, namespaceId };
  }

  egress(ref: AccountRef) { return this.options.bindings.info(ref); }

  check(ref: AccountRef, expected?: PlacementTarget) {
    const info = this.egress(ref);
    const target = this.resolve(ref);
    if ((this.options.machine !== undefined && ref.machine !== this.options.machine)
        || (expected && !same(target, expected))
        || (target.mode === 'vm' ? !this.options.sandbox || !target.namespaceId || info.mode !== 'proxy'
          : info.mode !== 'direct')
        || info.state !== 'ok') {
      throw fault('EGRESS_BLOCKED', info.reason ?? '出口尚未放行');
    }
    return target;
  }

  async prepare(ref: AccountRef) {
    const target = this.resolve(ref);
    const info = this.egress(ref);
    if (target.mode === 'vm' && target.namespaceId && info.mode === 'proxy' && info.state === 'idle'
        && (!this.options.machine || ref.machine === this.options.machine) && this.options.sandbox?.network) {
      try { await this.options.sandbox.network.ensure(target.namespaceId); }
      catch (e) { throw blocked(e); }
    }
    return this.check(ref, target);
  }

  onChange(cb: Parameters<Placement['onChange']>[0]) {
    return this.options.bindings.onChange((refs) => {
      for (const account of refs) cb({ account, target: this.resolve(account), egress: this.egress(account) });
    });
  }

  private async create(ref: AccountRef, target: PlacementTarget): Promise<Site> {
    const adapter = this.adapter(ref.type);
    const site = await adapter.site(ref.accountId, target.mode === 'host' ? 'host' : 'sandbox');
    const account = { accountId: ref.accountId, home: site.home, env: site.env, unset: site.unset };
    if (target.mode === 'vm') {
      const sandbox = this.options.sandbox!;
      const install = await adapter.guestInstall();
      const key = createHash('sha256').update(JSON.stringify([target.namespaceId, accountKey(ref)])).digest('hex');
      this.check(ref, target);
      let handle: SandboxHandle | undefined;
      try {
        handle = await sandbox.host.open({ key, namespaceId: target.namespaceId, type: ref.type, site });
        this.check(ref, target);
        const client = await (sandbox.connect ?? connectSandbox)(handle.link, this.services(ref), ref, install);
        const { driver } = client;
        return { account, driver, handle, client, paths: sandbox.paths, dispose: async () => {
          try {
            try { await driver.release(ref.accountId); }
            finally { await driver.dispose(); }
          } finally { await handle!.close(); }
        } };
      } catch (e) {
        await handle?.close();
        throw blocked(e);
      }
    }
    const workDir = await mkdtemp(join(this.options.workRoot ?? tmpdir(), 'engine-driver-'));
    const clean = () => rm(workDir, { force: true, recursive: true });
    try {
      this.check(ref, target);
      const driver = await adapter.createDriver({
        platform: process.platform, machine: ref.machine, workDir, host: this.services(ref),
        spawn: (command, args, o) => {
          this.check(ref, target);
          if (!this.options.spawn) throw fault('UNSUPPORTED', '未提供进程启动器');
          return this.options.spawn(command, args, o);
        },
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

  private async site(ref: AccountRef, target: PlacementTarget) {
    this.check(ref, target);
    const key = accountKey(ref);
    let item = this.sites.get(key);
    if (item?.closing || (item && !same(item.target, target))) throw blocked();
    if (!item) {
      item = { ref, target, ready: this.create(ref, target) };
      this.sites.set(key, item);
      item.ready.catch(() => { if (this.sites.get(key) === item) this.sites.delete(key); });
    }
    const result = await item.ready;
    this.check(ref, target);
    if (item.closing) throw blocked();
    if (result.handle?.link.state === 'closed') {
      await this.releaseAccount(ref);
      throw blocked();
    }
    return result;
  }

  async driver(ref: AccountRef) {
    const { driver, account, paths } = await this.site(ref, await this.prepare(ref));
    return { driver, account, paths };
  }

  async releaseAccount(ref: AccountRef) {
    const key = accountKey(ref);
    const item = this.sites.get(key);
    if (!item) return;
    return item.closing ??= item.ready.then((s) => s.dispose()).then(() => {
      if (this.sites.get(key) === item) this.sites.delete(key);
    });
  }

  async release(type: string) {
    await Promise.all([...this.transfers].filter((t) => t.type === type).map((t) => t.stop()));
    await Promise.all([...this.sites.values()].filter((item) => item.ref.type === type)
      .map((item) => this.releaseAccount(item.ref)));
  }

  async mount(ref: AccountRef, mounts: SandboxMount[], cwd?: string) {
    const target = this.check(ref);
    if (target.mode === 'host') return;
    const { handle, paths } = await this.site(ref, target);
    const extra: SandboxMount[] = [];
    if (cwd) {
      const guestCwd = paths!.toGuest(cwd);
      extra.push({ host: cwd, guest: guestCwd, mode: 'rw' });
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
      const spawn = target.mode === 'host' ? this.options.spawn : (await this.site(ref, target)).client?.spawn;
      this.check(ref, target);
      if (signal.aborted) throw fault('CANCELLED', '启动已取消');
      if (!spawn) throw target.mode === 'host' ? fault('UNSUPPORTED', '未提供进程启动器') : blocked();
      return spawn(command, args, { ...o, signal });
    });
  }
}

