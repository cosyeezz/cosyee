import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ProxySettings } from '@cosyee/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { pickAsset, type KernelInstall } from './install.js';
import { KernelManager } from './manager.js';
import * as processHelpers from './process.js';
import { freePorts, kernelArgs, kernelEnv, type KernelLaunch, KernelProcess } from './process.js';
import { FileSecretBackend, SubscriptionSecrets, VAULT_TYPE_PROXY_SUB } from './secrets.js';
import type { KernelKind } from '../../egress/subscription.js';

vi.mock('../../cli/process.js', () => ({ killTree: vi.fn(), killTreeSync: vi.fn() }));

type KernelSettings = ProxySettings['kernel'];

const UUID = '11111111-2222-3333-4444-555555555555';
const VLESS = (name: string, host: string) => `vless://${UUID}@${host}:443?encryption=none&security=tls&sni=${host}&type=ws&path=%2Fws#${encodeURIComponent(name)}`;
// 跳过证书校验：Xray 26 不支持，只能走 mihomo
const TROJAN_INSECURE = 'trojan://pw@tr.example.com:443?sni=tr.example.com&allowInsecure=1#TR';

const tmpDirs: string[] = [];
function tmpFile(name: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-kernel-'));
  tmpDirs.push(d);
  return path.join(d, name);
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

class FakeInstall {
  isInstalled = true;
  installs = 0;
  constructor(readonly kind: KernelKind) {}
  installed() {
    return this.isInstalled;
  }
  binPath() {
    return `/bin/${this.kind}`;
  }
  status() {
    return { version: 'v1', latest: 'v1', checkedAt: null, checkError: null, installed: this.isInstalled, installing: false, error: null };
  }
  async install() {
    this.installs++;
    this.isInstalled = true;
  }
}

class FakeProc {
  launches: KernelLaunch[] = [];
  running = false;
  get ready() {
    return this.running;
  }
  readyPorts() {
    return this.ready ? this.launches.at(-1)?.ports : null;
  }
  failWith: string | null = null;
  constructor(readonly kind: KernelKind) {}
  state() {
    return { running: this.running, pid: this.running ? 4242 : null };
  }
  pid() {
    return this.running ? 4242 : null;
  }
  async start(l: KernelLaunch) {
    if (this.failWith) throw new Error(this.failWith);
    const last = this.launches.at(-1);
    if (this.running && last?.config === l.config) return;
    this.launches.push(l);
    this.running = true;
  }
  async shutdown() {
    this.running = false;
  }
  killSync() {
    this.running = false;
  }
}

function setup(opts: { bodies?: Record<string, string>; active?: boolean; installed?: boolean } = {}) {
  let kernel: KernelSettings = { selected: null, subscriptions: [] };
  const installs = { mihomo: new FakeInstall('mihomo'), xray: new FakeInstall('xray') };
  if (opts.installed === false) installs.mihomo.isInstalled = installs.xray.isInstalled = false;
  const procs = { mihomo: new FakeProc('mihomo'), xray: new FakeProc('xray') };
  const secrets = new SubscriptionSecrets(new FileSecretBackend(tmpFile('subs.json')));
  const onChange = vi.fn();
  const fetched: string[] = [];
  const m = new KernelManager({
    getKernel: () => kernel,
    setKernel: (k) => {
      kernel = k;
    },
    active: () => opts.active ?? true,
    secrets,
    bootstrap: () => ({ readSystemProxy: async () => null }),
    onChange,
    installs: installs as unknown as Record<KernelKind, KernelInstall>,
    procs: procs as unknown as Record<KernelKind, KernelProcess>,
    fetchSub: async (_f, url) => {
      fetched.push(url);
      const body = opts.bodies?.[url];
      if (body === undefined) throw new Error('HTTP 404');
      return { body, name: 'Airport' };
    },
    delayProbe: async (port) => (port % 2 ? 120 : Promise.reject(new Error('timeout'))),
  });
  return { m, installs, procs, secrets, onChange, fetched, kernel: () => kernel };
}

function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    exitCode: null as number | null, signalCode: null,
    kill() {
      child.exitCode = 0;
      child.emit('close', 0, null);
    },
  });
  return child;
}

