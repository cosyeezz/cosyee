import { mkdtemp, readFile, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { LockUnavailable } from '../../egress/lock.js';
import { TopologyStore, type Configuration } from '../../egress/store.js';
import {
  decideEngineV2StartupFailure, openProcessPlacement, parsePlacement, processBindings,
  resolveEngineV2StartupFailure,
} from './processPlacement.js';

// 绝不碰这台电脑上真实的发行版：本文件一律使用假虚拟机。
const fakeVm = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('./virtualPlacement.js', async original => {
  const real = await original<typeof import('./virtualPlacement.js')>();
  return { ...real, placementVm: (home: string) => fakeVm.current ?? real.placementVm(home) };
});

const account = { machine: 'local', type: 'codex', accountId: 'a' };
function topology(): Configuration {
  return { version: 1, nodes: [], subscriptions: [],
    namespaces: [{ id: 'n', nodeId: 'node', name: 'first' }],
    bindings: [{ kind: 'account', type: 'codex', accountId: 'a', namespaceId: 'n' }] };
}

it('accepts only explicit process modes and pinned versions', () => {
  expect(parsePlacement('direct').mode).toBe('direct');
  expect(parsePlacement('wsl2:1.2.3:4.5.6')).toEqual({ mode: 'wsl2', codex: '1.2.3', pi: '4.5.6' });
  for (const invalid of ['', 'direct ', 'wsl2', 'wsl2:1.2.3:latest', 'wsl2:0.1.2:4.5.6;echo']) {
    expect(() => parsePlacement(invalid)).toThrow();
  }
});
it('never treats an existing binding as direct', () => {
  const config = topology();
  expect(() => processBindings(config)).toThrow();
  config.bindings = [];
  const b = processBindings(config);
  expect(b.namespaceOf(account)).toBeNull();
  expect(b.info(account)).toEqual({ mode: 'direct', state: 'ok' });
  expect(() => b.namespaceOf({ ...account, machine: 'peer' })).toThrow();
});
it('requires a matching local account and reflects gateway failure', () => {
  const config = topology();
  const onState = vi.fn(() => vi.fn());
  const bindings = processBindings(config, { state: () => 'fault', onState });
  expect(bindings.namespaceOf(account)).toBe('n');
  expect(bindings.info(account)).toEqual({ mode: 'proxy', label: 'first', state: 'fault' });
  for (const mismatch of [{ type: 'pi' }, { accountId: 'b' }, { machine: 'peer' }]) {
    expect(() => bindings.namespaceOf({ ...account, ...mismatch })).toThrow();
  }
  config.namespaces[0].nodeId = null;
  expect(() => processBindings(config, { state: () => 'ok', onState })).toThrow();
  config.bindings = [];
  expect(() => processBindings(config, { state: () => 'ok', onState })).toThrow();
});

it('holds the topology lock until close and releases it on read failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-process-placement-'));
  const topologyFile = join(root, 'network-topology.json');
  const first = await openProcessPlacement(root, 'direct');
  try {
    expect(first.routing.bindings.namespaceOf(account)).toBeNull();
    await expect(first.piGuest()).rejects.toBeDefined();
    await expect(openProcessPlacement(root, 'direct')).rejects.toMatchObject({ reason: 'held' });
  } finally {
    await Promise.all([first.close(), first.close()]);
  }
  await writeFile(topologyFile, '{', { flag: 'wx' });
  await expect(openProcessPlacement(root, 'direct')).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
  await unlink(topologyFile);
  const next = await openProcessPlacement(root, 'direct');
  await next.close();
  await rmdir(root);
});

