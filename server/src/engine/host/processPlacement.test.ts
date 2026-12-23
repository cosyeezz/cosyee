import { mkdtemp, readFile, rm, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { TopologyStore, type Configuration } from '../../egress/store.js';
import {
  decideEngineV2StartupFailure, openProcessPlacement, parsePlacement, processBindings,
} from './processPlacement.js';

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
    expect(decision.message).toContain('网络拓扑');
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
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