describe('KernelManager', () => {
  it('Xray 首次探测时退出，退避重启后恢复选中节点入口', async () => {
    const { m } = setup();
    const children: ReturnType<typeof fakeChild>[] = [];
    const spawnFn = () => {
      const child = fakeChild();
      children.push(child);
      return child;
    };
    const dir = tmpFile('run');
    m.procs.xray = new KernelProcess('xray', {
      runDir: () => dir, spawnFn: spawnFn as unknown as typeof spawn,
      probe: async () => {
        if (children.length === 1) {
          children[0]!.exitCode = 1;
          children[0]!.emit('close', 1, null);
        }
        return true;
      },
    });
    vi.useFakeTimers();
    try {
      await m.addSubscription({ content: VLESS('HK', 'hk.example.com') });
      expect(m.selectedReady()).toBe(false);
      expect(m.upstream().upstream).toBeNull();
      await vi.advanceTimersByTimeAsync(1100);
      expect(children).toHaveLength(2);
      expect(m.selectedReady()).toBe(true);
      expect(m.upstream().upstream?.port).toBeGreaterThan(0);
    } finally {
      await m.stop();
      vi.useRealTimers();
    }
  });

  it('旧 mihomo 探测完成时不能发布下一轮尚未就绪的端口', async () => {
    const { m } = setup();
    const dir = tmpFile('run');
    const spawnFn = vi.fn(fakeChild);
    let releaseOld!: () => void;
    let releaseNew!: () => void;
    const oldProbe = new Promise<void>(resolve => { releaseOld = resolve; });
    const newProbe = new Promise<void>(resolve => { releaseNew = resolve; });
    const published: Array<{ ready: boolean; port?: number; local?: number | null }> = [];
    const proc = new KernelProcess('mihomo', {
      runDir: () => dir, spawnFn: spawnFn as unknown as typeof spawn,
      probe: async () => {
        await (spawnFn.mock.calls.length === 1 ? oldProbe : newProbe);
        return true;
      },
      onReady: () => published.push({
        ready: m.selectedReady(), port: m.upstream().upstream?.port,
        local: m.view().nodes.find(n => n.server === 'new.example.com')?.localPort,
      }),
    });
    m.procs.mihomo = proc;
    const start = vi.spyOn(proc, 'start');
    try {
      await m.addSubscription({ content: VLESS('HK', 'hk.example.com') });
      await m.addSubscription({ content: TROJAN_INSECURE });
      await vi.waitFor(() => expect(spawnFn).toHaveBeenCalledOnce());
      await m.addSubscription({ kind: 'mihomo', content: VLESS('JP', 'new.example.com') });
      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(2));
      await m.select(m.view().nodes.find(n => n.server === 'new.example.com')!.id);
      releaseOld();
      await vi.waitFor(() => expect(spawnFn).toHaveBeenCalledTimes(2));
      expect(published).toEqual([{ ready: false, port: undefined, local: null }]);
      expect(m.upstream().upstream).toBeNull();
      releaseNew();
      await start.mock.results[1]!.value;
      const port = m.upstream().upstream?.port;
      expect(port).toBeGreaterThan(0);
      expect(published[1]).toEqual({ ready: true, port, local: port });
    } finally {
      releaseOld();
      releaseNew();
      await m.stop();
    }
  });

  it('后台 mihomo 探测期间相同配置只启动一次，节点变化后重新启动', async () => {
    const { m } = setup();
    const spawnFn = vi.fn(fakeChild);
    let release!: (ready: boolean) => void;
    const blocked = new Promise<boolean>(resolve => { release = resolve; });
    const dir = tmpFile('run');
    m.procs.mihomo = new KernelProcess('mihomo', {
      runDir: () => dir, spawnFn: spawnFn as unknown as typeof spawn, probe: () => blocked,
    });
    try {
      await m.addSubscription({ content: VLESS('HK', 'hk.example.com') });
      await m.addSubscription({ content: TROJAN_INSECURE });
      await vi.waitFor(() => expect(spawnFn).toHaveBeenCalledOnce());
      await m.apply();
      release(true);
      await vi.waitFor(() => expect(m.view().nodes.every(n => n.localPort)).toBe(true));
      expect(spawnFn).toHaveBeenCalledOnce();
      await m.addSubscription({ kind: 'mihomo', content: VLESS('JP', 'jp.example.com') });
      await vi.waitFor(() => expect(spawnFn).toHaveBeenCalledTimes(2));
    } finally {
      release(true);
      await m.stop();
    }
  });

  it.each([false, true])('选中 Xray 时先发布入口，后台 mihomo 完成前停止=%s', async stop => {
    const { m, procs, onChange } = setup();
    await m.addSubscription({ content: VLESS('HK', 'hk.example.com') });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const start = vi.spyOn(procs.mihomo, 'start').mockImplementation(async launch => {
      await blocked;
      if (!stop) await FakeProc.prototype.start.call(procs.mihomo, launch);
    });
    try {
      await m.addSubscription({ content: TROJAN_INSECURE });
      expect(m.upstream().upstream?.port).toBe(procs.xray.launches[0]!.ports[0]);
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
      expect(m.view().nodes.filter(n => n.localPort)).toHaveLength(1);
      if (stop) await m.stop();
      onChange.mockClear();
      release();
      await start.mock.results[0]!.value;
      await Promise.resolve();
      expect(m['ports'].xray.size + m['ports'].mihomo.size).toBe(stop ? 0 : 2);
      expect(m['ports'].xray.size).toBe(stop ? 0 : 1);
      expect(onChange).toHaveBeenCalledTimes(stop ? 0 : 1);
    } finally {
      release();
      await m.stop();
    }
  });

  it('keeps both launch errors when the background kernel also fails', async () => {
    const { m, procs } = setup();
    procs.xray.failWith = 'xray failed';
    procs.mihomo.failWith = 'mihomo failed';
    await m.addSubscription({ content: VLESS('HK', 'hk.example.com') });
    await m.addSubscription({ content: TROJAN_INSECURE });
    await vi.waitFor(() => expect(m.kernelStates().map(k => k.error)).toEqual(['mihomo failed', 'xray failed']));
    expect(m.upstream()).toEqual({ upstream: null, error: 'xray failed' });
    await m.stop();
  });

  it('imports a share-link subscription via xray, selects first node and exposes its port as upstream', async () => {
    const t = setup({ bodies: { 'https://sub.example.com/a': [VLESS('HK', 'hk.example.com'), VLESS('JP', 'jp.example.com')].join('\n') } });
    await expect(t.m.addSubscription({ url: 'https://sub.example.com/a' })).rejects.toThrow('没有可用');
    const meta = await t.m.addSubscription({ allowDirect: true, url: 'https://sub.example.com/a' });
    expect(meta).toMatchObject({ name: 'Airport', kind: 'auto' });
    const v = t.m.view();
    expect(v.subscriptions[0]).toMatchObject({ detected: 'xray', effective: 'xray', source: 'url', host: 'sub.example.com', nodeCount: 2, fetchedVia: '直连' });
    expect(v.nodes.map((n) => n.name)).toEqual(['HK', 'JP']);
    expect(v.selected).toBe(v.nodes[0]!.id);
    expect(v.storage).toBe('file');
    expect(t.procs.xray.launches).toHaveLength(1);
    expect(t.procs.mihomo.launches).toHaveLength(0);
    const ports = t.procs.xray.launches[0]!.ports;
    expect(ports).toHaveLength(2);
    expect(t.m.upstream()).toEqual({ upstream: { kind: 'http', host: '127.0.0.1', port: ports[0] } });
    await t.m.select(v.nodes[1]!.id);
    expect(t.m.upstream().upstream?.port).toBe(ports[1]);
    // 切节点不重启内核
    expect(t.procs.xray.launches).toHaveLength(1);
    // 敏感数据只进存储，不进设置
    expect(JSON.stringify(t.kernel())).not.toContain(UUID);
    expect(t.secrets.get(meta.id)?.url).toBe('https://sub.example.com/a');
  });

  it('routes a list with an insecure node to mihomo and lets the user override kind', async () => {
    const t = setup();
    const meta = await t.m.addSubscription({ content: [VLESS('HK', 'hk.example.com'), TROJAN_INSECURE].join('\n') });
    expect(t.m.view().subscriptions[0]).toMatchObject({ detected: 'mihomo', source: 'inline', host: null, name: '粘贴的订阅' });
    expect(t.procs.mihomo.launches).toHaveLength(1);
    await t.m.patchSubscription(meta.id, { kind: 'xray' });
    const v = t.m.view();
    // 强制 xray：不支持的节点 kernel=null，仍列出但不能选
    expect(v.nodes.find((n) => n.name === 'TR')!.kernel).toBeNull();
    expect(t.procs.mihomo.running).toBe(false);
    expect(t.procs.xray.launches.at(-1)!.ports).toHaveLength(1);
    await expect(t.m.select(v.nodes.find((n) => n.name === 'TR')!.id)).rejects.toThrow('不被');
  });

  it.each(['xray', 'mihomo'] as const)('isolates ports while migrating from %s', async from => {
    const to = from === 'xray' ? 'mihomo' : 'xray';
    const t = setup();
    const allocate = vi.spyOn(processHelpers, 'freePorts')
      .mockResolvedValueOnce([11000]).mockResolvedValueOnce([11003]).mockResolvedValue([11001, 11002]);
    const a = await t.m.addSubscription({ content: VLESS('A', 'a.example.com'), kind: from });
    await t.m.addSubscription({ content: VLESS('B', 'b.example.com'), kind: to });
    await vi.waitFor(() => expect(t.procs[to].ready).toBe(true));
    const id = t.kernel().selected!;
    const old = t.m.upstream().upstream!.port;
    const probe = vi.fn(async () => 10);
    t.m['deps'].delayProbe = probe;
    let published = t.m.upstream().upstream;
    t.onChange.mockImplementation(() => { published = t.m.upstream().upstream; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const target = t.procs[to];
    const start = target.start.bind(target);
    const launch = vi.spyOn(target, 'start').mockImplementation(async l => {
      await gate;
      await start(l);
    });
    const shutdown = t.procs[from].shutdown.bind(t.procs[from]);
    const stop = vi.spyOn(t.procs[from], 'shutdown').mockImplementation(async () => {
      await gate;
      await shutdown();
    });
    const pending = t.m.patchSubscription(a.id, { kind: to });
    try {
      await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
      expect(stop).not.toHaveBeenCalled();
      expect(target.ready).toBe(true); // 仍只有 B 的入站
      expect(t.m.selectedReady()).toBe(false);
      expect(t.m.upstream().upstream).toBeNull();
      expect(published).toBeNull();
      expect(t.m.view().nodes[0]?.localPort).toBeNull();
      await t.m.testDelays([id]);
      expect(probe).not.toHaveBeenCalled();
    } finally {
      release();
      await pending;
      allocate.mockRestore();
    }
    expect(stop).toHaveBeenCalledOnce();
    expect(launch.mock.calls[0]![0].ports).not.toContain(old);
    expect(t.m.upstream().upstream?.port).toBe(11001);
    expect(published?.port).toBe(11001);
    expect(t.m.selectedReady()).toBe(true);
    await t.m.select(t.m.view().nodes[1]!.id);
    expect(t.m.upstream().upstream?.port).toBe(11002);
    expect(launch).toHaveBeenCalledOnce();
  });

  it('hides live but unready ports from routing, views and delay probes', async () => {
    const t = setup();
    await t.m.addSubscription({ content: VLESS('HK', 'hk.example.com') });
    vi.spyOn(t.procs.xray, 'ready', 'get').mockReturnValue(false);
    expect(t.m.selectedReady()).toBe(false);
    expect(t.m.upstream()).toEqual({ upstream: null, error: 'xray 内核未就绪' });
    await t.m.testDelays();
    expect(t.m.view().nodes[0]).toMatchObject({ localPort: null, delayMs: null });
    expect(t.m.view().nodes[0]?.testedAt).toBeUndefined();
    expect(t.m.pids()).toEqual([4242]);
  });

  it.each([false, true])('checks kernel mode after installation (active=%s)', async active => {
    const opts = { active: true };
    const t = setup(opts);
    await t.m.addSubscription({ content: TROJAN_INSECURE });
    t.installs.xray.isInstalled = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const install = vi.spyOn(t.installs.xray, 'install').mockImplementation(async () => {
      await gate;
      t.installs.xray.isInstalled = true;
    });
    const start = vi.spyOn(t.procs.xray, 'start');
    const pending = t.m.addSubscription({ content: VLESS('HK', 'hk.example.com') });
    await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
    opts.active = active;
    const reapplied = !active ? t.m.apply() : undefined;
    release();
    await pending;
    await reapplied;
    if (active) await vi.waitFor(() => expect(t.procs.xray.ready).toBe(true));
    expect(start).toHaveBeenCalledTimes(active ? 1 : 0);
    expect(t.procs.mihomo.running).toBe(active);
    expect(t.procs.xray.ready).toBe(active);
    expect(t.m.view().nodes[1]?.localPort).toBe(active ? t.procs.xray.launches[0]!.ports[0] : null);
  });

  it('does not resume an apply after stop during installation', async () => {
    const t = setup({ installed: false });
    vi.spyOn(t.installs.xray, 'install').mockImplementation(async () => {
      await t.m.stop();
    });
    await t.m.addSubscription({ content: VLESS('HK', 'hk.example.com') });
    expect(t.procs.xray.launches).toHaveLength(0);
  });

  it('auto-installs a missing kernel, and reports kernel errors through upstream()', async () => {
    const t = setup({ installed: false });
    await t.m.addSubscription({ content: VLESS('HK', 'hk.example.com') });
    expect(t.installs.xray.installs).toBe(1);
    expect(t.m.upstream().upstream).not.toBeNull();
    t.procs.xray.running = false;
    t.procs.xray.failWith = 'bind failed';
    await t.m.apply();
    expect(t.m.upstream()).toMatchObject({ upstream: null, error: 'bind failed' });
    expect(t.m.view().kernels.find((k) => k.kind === 'xray')).toMatchObject({ running: false, error: 'bind failed' });
  });

  it('stops kernels when not in kernel mode and keeps nodes listed', async () => {
    const t = setup({ active: false });
    await t.m.addSubscription({ content: VLESS('HK', 'hk.example.com') });
    expect(t.procs.xray.launches).toHaveLength(0);
    expect(t.m.view().nodes).toHaveLength(1);
    expect(t.m.upstream().upstream).toBeNull();
  });

  it.each(['add', 'update', 'scheduled'])('discards a late %s fetch after stop', async mode => {
    const url = 'https://s.example.com/x';
    const body = VLESS('HK', 'hk.example.com');
    const t = setup({ bodies: { [url]: body } });
    const meta = await t.m.addSubscription({ url, allowDirect: true });
    if (mode === 'scheduled') {
      await t.m.addSubscription({ url, allowDirect: true });
      for (const sub of t.kernel().subscriptions) sub.updatedAt = 0;
      t.m['deps'].bootstrap = () => ({ gatewayPort: 10001, readSystemProxy: async () => null });
    }
    const launches = t.procs.xray.launches.length;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const fetch = vi.fn(async () => {
      await gate;
      return { body: VLESS('JP', 'jp.example.com') };
    });
    t.m['deps'].fetchSub = fetch;
    const pending = mode === 'add' ? t.m.addSubscription({ url, allowDirect: true })
      : mode === 'scheduled' ? t.m['refreshDue']() : t.m.updateSubscription(meta.id, false, true);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    await t.m.stop();
    // 恢复后旧请求也不能写入或触发新一轮 apply。
    if (mode === 'add' || mode === 'scheduled') t.m.resume();
    release();
    if (mode === 'scheduled') await pending;
    else await expect(pending).rejects.toThrow('已取消');
    expect(t.procs.xray.launches).toHaveLength(launches);
    expect(t.m.pids()).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(t.secrets.get(meta.id)?.body).toBe(body);
    expect(t.m.view().nodes.map(n => n.name)).toEqual(mode === 'scheduled' ? ['HK', 'HK'] : ['HK']);
  });

  it('blocks delayed apply until the manager is explicitly resumed', async () => {
    const t = setup();
    await t.m.addSubscription({ content: VLESS('HK', 'hk.example.com') });
    await t.m.stop();
    await t.m.apply();
    expect(t.m.pids()).toEqual([]);
    t.m.resume();
    await t.m.apply();
    expect(t.m.pids()).toEqual([4242]);
  });

  it.each([false, true])('rechecks replacement after the old child closes (active=%s)', async active => {
    const opts = { active: true };
    const t = setup(opts);
    let stopping!: () => void;
    const waiting = new Promise<void>(resolve => { stopping = resolve; });
    const old = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: stopping });
    const next = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: (): void => { next.emit('close', 0, null); } });
    const spawnFn = vi.fn(() => next).mockReturnValueOnce(old);
    const onReady = vi.fn(() => t.m.upstream().upstream?.port);
    t.m.procs.xray = new KernelProcess('xray', {
      runDir: os.tmpdir, spawnFn: spawnFn as unknown as typeof spawn, probe: async () => true, onReady,
    });
    await t.m.addSubscription({ content: VLESS('HK', 'hk.example.com') });
    const replacing = t.m.addSubscription({ content: VLESS('JP', 'jp.example.com') });
    await waiting;
    expect(t.m.upstream().upstream).toBeNull();
    spawnFn.mockClear();
    onReady.mockClear();
    opts.active = active;
    const off = active ? undefined : t.m.apply();
    old.emit('close', 0, null);
    await Promise.all([replacing, off]);
    expect({ starts: spawnFn.mock.calls.length, ready: onReady.mock.calls.length }).toEqual(
      active ? { starts: 1, ready: 1 } : { starts: 0, ready: 0 },
    );
    if (active) {
      expect(onReady).toHaveReturnedWith(expect.any(Number));
      expect(t.m.upstream().upstream?.port).toBe(onReady.mock.results[0]!.value);
    } else {
      expect(t.m.upstream().upstream).toBeNull();
      expect(t.m.view().nodes.every(n => n.localPort === null)).toBe(true);
    }
    await t.m.stop();
  });

  it('drops the shutdown timeout from the view on late close after leaving kernel mode', async () => {
    const opts = { active: true };
    const t = setup(opts);
    const child = Object.assign(new EventEmitter(), { pid: 801, exitCode: null, signalCode: null });
    t.m.procs.xray = new KernelProcess('xray', {
      runDir: os.tmpdir, spawnFn: (() => child) as unknown as typeof spawn, probe: async () => true,
    });
    await t.m.addSubscription({ content: VLESS('HK', 'hk.example.com') });
    vi.useFakeTimers();
    try {
      opts.active = false;
      const stopping = t.m.apply();
      await vi.advanceTimersByTimeAsync(3000);
      await stopping;
      const state = () => t.m.view().kernels.find(k => k.kind === 'xray')!;
      expect(state()).toMatchObject({ pid: 801, error: expect.stringContaining('pid=801 仍在运行') });
      child.emit('close', 0, null);
      expect(state()).toMatchObject({ running: false, pid: null });
      expect(state().error).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects bad input and keeps the old nodes when an update fails', async () => {
    const t = setup({ bodies: { 'https://s.example.com/x': VLESS('HK', 'hk.example.com') } });
    await expect(t.m.addSubscription({})).rejects.toThrow('订阅链接');
    await expect(t.m.addSubscription({ url: 'ftp://x' })).rejects.toThrow('http');
    await expect(t.m.addSubscription({ content: 'garbage' })).rejects.toThrow('没有解析出可用节点');
    const meta = await t.m.addSubscription({ allowDirect: true, url: 'https://s.example.com/x', name: '我的' });
    expect(meta.name).toBe('我的');
    t.m['deps'].fetchSub = async () => {
      throw new Error('HTTP 500');
    };
    await expect(t.m.updateSubscription(meta.id, false, true)).rejects.toThrow('HTTP 500');
    const v = t.m.view();
    expect(v.subscriptions[0]!.nodeCount).toBe(1);
    expect(v.subscriptions[0]!.lastError).toContain('HTTP 500');
    const inline = await t.m.addSubscription({ content: VLESS('JP', 'jp.example.com') });
    await expect(t.m.updateSubscription(inline.id)).rejects.toThrow('粘贴');
  });

  it('removes a subscription, its secret and reselects', async () => {
    const t = setup();
    const a = await t.m.addSubscription({ content: VLESS('HK', 'hk.example.com') });
    await t.m.addSubscription({ content: VLESS('JP', 'jp.example.com') });
    await t.m.removeSubscription(a.id);
    expect(t.secrets.get(a.id)).toBeNull();
    const v = t.m.view();
    expect(v.nodes.map((n) => n.name)).toEqual(['JP']);
    expect(v.selected).toBe(v.nodes[0]!.id);
  });

  it('records delay results and failures per node', async () => {
    const t = setup();
    await t.m.addSubscription({ content: [VLESS('A', 'a.example.com'), VLESS('B', 'b.example.com'), VLESS('C', 'c.example.com')].join('\n') });
    await t.m.testDelays();
    for (const n of t.m.view().nodes) {
      if (n.localPort! % 2) expect(n.delayMs).toBe(120);
      else expect(n).toMatchObject({ delayMs: null, delayError: '超时' });
    }
  });

  it('reloads parsed nodes from secrets after restart', async () => {
    const t = setup();
    await t.m.addSubscription({ content: VLESS('HK', 'hk.example.com') });
    const ids = t.m.view().nodes.map((n) => n.id);
    t.m.load();
    expect(t.m.view().nodes.map((n) => n.id)).toEqual(ids);
  });
});