it('虚拟机模式启动后按上次的开关在后台打开，不等它也不受它失败影响，退出不改选择', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-pp-auto-'));
  const setting = 'wsl2:1.2.3:4.5.6';
  let release!: (error: Error) => void;
  const ensure = vi.fn(() => new Promise<void>((_, reject) => { release = reject; }));
  const stop = vi.fn(async () => {});
  fakeVm.current = {
    status: async () => ({ kind: 'wsl2', state: 'stopped', version: '1' }), ensure, stop,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }), spawn: () => { throw new Error('未使用'); },
    paths: { toGuest: (p: string) => p, toHost: (p: string) => p }, onState: () => () => {},
  };
  try {
    const store = new TopologyStore(root);
    const first = await openProcessPlacement(root, setting);
    await vi.waitFor(() => expect(ensure).toHaveBeenCalledTimes(1));
    release(new Error('boom'));
    await first.close();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(await store.readVmOn()).toBe(true);

    await store.writeVmOn(false);
    const second = await openProcessPlacement(root, setting);
    await new Promise(r => setTimeout(r, 50));
    await second.close();
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(await store.readVmOn()).toBe(false);

    await store.writeVmOn(true);
    const direct = await openProcessPlacement(root, 'direct');
    await new Promise(r => setTimeout(r, 50));
    await direct.close();
    expect(ensure).toHaveBeenCalledTimes(1);
  } finally {
    fakeVm.current = undefined;
    await rm(root, { recursive: true, force: true });
  }
});

it('isolates gateway state notifications by engine and namespace for the same account id', () => {
  const config = topology();
  config.namespaces.push({ id: 'second', name: 'second', nodeId: 'other' });
  config.bindings.push({ kind: 'account', type: 'pi', accountId: 'a', namespaceId: 'second' });
  let notify!: (id: string) => void;
  const detach = vi.fn();
  const bindings = processBindings(config, {
    state: () => 'ok',
    onState: cb => { notify = id => cb(id, 'fault'); return detach; },
  });
  const pi = { ...account, type: 'pi' };
  expect(bindings.namespaceOf(pi)).toBe('second');
  const changed = vi.fn();
  const off = bindings.onChange(changed);
  notify('second');
  expect(changed).toHaveBeenCalledWith([pi]);
  off();
  expect(detach).toHaveBeenCalledOnce();
});

it('rejects direct mode when only browser bindings exist and keeps VM mode requiring account bindings', () => {
  const config: Configuration = {
    version: 1,
    nodes: [],
    subscriptions: [],
    namespaces: [{ id: 'n', nodeId: 'node', name: 'first' }],
    bindings: [{ kind: 'browser', profileId: 'p1', namespaceId: 'n' }],
  };
  expect(() => processBindings(config)).toThrow(/browser:p1/);
  expect(() => processBindings(config, { state: () => 'ok', onState: () => () => {} })).toThrow();
});

