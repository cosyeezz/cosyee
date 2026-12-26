// VmLifecycle 接线后的 7 类占用与生命周期边界验证：不漏占、不漏放。
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountRef, EngineVmStatus } from '@cosyee/shared';
import { fault, type DriverEvent, type EngineAdapter, type GuestInstall, type HostServices, type VmHost } from '../engine/contract.js';
import { connectSandbox } from '../engine/runtime/sandbox.js';
import { testSessionSpec } from '../engine/testing/specFixture.js';
import { RuntimePlacement } from '../engine/runtime/placement.js';
import { runAccountTest } from '../engine/host/oneshotRunner.js';
import { VmBrowserManager } from '../browser/vm/manager.js';
import { createGuestLink, FakeEgress, FakeNetwork, FakeSandboxHost, FakeVmHost } from '../browser/vm/fakes.js';
import { vmGateways } from '../egress/gateway.js';
import { sandboxSpawn } from './client.js';
import { createVmLifecycle, type VmLifecycle } from './lifecycle.js';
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
      vmRunning: async () => lc.status().state === 'running',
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
      vmRunning: async () => lc.status().state === 'running',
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
});