describe('SubscriptionSecrets', () => {
  function fakeVault(enabled: boolean) {
    const items = new Map<string, { types: string[]; params: Record<string, unknown>; secrets: Record<string, string | null> }>();
    let hook: (() => void) | null = null;
    const v = {
      enabled,
      isEnabled: () => v.enabled,
      onEnabled: (fn: () => void) => {
        hook = fn;
        if (v.enabled) fn();
        return () => undefined;
      },
      fire: () => {
        v.enabled = true;
        hook?.();
      },
      getItem: (id: string) => (items.has(id) ? { id, types: items.get(id)!.types } : null),
      putItem: (id: string, patch: { t: Record<string, number>; p: Record<string, unknown> }, opts: { secrets: Record<string, string | null> }) => {
        items.set(id, { types: Object.keys(patch.t), params: patch.p, secrets: opts.secrets });
        return { id };
      },
      deleteItem: (id: string) => items.delete(id),
      listItems: (q: { type: string }) => [...items.values()].filter((i) => i.types.includes(q.type)).map((i) => ({ params: i.params })),
      revealParam: (id: string, key: string) => items.get(id)?.secrets[key] ?? null,
      items,
    };
    return v;
  }

  it('stores in a 0600 file until vault is enabled, then migrates and deletes the file', () => {
    const file = tmpFile('subs.json');
    const s = new SubscriptionSecrets(new FileSecretBackend(file));
    s.put('a', 'A', { url: 'https://x/a', body: 'B' });
    expect(fs.existsSync(file)).toBe(true);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const vault = fakeVault(false);
    const switched = vi.fn();
    s.attachVault(vault as never, switched);
    expect(s.kind).toBe('file');
    vault.fire();
    expect(s.kind).toBe('vault');
    expect(switched).toHaveBeenCalledOnce();
    expect(fs.existsSync(file)).toBe(false);
    expect(vault.items.get('proxy-sub-a')!.types).toEqual([VAULT_TYPE_PROXY_SUB]);
    expect(s.get('a')).toEqual({ url: 'https://x/a', body: 'B' });
    s.delete('a');
    expect(s.get('a')).toBeNull();
  });

  it('uses vault right away when it is already enabled', () => {
    const s = new SubscriptionSecrets(new FileSecretBackend(tmpFile('subs.json')));
    s.attachVault(fakeVault(true) as never);
    expect(s.kind).toBe('vault');
    s.put('b', 'B', { body: 'x' });
    expect(s.get('b')).toEqual({ body: 'x' });
  });
});

