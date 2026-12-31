// VmLifecycle 接线后的 7 类占用与生命周期边界验证：不漏占、不漏放。
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DIRECT_NAMESPACE_ID, type AccountRef, type EngineVmStatus } from '@cosyee/shared';
import { createRouteResolver } from '../accounts/route.js';
import {
  fault, type DriverEvent, type DriverProcess, type EgressBindings, type EngineAdapter,
  type GuestInstall, type HostServices, type VmHost,
} from '../engine/contract.js';
import { connectSandbox } from '../engine/runtime/sandbox.js';
import { starts } from '../engine/shared/startScope.js';
import { testSessionSpec } from '../engine/testing/specFixture.js';
import { RuntimePlacement } from '../engine/runtime/placement.js';
import { runAccountTest } from '../engine/host/oneshotRunner.js';
import { VmBrowserManager } from '../browser/vm/manager.js';
import { createGuestLink, FakeEgress, FakeNetwork, FakeSandboxHost, FakeVmHost } from '../browser/vm/fakes.js';
import { vmGateways } from '../egress/gateway.js';
import { NamespaceNetworks } from '../egress/network.js';
import { TopologyService } from '../egress/topology.js';
import { sandboxSpawn } from './client.js';
import { createVmLifecycle, type VmClock, type VmLifecycle } from './lifecycle.js';
import { drvfs } from './paths.js';
import { createSandboxHost } from './sandbox.js';
import { createVmHost } from './vm.js';
import { memoryLink } from './testkit.js';

function makeFakeVm(initial: EngineVmStatus = { kind: 'wsl2', state: 'stopped', version: '1' }) {
  let state: EngineVmStatus = { ...initial };
  const listeners = new Set<(s: EngineVmStatus) => void>();
  let ensureCount = 0;
  let stopCount = 0;
  let blockEnsure: { promise: Promise<void>; resolve(): void; reject(err: Error): void } | null = null;
  let failEnsure: Error | null = null;

  const set = (next: EngineVmStatus) => {
    state = { ...next };
    for (const cb of [...listeners]) cb({ ...state });
  };

  const vm: VmHost = {
    status: async () => ({ ...state }),
    ensure: async o => {
      ensureCount++;
      if (failEnsure) {
        const err = failEnsure;
        failEnsure = null;
        set({ kind: 'wsl2', state: 'fault', reason: err.message });
        throw err;
      }
      if (blockEnsure) {
        set({ kind: 'wsl2', state: 'starting', version: '1' });
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(fault('CANCELLED', '已取消'));
          o?.signal?.addEventListener('abort', onAbort, { once: true });
          blockEnsure!.promise.then(
            () => { o?.signal?.removeEventListener('abort', onAbort); resolve(); },
            err => { o?.signal?.removeEventListener('abort', onAbort); reject(err); },
          );
        });
      }
      set({ kind: 'wsl2', state: 'running', version: '1' });
    },
    exec: async () => ({ code: 0, stdout: '', stderr: '' }),
    spawn: () => { throw fault('UNSUPPORTED', 'stub'); },
    stop: async () => {
      stopCount++;
      set({ kind: 'wsl2', state: 'stopped', version: '1' });
    },
    drain: async () => {},
    paths: { toGuest: p => p, toHost: p => p },
    onState(cb) {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
  };

  return {
    vm,
    set,
    get ensureCount() { return ensureCount; },
    get stopCount() { return stopCount; },
    blockNext() {
      let resolve!: () => void;
      let reject!: (err: Error) => void;
      const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
      promise.catch(() => {});
      blockEnsure = { promise, resolve: () => { blockEnsure = null; resolve(); }, reject: (e: Error) => { blockEnsure = null; reject(e); } };
      return blockEnsure;
    },
    failNext(err: Error) { failEnsure = err; },
  };
}

const lifecycles: VmLifecycle[] = [];
const track = (lc: VmLifecycle) => { lifecycles.push(lc); return lc; };

afterEach(async () => {
  await Promise.all(lifecycles.splice(0).map(lc => lc.shutdown().catch(() => {})));
});

const dummyInstall: GuestInstall = { kind: 'npm', package: '@openai/codex', version: '1.0.0', bin: 'codex' };
const dummyRef: AccountRef = { machine: 'local', type: 'claude', accountId: 'acc-1' };
const dummyHost = {} as HostServices;