it('direct 启动因账号或浏览器绑定被拒时不降级，日志含原因与处理办法且不泄密', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-pp-bound-'));
  try {
    const store = new TopologyStore(root);
    await store.write({
      version: 1,
      nodes: [{
        id: 'n1', name: '节点一', source: 'manual',
        proxy: { type: 'socks5', server: '203.0.113.9', port: 1080, username: 'u', password: 'SECRET_PASSWORD_99' },
      }],
      subscriptions: [{ id: 's1', name: '订阅一', url: 'https://sub.example/secret?key=SUB_SECRET_88', nodeCount: 0 }],
      namespaces: [{ id: 'ns1', name: '出口一', nodeId: 'n1' }],
      bindings: [
        { kind: 'account', type: 'codex', accountId: 'a1', namespaceId: 'ns1' },
        { kind: 'browser', profileId: 'prof-1', namespaceId: 'ns1' },
      ],
    });
    let caught: unknown;
    try {
      await openProcessPlacement(root, 'direct');
    } catch (e) {
      caught = e;
    }
    expect(caught).toMatchObject({ code: 'EGRESS_BLOCKED' });
    const decision = decideEngineV2StartupFailure({
      saved: 'direct', cleaned: true, ownedOpened: false, engineActive: true, error: caught, home: root,
    });
    expect(decision.action).toBe('reject');
    expect(decision.message).toContain('COSYEE_ENGINE_V2=off');
    expect(decision.message).toContain('虚拟机与网络');
    expect(decision.message).toContain('虚拟机');
    expect(decision.message).toContain('codex:a1');
    expect(decision.message).toContain('browser:prof-1');
    for (const secret of ['203.0.113.9', 'SECRET_PASSWORD_99', 'sub.example', 'SUB_SECRET_88']) {
      expect(decision.message).not.toContain(secret);
    }

    // 仅浏览器绑定时同样拒绝且不降级
    await store.write({
      version: 2,
      nodes: [{
        id: 'n1', name: '节点一', source: 'manual',
        proxy: { type: 'socks5', server: '203.0.113.9', port: 1080 },
      }],
      subscriptions: [],
      namespaces: [{ id: 'ns1', name: '出口一', nodeId: 'n1' }],
      bindings: [{ kind: 'browser', profileId: 'prof-only', namespaceId: 'ns1' }],
    });
    let browserCaught: unknown;
    try {
      await openProcessPlacement(root, 'direct');
    } catch (e) {
      browserCaught = e;
    }
    expect(browserCaught).toMatchObject({ code: 'EGRESS_BLOCKED' });
    const browserDecision = decideEngineV2StartupFailure({
      saved: 'direct', cleaned: true, ownedOpened: false, engineActive: true, error: browserCaught, home: root,
    });
    expect(browserDecision.action).toBe('reject');
    expect(browserDecision.message).toContain('browser:prof-only');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('拓扑文件损坏时不降级，日志指明数据目录与恢复说明且文件内容逐字节不变', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-pp-corrupt-'));
  try {
    const file = join(root, 'network-topology.json');
    const raw = Buffer.from('{bad-json-\x00-bytes', 'utf8');
    await writeFile(file, raw);
    let caught: unknown;
    try {
      await openProcessPlacement(root, 'direct');
    } catch (e) {
      caught = e;
    }
    expect(caught).toMatchObject({ code: 'EGRESS_BLOCKED' });
    const decision = decideEngineV2StartupFailure({
      saved: 'direct', cleaned: true, ownedOpened: false, engineActive: true, error: caught, home: root,
    });
    expect(decision.action).toBe('reject');
    expect(decision.message).toContain('network-topology.json');
    expect(decision.message).toContain(resolve(root));
    expect(decision.message).toContain('备份恢复');
    expect(decision.message).toContain('本机网络');
    expect(await readFile(file)).toEqual(raw);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('其他失败仍按原条件降级，无绑定时能打开，虚拟机模式不降级且提示不变', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-pp-fallback-'));
  try {
    const opened = await openProcessPlacement(root, 'direct');
    await opened.close();

    expect(decideEngineV2StartupFailure({
      saved: 'direct', cleaned: true, ownedOpened: false, engineActive: true, error: new Error('boom'), home: root,
    })).toEqual({ action: 'fallback', message: expect.stringContaining('本次关闭新引擎重试') });

    expect(decideEngineV2StartupFailure({
      saved: 'direct', cleaned: true, ownedOpened: true, engineActive: true, error: new Error('EADDRINUSE'), home: root,
    })).toEqual({ action: 'reject' });

    expect(decideEngineV2StartupFailure({
      saved: 'wsl2', cleaned: true, ownedOpened: false, engineActive: true, error: new Error('vm failed'), home: root,
    })).toEqual({
      action: 'reject',
      message: '[engine-v2] 新引擎以虚拟机模式启动失败。如需进入界面修改，请设置环境变量 COSYEE_ENGINE_V2=off 后重新启动',
    });
    expect(decideEngineV2StartupFailure({
      saved: 'wsl2', cleaned: true, ownedOpened: false, engineActive: true, error: new LockUnavailable('held', 42), home: root,
    })).toEqual({ action: 'reject', message: expect.stringContaining('另一个 Cosyee 进程正占着虚拟机与网络配置') });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('锁被占用且有账号、浏览器或残留绑定时拒绝启动，先说占用再说绑定且不泄密', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-pp-lock-bound-'));
  try {
    const store = new TopologyStore(root);
    const baseNode = {
      id: 'n1', name: '节点一', source: 'manual' as const,
      proxy: { type: 'socks5' as const, server: '203.0.113.9', port: 1080, username: 'u', password: 'SECRET_PASSWORD_99' },
    };
    const baseSub = { id: 's1', name: '订阅一', url: 'https://sub.example/secret?key=SUB_SECRET_88', nodeCount: 0 };
    const cases: Array<{ label: string; version: number; bindings: Configuration['bindings']; expectToken: string }> = [
      {
        label: '账号绑定', version: 1,
        bindings: [{ kind: 'account', type: 'codex', accountId: 'a1', namespaceId: 'ns1' }],
        expectToken: 'codex:a1',
      },
      {
        label: '浏览器绑定', version: 2,
        bindings: [{ kind: 'browser', profileId: 'prof-1', namespaceId: 'ns1' }],
        expectToken: 'browser:prof-1',
      },
      {
        label: '已删除账号/浏览器残留绑定', version: 3,
        bindings: [
          { kind: 'account', type: 'pi', accountId: 'deleted-acct@example.com', namespaceId: 'ns1' },
          { kind: 'browser', profileId: 'deleted-prof', namespaceId: 'ns1' },
        ],
        expectToken: 'browser:deleted-prof',
      },
    ];

    for (const c of cases) {
      await store.write({
        version: c.version,
        nodes: [baseNode],
        subscriptions: [baseSub],
        namespaces: [{ id: 'ns1', name: '出口一', nodeId: 'n1' }],
        bindings: c.bindings,
      });
      const release = await store.hold();
      try {
        let caught: unknown;
        try {
          await openProcessPlacement(root, 'direct');
        } catch (e) {
          caught = e;
        }
        expect(caught, c.label).toBeInstanceOf(LockUnavailable);
        expect(caught, c.label).toMatchObject({ reason: 'held' });
        const decision = await resolveEngineV2StartupFailure({
          saved: 'direct', cleaned: true, ownedOpened: false, engineActive: true, error: caught, home: root,
        });
        expect(decision.action, c.label).toBe('reject');
        const msg = decision.message ?? '';
        const lockIdx = msg.indexOf('另一个进程占着虚拟机与网络配置');
        const bindIdx = msg.indexOf('仍有绑定');
        expect(lockIdx, c.label).toBeGreaterThanOrEqual(0);
        expect(bindIdx, c.label).toBeGreaterThan(lockIdx);
        expect(msg, c.label).toContain('关掉占用的那个 Cosyee 进程');
        expect(msg, c.label).toContain('COSYEE_ENGINE_V2=off');
        expect(msg, c.label).toContain('虚拟机与网络');
        expect(msg, c.label).toContain(c.expectToken);
        for (const secret of ['deleted-acct@example.com', '203.0.113.9', 'SECRET_PASSWORD_99', 'sub.example', 'SUB_SECRET_88']) {
          expect(msg, c.label).not.toContain(secret);
        }
      } finally {
        await release();
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('锁被占用且没有绑定（含文件不存在）时照旧降级', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-pp-lock-empty-'));
  try {
    const store = new TopologyStore(root);
    // 文件不存在
    const release1 = await store.hold();
    try {
      let caught: unknown;
      try {
        await openProcessPlacement(root, 'direct');
      } catch (e) {
        caught = e;
      }
      expect(caught).toMatchObject({ reason: 'held' });
      const decision = await resolveEngineV2StartupFailure({
        saved: 'direct', cleaned: true, ownedOpened: false, engineActive: true, error: caught, home: root,
      });
      expect(decision).toEqual({ action: 'fallback', message: expect.stringContaining('本次关闭新引擎重试') });
    } finally {
      await release1();
    }

    // 拓扑存在但 bindings 为空
    await store.write({ version: 1, nodes: [], subscriptions: [], namespaces: [], bindings: [] });
    const release2 = await store.hold();
    try {
      let caught: unknown;
      try {
        await openProcessPlacement(root, 'direct');
      } catch (e) {
        caught = e;
      }
      expect(caught).toMatchObject({ reason: 'held' });
      const decision = await resolveEngineV2StartupFailure({
        saved: 'direct', cleaned: true, ownedOpened: false, engineActive: true, error: caught, home: root,
      });
      expect(decision).toEqual({ action: 'fallback', message: expect.stringContaining('本次关闭新引擎重试') });
    } finally {
      await release2();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('锁出错且拓扑文件损坏时拒绝启动，沿用恢复提示且文件逐字节不变', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-pp-lock-corrupt-'));
  try {
    const file = join(root, 'network-topology.json');
    const raw = Buffer.from('{corrupt-\x00-topology', 'utf8');
    await writeFile(file, raw);
    const store = new TopologyStore(root);
    const release = await store.hold();
    try {
      let caught: unknown;
      try {
        await openProcessPlacement(root, 'direct');
      } catch (e) {
        caught = e;
      }
      expect(caught).toMatchObject({ reason: 'held' });
      const heldDecision = await resolveEngineV2StartupFailure({
        saved: 'direct', cleaned: true, ownedOpened: false, engineActive: true, error: caught, home: root,
      });
      expect(heldDecision.action).toBe('reject');
      expect(heldDecision.message).toContain('另一个进程占着虚拟机与网络配置');
      expect(heldDecision.message).toContain('network-topology.json');
      expect(heldDecision.message).toContain(resolve(root));
      expect(heldDecision.message).toContain('备份恢复');
      expect(heldDecision.message).toContain('本机网络');

      const damagedDecision = await resolveEngineV2StartupFailure({
        saved: 'direct', cleaned: true, ownedOpened: false, engineActive: true,
        error: new LockUnavailable('damaged'), home: root,
      });
      expect(damagedDecision.action).toBe('reject');
      expect(damagedDecision.message).toContain('network-topology.json');
      expect(damagedDecision.message).toContain(resolve(root));
      expect(damagedDecision.message).toContain('备份恢复');
      expect(damagedDecision.message).toContain('本机网络');
      expect(await readFile(file)).toEqual(raw);
    } finally {
      await release();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('非锁原因（如注册中心装配失败）且有绑定时拒绝启动，无绑定时照旧降级', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-pp-nonlock-'));
  try {
    const store = new TopologyStore(root);
    await store.write({
      version: 1,
      nodes: [{ id: 'n1', name: '节点一', source: 'manual', proxy: { type: 'socks5', server: '203.0.113.9', port: 1080 } }],
      subscriptions: [],
      namespaces: [{ id: 'ns1', name: '出口一', nodeId: 'n1' }],
      bindings: [{ kind: 'account', type: 'codex', accountId: 'a1', namespaceId: 'ns1' }],
    });
    const boundDecision = await resolveEngineV2StartupFailure({
      saved: 'direct', cleaned: true, ownedOpened: true, engineActive: false,
      error: new Error('registry assembly failed'), home: root,
    });
    expect(boundDecision.action).toBe('reject');
    expect(boundDecision.message).not.toContain('另一个进程占着虚拟机与网络配置');
    expect(boundDecision.message).toContain('仍有绑定');
    expect(boundDecision.message).toContain('codex:a1');
    expect(boundDecision.message).toContain('COSYEE_ENGINE_V2=off');

    await store.write({ version: 2, nodes: [], subscriptions: [], namespaces: [], bindings: [] });
    const emptyDecision = await resolveEngineV2StartupFailure({
      saved: 'direct', cleaned: true, ownedOpened: true, engineActive: false,
      error: new Error('registry assembly failed'), home: root,
    });
    expect(emptyDecision).toEqual({ action: 'fallback', message: expect.stringContaining('本次关闭新引擎重试') });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