describe('kernel process helpers', () => {
  it('strips proxy env vars so the kernel cannot loop back into the gateway', () => {
    const env = kernelEnv({ PATH: '/bin', HTTP_PROXY: 'x', https_proxy: 'y', ALL_PROXY: 'z', NO_PROXY: 'n', CLASH_CONFIG_STRING: 'c', HOME: '/h' });
    expect(env).toEqual({ PATH: '/bin', HOME: '/h' });
  });

  it('builds args without writing config to disk', () => {
    expect(kernelArgs('mihomo', '/run')).toEqual(['-d', '/run']);
    expect(kernelArgs('xray', '/run')).toEqual(['run', '-format', 'json', '-c', 'stdin:']);
  });

  it('allocates distinct free ports', async () => {
    const ports = await freePorts(5);
    expect(new Set(ports).size).toBe(5);
    for (const p of ports) expect(p).toBeGreaterThan(0);
  });
});

describe('pickAsset', () => {
  const mihomo = ['mihomo-windows-amd64-v1.19.35.zip', 'mihomo-windows-amd64-compatible-v1.19.35.zip', 'mihomo-linux-amd64-v1.19.35.gz', 'mihomo-linux-arm64-v1.19.35.gz', 'mihomo-darwin-arm64-v1.19.35.gz', 'mihomo-linux-amd64-v1.19.35.deb'];
  const xray = ['Xray-windows-64.zip', 'Xray-linux-64.zip', 'Xray-linux-arm64-v8a.zip', 'Xray-macos-arm64-v8a.zip', 'Xray-windows-64.zip.dgst'];
  it('prefers compatible amd64 builds for mihomo', () => {
    expect(pickAsset('mihomo', mihomo, 'win32', 'x64')).toBe('mihomo-windows-amd64-compatible-v1.19.35.zip');
    expect(pickAsset('mihomo', mihomo, 'linux', 'x64')).toBe('mihomo-linux-amd64-v1.19.35.gz');
    expect(pickAsset('mihomo', mihomo, 'darwin', 'arm64')).toBe('mihomo-darwin-arm64-v1.19.35.gz');
    expect(pickAsset('mihomo', mihomo, 'freebsd', 'x64')).toBeNull();
  });
  it('maps xray platform names', () => {
    expect(pickAsset('xray', xray, 'win32', 'x64')).toBe('Xray-windows-64.zip');
    expect(pickAsset('xray', xray, 'linux', 'arm64')).toBe('Xray-linux-arm64-v8a.zip');
    expect(pickAsset('xray', xray, 'darwin', 'arm64')).toBe('Xray-macos-arm64-v8a.zip');
    expect(pickAsset('xray', xray, 'darwin', 'x64')).toBeNull();
  });
});