describe('VmLifecycle 7 类占用与防漏放', () => {
  it('session 与 delegate 占用：进程存活期间持有，正常退出、异常退出、启动失败、关闭、虚拟机外部退出后均归零', async () => {
    const fake = makeFakeVm();
    const lc = track(createVmLifecycle({ vm: fake.vm }));
    const pair = memoryLink();
    const starts: { id: string; kind: string }[] = [];
    let failStart = false;
    pair.b.handle('driver.init', async () => undefined);
    pair.b.handle('driver.start', async raw => {
      const { id, spec } = raw as { id: string; spec: { parent?: unknown } };
      if (failStart) throw fault('ENGINE_UNAVAILABLE', '启动失败');
      starts.push({ id, kind: spec.parent ? 'delegate' : 'session' });
      return { native: undefined };
    });
    pair.b.handle('session.close', async () => undefined);
    pair.b.handle('driver.dispose', async () => undefined);

    const { driver } = await connectSandbox(pair.a, dummyHost, dummyRef, dummyInstall, lc);
    expect(lc.activeUses()).toBe(0);

    // 1. session（同时覆盖 background 随进程存活）：启动成功持有占用，正常退出归零
    const events1: DriverEvent[] = [];
    const s1 = await driver.start({
      sessionId: 's1', account: { accountId: 'acc-1', home: '/h', env: {} }, cwd: '/w',
      resources: { revision: '1', tools: { only: [] }, skills: [], mcp: [], cosyeeTools: [] },
      systemPrompt: '', spec: testSessionSpec('claude', 'oneshot'),
    }, e => events1.push(e));
    expect(lc.activeUses()).toBe(1);
    pair.b.emit('driver.event', { id: starts[0].id, event: { kind: 'exit', data: { reason: 'closed' } } });
    await vi.waitFor(() => expect(lc.activeUses()).toBe(0));
    await s1.close();

    // 2. delegate：带 parent 启动持有占用，异常退出（crashed）归零
    const s2 = await driver.start({
      sessionId: 's2', account: { accountId: 'acc-1', home: '/h', env: {} }, cwd: '/w',
      resources: { revision: '1', tools: { only: [] }, skills: [], mcp: [], cosyeeTools: [] },
      systemPrompt: '', parent: { sessionId: 's1' }, spec: testSessionSpec('claude', 'delegate'),
    }, () => {});
    expect(lc.activeUses()).toBe(1);
    pair.b.emit('driver.event', { id: starts[1].id, event: { kind: 'exit', data: { reason: 'crashed' } } });
    await vi.waitFor(() => expect(lc.activeUses()).toBe(0));
    await s2.close();

    // 3. 启动失败：不漏放占用
    failStart = true;
    await expect(driver.start({
      sessionId: 's3', account: { accountId: 'acc-1', home: '/h', env: {} }, cwd: '/w',
      resources: { revision: '1', tools: { only: [] }, skills: [], mcp: [], cosyeeTools: [] },
      systemPrompt: '', spec: testSessionSpec('claude', 'oneshot'),
    }, () => {})).rejects.toThrow(/启动失败/);
    expect(lc.activeUses()).toBe(0);
    failStart = false;

    // 4. 主动关闭会话（预热/普通会话关闭）：占用归零
    const s4 = await driver.start({
      sessionId: 's4', account: { accountId: 'acc-1', home: '/h', env: {} }, cwd: '/w',
      resources: { revision: '1', tools: { only: [] }, skills: [], mcp: [], cosyeeTools: [] },
      systemPrompt: '', spec: testSessionSpec('claude', 'oneshot', { ephemeral: true }),
    }, () => {});
    expect(lc.activeUses()).toBe(1);
    await s4.close();
    expect(lc.activeUses()).toBe(0);

    // 5. 虚拟机外部自己退出（未调用 lifecycle.stop）：占用归零
    await driver.start({
      sessionId: 's5', account: { accountId: 'acc-1', home: '/h', env: {} }, cwd: '/w',
      resources: { revision: '1', tools: { only: [] }, skills: [], mcp: [], cosyeeTools: [] },
      systemPrompt: '', spec: testSessionSpec('claude', 'oneshot'),
    }, () => {});
    expect(lc.activeUses()).toBe(1);
    fake.set({ kind: 'wsl2', state: 'stopped', version: '1' });
    expect(lc.activeUses()).toBe(0);

    await driver.dispose();
    pair.a.close();
    pair.b.close();
  });

  it('login 占用：sandboxSpawn 与 forwardLogin 在进程/转发存活期间持有，结束后归零', async () => {
    const fake = makeFakeVm();
    const lc = track(createVmLifecycle({ vm: fake.vm }));
    const pair = memoryLink();
    let lastSpawnId = '';
    pair.b.handle('vm.spawn', async raw => {
      const { id } = raw as { id: string };
      lastSpawnId = id;
      for (const name of ['stdin', 'stdout', 'stderr']) {
        await pair.b.openStream(`vm.${id}.${name}`);
      }
      return { pid: 42 };
    });

    const spawn = sandboxSpawn(pair.a, lc);
    const proc = await spawn('claude', ['login']);
    expect(lc.activeUses()).toBe(1);
    pair.b.emit(`vm.exit.${lastSpawnId}`, { code: 0, signal: null });
    await proc.exited;
    expect(lc.activeUses()).toBe(0);

    // forwardLogin 持有 login 占用并在 stop 后归零
    const placement = new RuntimePlacement(
      {
        machine: 'local',
        route: { routeOf: () => ({ place: 'vm', via: 'node', nodeId: 'n1' }), onChange: () => () => {} },
        bindings: {
          namespaceOf: () => 'ns-1',
          info: () => ({ mode: 'proxy', label: 'ns-1', state: 'ok' }),
          onChange: () => () => {},
        },
        sandbox: {
          paths: fake.vm.paths,
          vmUse: lc,
          host: {
            open: async () => ({ link: pair.a, mount: async () => {}, close: async () => {} }),
          },
          connect: async () => ({
            driver: {
              probe: async () => ({ available: true }),
              start: async () => { throw fault('UNSUPPORTED', 'unused'); },
              models: async () => [],
              quota: async () => ({ windows: [], updatedAt: 0 }),
              inventory: async () => ({ tools: [], skills: [], mcp: [] }),
              release: async () => {},
              dispose: async () => {},
            } as never,
          }),
        },
      },
      () => ({
        type: 'claude',
        site: async () => ({ home: '/h', env: {}, mounts: [] }),
        guestInstall: async () => dummyInstall,
      } as unknown as EngineAdapter),
      () => dummyHost,
    );
    const freePort = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const p = typeof addr === 'object' && addr ? addr.port : 0;
        srv.close(() => resolve(p));
      });
    });
    const stopLogin = await placement.forwardLogin(dummyRef, freePort);
    expect(lc.activeUses()).toBe(1);
    await stopLogin();
    expect(lc.activeUses()).toBe(0);

    pair.a.close();
    pair.b.close();
  });

  it('browser 占用：浏览器打开持有、关闭/释放后归零，启动等待期间也受占用保护', async () => {
    const fakeVm = new FakeVmHost();
    let releaseEnsure!: () => void;
    const ensureGate = new Promise<void>(resolve => { releaseEnsure = resolve; });
    let ensureStarted = false;
    fakeVm.ensureImpl = async () => {
      ensureStarted = true;
      await ensureGate;
    };
    const lc = track(createVmLifecycle({ vm: fakeVm }));
    const network = new FakeNetwork();
    const egress = new FakeEgress();
    const sandbox = new FakeSandboxHost();
    egress.set('p1', 'ns-1');
    const sim = createGuestLink({ pages: [{ targetId: 'tab-1' }] });
    sandbox.linkImpl = () => sim.link;

    const manager = new VmBrowserManager({
      profiles: () => [{ profileId: 'p1', label: '默认' }],
      vm: fakeVm,
      vmUse: lc,
      network,
      sandbox,
      egress,
      authorize: () => true,
      scheduleIdle: () => () => {},
      onFailure: () => {},
    });

    const opening = manager.open('p1', { kind: 'user', caller: 'main', label: '用户' });
    await vi.waitFor(() => expect(ensureStarted).toBe(true));
    releaseEnsure();
    await opening;
    expect(lc.activeUses()).toBe(1);

    await manager.stop('p1');
    expect(lc.activeUses()).toBe(0);
    await manager.dispose();
  });

  it('node-test 占用：vmGateways.create 持有并在结束后归零', async () => {
    const fake = makeFakeVm();
    const lc = track(createVmLifecycle({ vm: fake.vm }));
    const gw = vmGateways(fake.vm, lc);
    const ns = await gw.create();
    expect(ns).toMatch(/^\/run\/netns\/ce-/);
    expect(fake.ensureCount).toBe(1);
    expect(lc.activeUses()).toBe(0);
  });

  it('account-test 占用：虚拟机未运行时不启动（0 次）并返回提示；运行时持有并在结束后归零', async () => {
    const fake = makeFakeVm();
    const lc = track(createVmLifecycle({ vm: fake.vm }));

    // 1. 虚拟机未运行时：start: false，启动次数为 0
    const stoppedRes = await runAccountTest({
      namespaceOf: () => 'ns-1',
      vmUse: lc,
      factory: () => ({ create: () => { throw new Error('不应执行'); } }),
    }, { type: 'claude', id: 'vm-a', prompt: 'hi', timeoutMs: 5000 });
    expect(stoppedRes.ok).toBe(false);
    expect(stoppedRes.error).toBe('虚拟机未运行，无法测试该账号');
    expect(fake.ensureCount).toBe(0);
    expect(lc.activeUses()).toBe(0);

    // 2. 虚拟机运行时：执行期间 activeUses() > 0，结束后归零
    await lc.start();
    let seenUses = 0;
    const runningRes = await runAccountTest({
      namespaceOf: () => 'ns-1',
      vmUse: lc,
      factory: () => ({
        create: () => ({
          oneShot: true,
          ready: true,
          exited: false,
          run: async () => {
            seenUses = lc.activeUses();
            return { text: 'OK', model: 'sonnet' };
          },
          dispose: () => {},
        }) as never,
      }),
    }, { type: 'claude', id: 'vm-a', prompt: 'hi', timeoutMs: 5000 });
    expect(runningRes.ok).toBe(true);
    expect(seenUses).toBe(1);
    expect(lc.activeUses()).toBe(0);
  });

  it('后台只读占用（start:false）不重置空闲计时：10 分钟空闲每 3 分钟读一次仍在第 10 分钟关；读中到点不关、读完即关；抛错必放；混合占用以最后 start:true 释放为准', async () => {
    let now = 0;
    const timers = new Map<number, { at: number; fn: () => void }>();
    let seq = 0;
    const clock: VmClock = {
      now: () => now,
      setTimeout: (fn, ms) => {
        const id = ++seq;
        timers.set(id, { at: now + ms, fn });
        return id;
      },
      clearTimeout: handle => { timers.delete(handle as number); },
    };
    const advance = async (ms: number) => {
      const target = now + ms;
      while (true) {
        let nextId: number | undefined;
        let nextAt = Infinity;
        for (const [id, t] of timers) {
          if (t.at <= target && t.at < nextAt) { nextAt = t.at; nextId = id; }
        }
        if (nextId === undefined) break;
        const t = timers.get(nextId)!;
        timers.delete(nextId);
        now = t.at;
        t.fn();
        await Promise.resolve();
        await Promise.resolve();
      }
      now = target;
    };

    // 场景 A：空闲 10 分钟，每 3 分钟一次 start:false 读取，仍在第 10 分钟关闭
    const fake1 = makeFakeVm();
    const lc1 = track(createVmLifecycle({ vm: fake1.vm, clock, initialPolicy: { resident: false, idleMinutes: 10 } }));
    await lc1.start();
    for (const min of [3, 6, 9]) {
      await advance((min === 3 ? 3 : 3) * 60_000);
      const lease = await lc1.acquire({ kind: 'background', id: `q-${min}` }, { start: false });
      expect(lc1.activeUses()).toBe(1);
      lease.release();
      expect(lc1.activeUses()).toBe(0);
      expect(fake1.stopCount).toBe(0);
    }
    await advance(59_000);
    expect(fake1.stopCount).toBe(0);
    await advance(1_000);
    expect(fake1.stopCount).toBe(1);

    // 场景 B：第 9.5 分钟开始读取，第 10 分钟到点不关，第 10.5 分钟读完（含抛错场景）立即关
    const fake2 = makeFakeVm();
    const lc2 = track(createVmLifecycle({ vm: fake2.vm, clock, initialPolicy: { resident: false, idleMinutes: 10 } }));
    await lc2.start();
    await advance(9.5 * 60_000);
    const readLease = await lc2.acquire({ kind: 'background', id: 'slow-read' }, { start: false });
    await advance(1 * 60_000); // 10.5 分钟，读取仍在进行
    expect(fake2.stopCount).toBe(0);
    readLease.release();
    await Promise.resolve();
    expect(fake2.stopCount).toBe(1);

    // 场景 C：混合占用：start:true 在 t+5m 释放，start:false 持续到 t+6m，空闲终点应为 t+5m+10m = t+15m
    const fake3 = makeFakeVm();
    const lc3 = track(createVmLifecycle({ vm: fake3.vm, clock, initialPolicy: { resident: false, idleMinutes: 10 } }));
    const active = await lc3.acquire({ kind: 'session', id: 's1' }, { start: true });
    await advance(4 * 60_000);
    const bg = await lc3.acquire({ kind: 'background', id: 'b1' }, { start: false });
    await advance(1 * 60_000); // t+5m
    active.release();
    await advance(1 * 60_000); // t+6m
    bg.release();
    await advance(8.9 * 60_000); // t+14.9m
    expect(fake3.stopCount).toBe(0);
    await advance(0.1 * 60_000); // t+15.0m
    expect(fake3.stopCount).toBe(1);
  });

  it('网关建立一直失败时，10 秒一次的自动重试不推迟空闲关机', async () => {
    vi.useFakeTimers();
    const fake = makeFakeVm();
    const exec = vi.spyOn(fake.vm, 'exec').mockResolvedValue({ code: 1, stdout: '', stderr: 'ip netns add failed' });
    const lc = createVmLifecycle({ vm: fake.vm, initialPolicy: { resident: false, idleMinutes: 10 } });
    const network = new NamespaceNetworks(vmGateways(fake.vm, lc), () => ({
      version: 1, subscriptions: [], bindings: [],
      nodes: [{ id: 'n1', name: '节点', source: 'manual', proxy: { type: 'socks5', server: '203.0.113.9', port: 1080 } }],
      namespaces: [{ id: 'ns1', name: '出口', nodeId: 'n1' }],
    }));
    const off = fake.vm.onState(s => { if (s.state === 'stopped') network.reset('idle'); });
    try {
      await lc.start();
      await expect(network.ensure('ns1', { startVm: false })).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
      await vi.advanceTimersByTimeAsync(10 * 60_000 - 1000);
      expect(exec.mock.calls.length).toBeGreaterThan(50);
      expect(fake.stopCount).toBe(0);
      await vi.advanceTimersByTimeAsync(2000);
      expect(fake.stopCount).toBe(1);
      expect(fake.ensureCount).toBe(1);
      // 停机后重试也停下，不会把虚拟机再拉起来
      const tried = exec.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(exec).toHaveBeenCalledTimes(tried);
      expect(fake.ensureCount).toBe(1);
    } finally {
      off();
      await network.close();
      await lc.shutdown();
      vi.useRealTimers();
    }
  });

  describe('真实使用加入后台正在进行的建网', () => {
    function joining() {
      vi.useFakeTimers();
      const fake = makeFakeVm();
      const settle: ((code: number) => void)[] = [];
      vi.spyOn(fake.vm, 'exec').mockImplementation(argv => argv[2] !== 'add'
        ? Promise.resolve({ code: 0, stdout: 'ip=198.51.100.1\nloc=US\n', stderr: '' })
        : new Promise(resolve => { settle.push(code => resolve({ code, stdout: '', stderr: '' })); }));
      const lc = createVmLifecycle({ vm: fake.vm, initialPolicy: { resident: false, idleMinutes: 10 } });
      const driver = vmGateways(fake.vm, lc);
      driver.start = async () => ({
        exited: new Promise<void>(() => {}), stop: async () => {},
        verify: async () => ({ ip: '198.51.100.1', country: 'US', checkedAt: 1 }),
      });
      const network = new NamespaceNetworks(driver, () => ({
        version: 1, subscriptions: [], bindings: [],
        nodes: [{ id: 'n1', name: '节点', source: 'manual', proxy: { type: 'socks5', server: '203.0.113.9', port: 1080 } }],
        namespaces: [{ id: 'ns1', name: '出口', nodeId: 'n1' }],
      }));
      const off = fake.vm.onState(s => { if (s.state === 'stopped') network.reset('idle'); });
      const start = async () => {
        await lc.start();
        const read = network.ensure('ns1', { startVm: false }).then(() => 'ok', () => 'failed');
        await vi.advanceTimersByTimeAsync(0);
        expect(settle).toHaveLength(1);
        const use = network.ensure('ns1', { startVm: true }).then(() => 'ok', () => 'failed');
        return { read, use };
      };
      const close = async () => {
        off();
        await network.close();
        await lc.shutdown();
        vi.useRealTimers();
      };
      return { fake, lc, network, settle, start, close };
    }

    it.each([['停机后才返回成功', 0, true], ['停机后才返回失败', 1, true], ['停机途中就返回失败', 1, false]] as const)(
      '等待期间手动停机，建网%s：真实使用被拒绝，虚拟机不再启动', async (_name, code, late) => {
        const f = joining();
        try {
          const { read, use } = await f.start();
          await vi.advanceTimersByTimeAsync(0);
          const realStop = f.fake.vm.stop.bind(f.fake.vm);
          let finish!: () => void;
          vi.spyOn(f.fake.vm, 'stop').mockImplementation(async () => {
            if (!late) await new Promise<void>(resolve => { finish = resolve; });
            await realStop();
          });
          const stopped = f.lc.stop();
          await vi.advanceTimersByTimeAsync(0);
          if (late) await stopped;
          f.settle[0](code);
          await vi.advanceTimersByTimeAsync(0);
          if (!late) { finish(); await stopped; }
          expect(await Promise.all([read, use])).toEqual(['failed', 'failed']);
          await vi.advanceTimersByTimeAsync(60_000);
          expect(f.fake.ensureCount).toBe(1);
          expect(f.settle).toHaveLength(1);
          expect(f.lc.status().state).toBe('stopped');
          expect(f.lc.activeUses()).toBe(0);
        } finally { await f.close(); }
      });

    it('等待期间空闲到点不停机，用完才重新计时', async () => {
      const f = joining();
      try {
        const { read, use } = await f.start();
        await vi.advanceTimersByTimeAsync(11 * 60_000);
        expect(f.fake.stopCount).toBe(0);
        f.settle[0](0);
        expect(await Promise.all([read, use])).toEqual(['ok', 'ok']);
        expect(f.lc.activeUses()).toBe(0);
        await vi.advanceTimersByTimeAsync(10 * 60_000 - 1000);
        expect(f.fake.stopCount).toBe(0);
        await vi.advanceTimersByTimeAsync(2000);
        expect(f.fake.stopCount).toBe(1);
        expect(f.fake.ensureCount).toBe(1);
      } finally { await f.close(); }
    });

    it('加入时虚拟机正在空闲停机：等停完再启动一次，用新网关', async () => {
      const f = joining();
      try {
        await f.lc.start();
        const realStop = f.fake.vm.stop.bind(f.fake.vm);
        let finish!: () => void;
        vi.spyOn(f.fake.vm, 'stop').mockImplementationOnce(async () => {
          await new Promise<void>(resolve => { finish = resolve; });
          await realStop();
        });
        // 建网请求已发出、占用已放掉，核验还没完成时空闲到点
        const read = f.network.ensure('ns1', { startVm: false }).then(() => 'ok', () => 'failed');
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(f.settle).toHaveLength(1);
        f.settle[0](1);
        expect(await read).toBe('failed');
        await vi.advanceTimersByTimeAsync(0);
        const again = f.network.ensure('ns1', { startVm: false }).then(() => 'ok', () => 'failed');
        const use = f.network.ensure('ns1', { startVm: true }).then(() => 'ok', () => 'failed');
        await vi.advanceTimersByTimeAsync(0);
        finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.settle).toHaveLength(2);
        f.settle[1](0);
        expect(await Promise.all([again, use])).toEqual(['failed', 'ok']);
        expect(f.fake.ensureCount).toBe(2);
        expect(f.network.state('ns1')).toBe('ok');
      } finally { await f.close(); }
    });
  });

  it('publishStatus 遇到 fault（查询临时失败）不清空活动占用，恢复 running 后不会被空闲误关', async () => {
    let now = 0;
    const timers = new Map<number, { at: number; fn: () => void }>();
    let seq = 0;
    const clock: VmClock = {
      now: () => now,
      setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; },
      clearTimeout: handle => { timers.delete(handle as number); },
    };
    const fake = makeFakeVm();
    const lc = track(createVmLifecycle({ vm: fake.vm, clock, initialPolicy: { resident: false, idleMinutes: 1 } }));
    const lease = await lc.acquire({ kind: 'session', id: 'alive-session' }, { start: true });
    expect(lc.activeUses()).toBe(1);

    // 模拟一次状态查询失败报 fault，随后恢复 running
    fake.set({ kind: 'wsl2', state: 'fault', reason: '无法读取 WSL 状态' });
    expect(lc.activeUses()).toBe(1);
    fake.set({ kind: 'wsl2', state: 'running', version: '1' });
    expect(lc.activeUses()).toBe(1);
    expect(timers.size).toBe(0); // 仍有活动占用，不得排空闲停机
    expect(fake.stopCount).toBe(0);

    lease.release();
    expect(lc.activeUses()).toBe(0);
    expect(timers.size).toBe(1);
  });

  it('从未安装过虚拟机的数据目录：启动与退出全程 0 次调用 wsl/PowerShell', async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'cosyee-vm-empty-'));
    try {
      const spawned: string[] = [];
      const fakeSpawn = ((file: string, args: readonly string[]) => {
        spawned.push(`${file} ${args.join(' ')}`);
        throw new Error('不应调用任何 wsl/PowerShell 命令');
      }) as never;
      const vm = createVmHost({ name: 'cosyee-engine-test-never', disk: join(emptyDir, 'cosyee-engine-test-never'), spawn: fakeSpawn }, 'win32');
      expect(vm.knownStatus?.()).toEqual({ kind: 'wsl2', state: 'missing' });
      const lc = createVmLifecycle({ vm });
      expect(lc.status().state).toBe('missing');
      await new Promise(r => setTimeout(r, 20));
      await lc.shutdown();
      expect(spawned).toEqual([]);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it('同机双实例不同数据目录同默认发行版名：第二个实例启动、探测、退出绝不对对方发行版发 --terminate', async () => {
    const dir1 = mkdtempSync(join(tmpdir(), 'cosyee-vm-inst1-'));
    const dir2 = mkdtempSync(join(tmpdir(), 'cosyee-vm-inst2-'));
    try {
      const disk1 = join(dir1, 'cosyee-engine-v2');
      const disk2 = join(dir2, 'cosyee-engine-v2');
      const cmds: { file: string; args: readonly string[] }[] = [];
      const fakeSpawn = ((file: string, args: readonly string[]) => {
        cmds.push({ file, args });
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          stdin: new PassThrough(),
          kill: () => true,
        });
        queueMicrotask(() => {
          if (file.toLowerCase().includes('powershell')) {
            // 注册表返回的是实例 1 的磁盘路径，不属于实例 2
            child.stdout.end(`${disk1}\r\n`);
          } else {
            child.stdout.end('');
          }
          child.emit('close', 0, null);
        });
        return child;
      }) as never;

      const vm2 = createVmHost({ name: 'cosyee-engine-v2', disk: disk2, spawn: fakeSpawn }, 'win32');
      const lc2 = createVmLifecycle({ vm: vm2 });
      // 模拟用户打开网络页主动查状态：归属不符返回 fault，绝不误认 running
      const st = await vm2.status();
      expect(st.state).toBe('fault');
      expect(st.reason).toContain('不属于当前引擎');
      // 即使调用 stop / shutdown 也绝不发出 --terminate
      await expect(vm2.stop()).rejects.toThrow(/不属于当前引擎/);
      await lc2.shutdown();
      expect(cmds.some(c => c.args.includes('--terminate'))).toBe(false);
    } finally {
      rmSync(dir1, { recursive: true, force: true });
      rmSync(dir2, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === 'win32')('真实 openSandbox + NamespaceNetworks + vmGateways：第 9 分钟首次读取未建沙箱账号仍第 10 分钟停机；读取建沙箱期间真实发送加入则以发送释放为起点', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cosyee-vm-read-idle-'));
    const bundle = join(root, 'bundle');
    const accDir = join(root, 'acc1');
    const acc2Dir = join(root, 'acc2');
    mkdirSync(bundle, { recursive: true });
    mkdirSync(accDir, { recursive: true });
    mkdirSync(acc2Dir, { recursive: true });
    for (const file of ['host.mjs', 'sandbox.py', 'guard.py', 'wrapper.py', 'account_store.py', 'account-auth.json']) {
      writeFileSync(join(bundle, file), `${file}-content`);
    }

    let now = 0;
    const timers = new Map<number, { at: number; fn: () => void }>();
    let seq = 0;
    const clock: VmClock = {
      now: () => now,
      setTimeout: (fn, ms) => {
        const id = ++seq;
        timers.set(id, { at: now + ms, fn });
        return id;
      },
      clearTimeout: handle => { timers.delete(handle as number); },
    };
    const advance = async (ms: number) => {
      const target = now + ms;
      while (true) {
        let nextId: number | undefined;
        let nextAt = Infinity;
        for (const [id, t] of timers) {
          if (t.at <= target && t.at < nextAt) { nextAt = t.at; nextId = id; }
        }
        if (nextId === undefined) break;
        const t = timers.get(nextId)!;
        timers.delete(nextId);
        now = t.at;
        t.fn();
        await Promise.resolve();
        await Promise.resolve();
      }
      now = target;
    };
    let vmState: EngineVmStatus = { kind: 'wsl2', state: 'stopped', version: '1' };
    const listeners = new Set<(s: EngineVmStatus) => void>();
    const setVm = (next: EngineVmStatus) => {
      vmState = { ...next };
      for (const cb of [...listeners]) cb({ ...vmState });
    };
    let stopCount = 0;
    let pauseSandboxReady: (() => void) | null = null;
    let sandboxStartedResolve: (() => void) | null = null;
    const linksToClose: { close(): void }[] = [];
    let oldCli = false;
    const execs: (readonly string[])[] = [];

    const vm: VmHost = {
      paths: drvfs,
      async status() { return { ...vmState }; },
      async ensure() { setVm({ kind: 'wsl2', state: 'running', version: '1' }); },
      async stop() { stopCount++; setVm({ kind: 'wsl2', state: 'stopped', version: '1' }); },
      async drain() {},
      onState(cb) { listeners.add(cb); return () => { listeners.delete(cb); }; },
      async exec(argv) {
        execs.push(argv);
        if (argv[0] === 'stat' && argv[1] === '-Lc') return { code: 0, stdout: '4026530001\n', stderr: '' };
        if (argv[0] === 'test') return { code: 1, stdout: '', stderr: '' };
        if (argv[3] === 'check-cli') return { code: 0, stdout: oldCli ? '/opt/engine/cli-' + '0'.repeat(64) : argv[4], stderr: '' };
        if (argv[0] === 'mktemp') return { code: 0, stdout: '/opt/engine/host.read1234\n', stderr: '' };
        if (argv[0] === 'nsenter' && argv.some(a => a.includes('cdn-cgi/trace'))) {
          return { code: 0, stdout: 'ip=198.51.100.1\nloc=US\n', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
      spawn(argv): DriverProcess {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        let resolveExit!: (r: { code: number | null; signal: NodeJS.Signals | null }) => void;
        const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(r => { resolveExit = r; });
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolveExit({ code: 0, signal: null });
        };
        if (argv[0] === '/usr/bin/python3' && argv.includes('-u')) {
          // vmGateways.start
          stdin.once('data', () => { stdout.write('OK\n'); });
          stdin.once('end', finish);
        } else if (argv[0] === 'unshare' && argv.includes('start')) {
          let buf = '';
          stdin.on('data', chunk => {
            buf += Buffer.from(chunk).toString();
            if (!buf.includes('\n')) return;
            if (pauseSandboxReady) {
              const release = () => stdout.write('OK\n');
              const wait = pauseSandboxReady;
              pauseSandboxReady = null;
              sandboxStartedResolve?.();
              wait();
              pauseSandboxReady = release;
            } else {
              stdout.write('OK\n');
            }
          });
        }
        return {
          child: { stdin, stdout, stderr, kill: () => { finish(); return true; } } as unknown as ChildProcess,
          pid: 1001,
          exited,
          async stop() { stdin.end(); stdout.end(); stderr.end(); finish(); await exited; },
        };
      },
    };

    const lc = createVmLifecycle({ vm, clock, initialPolicy: { resident: false, idleMinutes: 10 } });
    const gwDriver = vmGateways(vm, lc);
    const network = new NamespaceNetworks(gwDriver, () => ({
      version: 1,
      nodes: [],
      subscriptions: [],
      namespaces: [{ id: DIRECT_NAMESPACE_ID, name: 'direct', kind: 'direct', nodeId: null }],
      bindings: [],
    }));
    const sandboxHost = createSandboxHost({
      vm,
      network,
      machine: 'local',
      bundle,
      vmUse: lc,
      guestInstall: async () => ({ kind: 'npm', package: 'fake-cli', version: '1.0.0', bin: 'fake' }),
      report: () => {},
      connect: () => {
        const pair = memoryLink();
        linksToClose.push(pair.a, pair.b);
        pair.b.handle('driver.init', async () => undefined);
        pair.b.handle('driver.quota', async () => ({ status: 'ok' }));
        pair.b.handle('driver.release', async () => undefined);
        pair.b.handle('driver.dispose', async () => undefined);
        queueMicrotask(() => pair.b.emit('vm.ready', {}));
        return pair.a;
      },
    });

    const bindings: EgressBindings = {
      namespaceOf: () => DIRECT_NAMESPACE_ID,
      info: () => ({ mode: 'direct', placement: 'vm', state: 'ok' }),
      onChange: () => () => {},
    };
    const route = createRouteResolver({ placeOf: () => 'vm', bindings });
    const adapter = {
      type: 'claude',
      site: async (accountId: string) => ({
        home: '/storage',
        env: {},
        mounts: [{ host: accountId === 'acc1' ? accDir : acc2Dir, guest: '/storage', mode: 'rw' as const }],
      }),
      guestInstall: async () => ({ kind: 'npm', package: 'fake-cli', version: '1.0.0', bin: 'fake' }),
    } as unknown as EngineAdapter;

    const placement = new RuntimePlacement(
      {
        machine: 'local',
        bindings,
        route,
        sandbox: { host: sandboxHost, paths: drvfs, network, vmUse: lc },
      },
      () => adapter,
      () => dummyHost,
    );

    const ref1: AccountRef = { machine: 'local', type: 'claude', accountId: 'acc1' };
    const ref2: AccountRef = { machine: 'local', type: 'claude', accountId: 'acc2' };

    try {
      // 0 分钟：一次真实活动把虚拟机启动并释放，空闲起点 = 0
      const boot = await lc.acquire({ kind: 'session', id: 'boot' }, { start: true });
      boot.release();
      expect(lc.status().state).toBe('running');

      // 第 9 分钟：首次读取从未建过沙箱的 acc1（会真正走 network.ensure -> vmGateways.create -> openSandbox）
      await advance(9 * 60_000);
      // 只有旧版命令行：后台读取不更新，按读不到处理
      oldCli = true;
      await expect(placement.withDriver(ref1, { startVm: false }, d => d.driver.quota!(d.account)))
        .rejects.toMatchObject({ code: 'vm_not_running' });
      expect(execs.some(argv => argv[3] === 'check-cli')).toBe(true);
      expect(execs.filter(argv => argv[0] === 'setsid')).toEqual([]);
      // 登录自持虚拟机占用，不记活动，但仍可更新旧版
      const onCliUpdate = vi.fn();
      const login = await sandboxHost.open({
        key: 'login', namespaceId: DIRECT_NAMESPACE_ID, type: 'claude', startVm: false, updateCli: true, onCliUpdate,
        site: { home: '/storage', env: {}, mounts: [{ host: accDir, guest: '/storage', mode: 'rw' }] },
      });
      await login.close();
      expect(execs.filter(argv => argv[0] === 'setsid')).toHaveLength(1);
      expect(onCliUpdate).toHaveBeenCalledOnce();
      oldCli = false;
      const q = await placement.withDriver(ref1, { startVm: false }, d => d.driver.quota!(d.account));
      expect(q).toEqual({ status: 'ok' });
      expect(lc.activeUses()).toBe(0);

      // 再过 1 分钟（总计第 10 分钟）：如果内层 gateway 或 openSandbox 错用了 start:true，这里就不会停机
      await advance(1 * 60_000);
      expect(stopCount).toBe(1);
      expect(lc.status().state).toBe('stopped');

      // 第二段：重新启动后，第 9 分钟对 acc2 发起读取建沙箱并暂停在 OK\n 之前，
      // 9.5 分钟有真实发送加入同一沙箱创建并于 9.8 分钟释放 -> 第 10 分钟不停，第 19.8 分钟停机。
      const boot2 = await lc.acquire({ kind: 'session', id: 'boot2' }, { start: true });
      boot2.release();
      const baseTime = clock.now();
      await advance(9 * 60_000);

      let started!: () => void;
      const sandboxOpening = new Promise<void>(r => { started = r; });
      sandboxStartedResolve = started;
      pauseSandboxReady = () => {};

      const readPromise = placement.withDriver(ref2, { startVm: false }, d => d.driver.quota!(d.account));
      await sandboxOpening;

      // 第 9.5 分钟：真实发送（startVm 默认 true）加入正在打开的 acc2 沙箱
      await advance(30_000);
      const sendPromise = placement.driver(ref2);
      await Promise.resolve();
      // 推进到第 9.8 分钟再放行沙箱就绪，此时真实发送的加入占用在 9.8 分钟释放
      await advance(18_000);
      pauseSandboxReady?.();
      pauseSandboxReady = null;
      await Promise.all([readPromise, sendPromise]);

      // 到达第 10 分钟（原空闲起点 + 10m）：因为真实发送重置了活动时间到 9.8m，此时不能停机
      await advance(baseTime + 10 * 60_000 - clock.now());
      expect(stopCount).toBe(1);
      expect(lc.status().state).toBe('running');

      // 到达 9.8m + 10m - 1s：仍运行；再过 1s 到 19.8m：停机
      await advance(9 * 60_000 + 47_000);
      expect(stopCount).toBe(1);
      await advance(1_000);
      expect(stopCount).toBe(2);
      expect(lc.status().state).toBe('stopped');
    } finally {
      await placement.releaseAccount(ref1);
      await placement.releaseAccount(ref2);
      await network.close();
      await lc.shutdown();
      for (const l of linksToClose) l.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('没装过虚拟机的用户：TopologyService.changed() 多次推送 0 命令；主动 view() 探测并缓存；装过的目录仍可推送真实状态', async () => {
    const emptyHome = mkdtempSync(join(tmpdir(), 'cosyee-topo-empty-'));
    const installedHome = mkdtempSync(join(tmpdir(), 'cosyee-topo-inst-'));
    try {
      // 1) 未安装目录：假 spawn 统计命令次数
      const spawned: string[] = [];
      const fakeSpawn = ((file: string, args: readonly string[]) => {
        spawned.push(`${file} ${args.join(' ')}`);
        const child = Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          stdin: new PassThrough(),
          kill: () => true,
        });
        queueMicrotask(() => {
          child.stdout.end('');
          child.emit('close', 0, null);
        });
        return child;
      }) as never;

      const vmEmpty = createVmHost({ name: 'cosyee-engine-test-empty-topo', disk: join(emptyHome, 'cosyee-engine-test-empty-topo'), spawn: fakeSpawn }, 'win32');
      expect(vmEmpty.knownStatus?.()).toEqual({ kind: 'wsl2', state: 'missing' });
      const pushed: EngineVmStatus[] = [];
      const topoEmpty = await TopologyService.open({
        machine: 'local',
        home: emptyHome,
        accounts: async () => [],
        sessions: { byAccounts: async () => [] },
        browsers: { list: async () => [], byProfiles: async () => [], stop: async () => {}, onChange: () => () => {} },
        gate: { enter: async () => () => {}, holders: () => [], exclusive: async (_a, _r, fn) => fn() },
        vm: vmEmpty,
        subscriptionFetch: fetch,
        push: ev => pushed.push(ev.view.vm),
      });
      try {
        topoEmpty.changed();
        await vi.waitFor(() => expect(pushed).toHaveLength(1));
        topoEmpty.changed();
        await vi.waitFor(() => expect(pushed).toHaveLength(2));
        expect(spawned).toEqual([]);
        expect(pushed[0].state).toBe('missing');

        // 用户主动打开网络页（view()）允许探测，探测结果被缓存，后续 changed() 仍不跑命令
        const active = await topoEmpty.view();
        expect(active.vm.state).toBe('missing');
        const probeCount = spawned.length;
        expect(probeCount).toBeGreaterThan(0);

        topoEmpty.changed();
        await vi.waitFor(() => expect(pushed).toHaveLength(3));
        expect(spawned.length).toBe(probeCount);
      } finally {
        await topoEmpty.close();
        await topoEmpty.lifecycle.shutdown();
      }

      // 2) 已安装目录（存在 engine-ready）：changed() 仍走 vm.status() 推送真实状态
      const diskDir = join(installedHome, 'cosyee-engine-test-inst-topo');
      mkdirSync(diskDir, { recursive: true });
      writeFileSync(join(diskDir, 'engine-ready'), '1');
      let statusCalls = 0;
      const vmInstalled: VmHost = {
        knownStatus: () => null,
        status: async () => { statusCalls++; return { kind: 'wsl2', state: 'running', version: '1' }; },
        ensure: async () => {},
        stop: async () => {},
        drain: async () => {},
        exec: async () => ({ code: 0, stdout: '', stderr: '' }),
        spawn: () => { throw fault('UNSUPPORTED', 'unused'); },
        paths: { toGuest: p => p, toHost: p => p },
        onState: () => () => {},
      };
      const pushedInst: EngineVmStatus[] = [];
      const topoInst = await TopologyService.open({
        machine: 'local',
        home: installedHome,
        accounts: async () => [],
        sessions: { byAccounts: async () => [] },
        browsers: { list: async () => [], byProfiles: async () => [], stop: async () => {}, onChange: () => () => {} },
        gate: { enter: async () => () => {}, holders: () => [], exclusive: async (_a, _r, fn) => fn() },
        vm: vmInstalled,
        subscriptionFetch: fetch,
        push: ev => pushedInst.push(ev.view.vm),
      });
      try {
        topoInst.changed();
        await vi.waitFor(() => expect(pushedInst.length).toBeGreaterThanOrEqual(1));
        expect(statusCalls).toBeGreaterThanOrEqual(1);
        expect(pushedInst[pushedInst.length - 1]?.state).toBe('running');
      } finally {
        await topoInst.close();
        await topoInst.lifecycle.shutdown();
      }
    } finally {
      rmSync(emptyHome, { recursive: true, force: true });
      rmSync(installedHome, { recursive: true, force: true });
    }
  });

  it('connectSandbox：close 失败保留占用且可重试/由 exit 收敛；取消启动立即归零占用', async () => {
    const fake = makeFakeVm();
    const lc = createVmLifecycle({ vm: fake.vm });
    const pair = memoryLink();
    const ref: AccountRef = { machine: 'local', type: 'claude', accountId: 'c-close' };

    let failClose = true;
    let lastStartedId = '';
    let blockStartResolve: (() => void) | null = null;
    pair.b.handle('driver.init', async () => undefined);
    pair.b.handle('driver.start', async (p) => {
      const { id } = p as { id: string };
      lastStartedId = id;
      if (blockStartResolve) {
        await new Promise<void>(r => { blockStartResolve = r; });
      }
      return { native: undefined };
    });
    pair.b.handle('session.close', async () => {
      if (failClose) throw new Error('close failed');
    });
    pair.b.handle('driver.dispose', async () => {});

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = await connectSandbox(pair.a, dummyHost, ref, dummyInstall, lc);
    const makeStart = (sessionId: string) => ({
      sessionId,
      account: { accountId: ref.accountId, home: '/h', env: {} },
      cwd: '/w',
      resources: { revision: '1', tools: { only: [] }, skills: [], mcp: [], cosyeeTools: [] },
      systemPrompt: '',
      spec: testSessionSpec('claude', 'oneshot'),
    });
    try {
      // 1) close 失败时保留占用并记日志，再次 close 成功释放
      const s1 = await client.driver.start(makeStart('s-close-1'), () => {});
      expect(lc.activeUses()).toBe(1);
      await expect(s1.close()).rejects.toThrow('close failed');
      expect(lc.activeUses()).toBe(1);
      expect(warnSpy).toHaveBeenCalled();

      failClose = false;
      await s1.close();
      expect(lc.activeUses()).toBe(0);

      // 2) close 失败后客端随后发来 exit 事件也能收敛归零
      failClose = true;
      const s2 = await client.driver.start(makeStart('s-close-2'), () => {});
      const s2Id = lastStartedId;
      expect(lc.activeUses()).toBe(1);
      await expect(s2.close()).rejects.toThrow('close failed');
      expect(lc.activeUses()).toBe(1);
      pair.b.emit('driver.event', { id: s2Id, event: { kind: 'exit', data: { reason: 'normal' } } });
      await new Promise(r => setTimeout(r, 10));
      expect(lc.activeUses()).toBe(0);

      // 3) 真实取消启动：driver.start 在途时取消，占用必须立刻归零
      blockStartResolve = () => {};
      const ac = new AbortController();
      const startPromise = starts.run({ signal: ac.signal }, () =>
        client.driver.start(makeStart('s-cancel'), () => {}),
      );
      await new Promise(r => setTimeout(r, 15));
      expect(lc.activeUses()).toBe(1);
      ac.abort();
      await expect(startPromise).rejects.toMatchObject({ code: 'CANCELLED' });
      expect(lc.activeUses()).toBe(0);
    } finally {
      warnSpy.mockRestore();
      await client.driver.dispose();
      pair.a.close();
      pair.b.close();
      await lc.shutdown();
    }
  });
});
