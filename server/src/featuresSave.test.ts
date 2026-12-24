import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TOPOLOGY_ROUTES, type TopologyBinding, type TopologyImpact, type TopologyView } from '@cosyee/shared';
import { TopologyStore, type Configuration } from './egress/store.js';
import { TopologyService } from './egress/topology.js';
import { openProcessPlacement, openProcessTopology } from './engine/host/processPlacement.js';
import { bootFeatures, featureApi } from './features.js';
import { HttpError, StateStore } from './workspaces.js';

function makeConfig(bindings: TopologyBinding[], version = 1): Configuration {
  return {
    version,
    nodes: [{ id: 'n1', name: 'N1', source: 'manual', proxy: { type: 'socks5', server: '203.0.113.1', port: 1080 } }],
    subscriptions: [],
    namespaces: [{ id: 'ns1', name: '出口一', nodeId: 'n1' }],
    bindings,
  };
}

describe('featureApi 保存检查与完整解绑链路', () => {
  const dirs: string[] = [];
  const stores: StateStore[] = [];

  afterEach(async () => {
    for (const s of stores.splice(0)) s.closeAccounts();
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  async function setup(initial?: { engineV2?: boolean; placement?: 'direct' | 'wsl2' }) {
    const dir = await mkdtemp(path.join(tmpdir(), 'cosyee-feat-save-'));
    dirs.push(dir);
    const stateFile = path.join(dir, 'state.json');
    if (initial) {
      await writeFile(stateFile, JSON.stringify({ features: initial }));
    }
    const store = new StateStore(stateFile);
    stores.push(store);
    await store.load();
    const features = bootFeatures(store, {}, {});
    const topoStore = new TopologyStore(dir);
    return { dir, stateFile, store, features, topoStore };
  }

  it('有账号绑定时切本机和关闭新引擎均被拒，磁盘与内存不变，其他开关仍可保存', async () => {
    const { stateFile, store, features, topoStore } = await setup({ engineV2: true, placement: 'wsl2' });
    await topoStore.write(makeConfig([
      { kind: 'account', type: 'codex', accountId: 'a1', namespaceId: 'ns1' },
      { kind: 'account', type: 'pi', accountId: 'p2', namespaceId: 'ns1' },
    ]));
    const api = featureApi(store, features, {
      topologyStore: topoStore,
      resolveMemberLabels: async () => new Map([['account:codex:a1', '工作号']]),
    });
    const beforeDisk = await readFile(stateFile, 'utf8');

    await expect(api({ id: 'engineV2', enabled: true, placement: 'direct' })).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(409);
      expect((err as HttpError).message).toContain('工作号');
      expect((err as HttpError).message).toContain('pi:p2');
      expect((err as HttpError).message).toContain('虚拟机与网络');
      return true;
    });
    await expect(api({ id: 'engineV2', enabled: false })).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(409);
      expect((err as HttpError).message).toContain('工作号');
      return true;
    });

    expect(await readFile(stateFile, 'utf8')).toBe(beforeDisk);
    expect(features.engineV2.saved).toBe(true);
    expect(features.engineV2.placement.saved).toBe('wsl2');
    expect(store.state.features).toEqual({ engineV2: true, placement: 'wsl2' });

    // writing 占位已释放，其他开关不受影响且能正常保存
    const res = await api({ id: 'usageV2', enabled: true });
    expect(res.features.usageV2.saved).toBe(true);
  });

  it('有浏览器绑定和混合绑定时均被拒，提示列出账号和浏览器并在数量多时截断显示总数', async () => {
    const { store, features, topoStore } = await setup({ engineV2: true, placement: 'wsl2' });
    await topoStore.write(makeConfig([
      { kind: 'browser', profileId: 'prof-1', namespaceId: 'ns1' },
    ]));
    const api = featureApi(store, features, {
      topologyStore: topoStore,
      resolveMemberLabels: async () => new Map([
        ['browser:prof-1', '主浏览器'],
        ['account:codex:a1', '工作号'],
      ]),
    });

    await expect(api({ id: 'engineV2', enabled: true, placement: 'direct' })).rejects.toThrow(/浏览器（主浏览器）/);
    await expect(api({ id: 'engineV2', enabled: false })).rejects.toThrow(/浏览器（主浏览器）/);

    // 账号和浏览器混合，且账号超过 5 个时截断并写总数
    await topoStore.write(makeConfig([
      { kind: 'account', type: 'codex', accountId: 'a1', namespaceId: 'ns1' },
      { kind: 'account', type: 'codex', accountId: 'a2', namespaceId: 'ns1' },
      { kind: 'account', type: 'codex', accountId: 'a3', namespaceId: 'ns1' },
      { kind: 'account', type: 'codex', accountId: 'a4', namespaceId: 'ns1' },
      { kind: 'account', type: 'codex', accountId: 'a5', namespaceId: 'ns1' },
      { kind: 'account', type: 'codex', accountId: 'a6', namespaceId: 'ns1' },
      { kind: 'browser', profileId: 'prof-1', namespaceId: 'ns1' },
      { kind: 'browser', profileId: 'prof-2', namespaceId: 'ns1' },
    ], 2));

    await expect(api({ id: 'engineV2', enabled: true, placement: 'direct' })).rejects.toSatisfy((err: unknown) => {
      const msg = (err as Error).message;
      expect(msg).toContain('账号（工作号');
      expect(msg).toContain('等共 6 个');
      expect(msg).toContain('浏览器（主浏览器、browser:prof-2）');
      return true;
    });
  });

  it('拓扑损坏时切本机和关闭新引擎均被拒；改为虚拟机和无绑定不受影响', async () => {
    const { dir, stateFile, store, features, topoStore } = await setup({ engineV2: true, placement: 'direct' });
    const topoFile = path.join(dir, 'network-topology.json');
    await writeFile(topoFile, '{broken');
    const beforeDisk = await readFile(stateFile, 'utf8');
    const api = featureApi(store, features, { topologyStore: topoStore });

    await expect(api({ id: 'engineV2', enabled: false })).rejects.toThrow(/network-topology\.json/);
    await expect(api({ id: 'engineV2', enabled: true, placement: 'direct' })).rejects.toThrow(/network-topology\.json/);
    expect(await readFile(stateFile, 'utf8')).toBe(beforeDisk);
    expect(features.engineV2.saved).toBe(true);

    // 改为虚拟机不检查拓扑
    const vmRes = await api({ id: 'engineV2', enabled: true, placement: 'wsl2' });
    expect(vmRes.features.engineV2.placement.saved).toBe('wsl2');

    // 恢复为空拓扑（无绑定）后切回本机和关闭均成功
    await writeFile(topoFile, JSON.stringify(makeConfig([], 1)));
    const directRes = await api({ id: 'engineV2', enabled: true, placement: 'direct' });
    expect(directRes.features.engineV2.placement.saved).toBe('direct');
    const offRes = await api({ id: 'engineV2', enabled: false });
    expect(offRes.features.engineV2.saved).toBe(false);
  });

  it('拓扑检查在 writing 占位之内，并发保存被 409 拒绝', async () => {
    const { store, features } = await setup({ engineV2: true, placement: 'wsl2' });
    let releaseRead!: () => void;
    const reading = new Promise<void>(resolve => { releaseRead = resolve; });
    const api = featureApi(store, features, {
      topologyStore: {
        async read() {
          await reading;
          return makeConfig([]);
        },
      },
    });
    const first = api({ id: 'engineV2', enabled: true, placement: 'direct' });
    await expect(api({ id: 'usageV2', enabled: true })).rejects.toMatchObject({ status: 409 });
    releaseRead();
    await expect(first).resolves.toMatchObject({ features: { engineV2: { placement: { saved: 'direct' } } } });
  });

  it('完整一条：有账号和浏览器绑定 → 切本机被拒 → readOnly 解除 → 切本机成功 → openProcessPlacement(direct) 能打开', async () => {
    const { dir, store, features, topoStore } = await setup({ engineV2: true, placement: 'wsl2' });
    await topoStore.write(makeConfig([
      { kind: 'account', type: 'codex', accountId: 'a1', namespaceId: 'ns1' },
      { kind: 'browser', profileId: 'p1', namespaceId: 'ns1' },
    ]));
    const api = featureApi(store, features, { topologyStore: topoStore });

    // 1. 切本机被拒
    await expect(api({ id: 'engineV2', enabled: true, placement: 'direct' })).rejects.toMatchObject({ status: 409 });

    // 2. 非虚拟机模式（readOnly）下解除账号和浏览器绑定
    const { topology } = await openProcessTopology(dir, {
      accounts: async () => [{
        ref: { machine: 'local', type: 'codex', accountId: 'a1' },
        label: '工作号', groupLabel: 'Codex', state: 'ready', isDefault: true,
      }],
      browsers: {
        list: async () => [{ profileId: 'p1', label: '主浏览器', tabs: 0 }],
        byProfiles: async () => [],
        stop: async () => {},
        onChange: () => () => {},
      },
    }, false, topoStore);
    try {
      const changes = [
        { op: 'bind', member: { kind: 'account', type: 'codex', accountId: 'a1' }, namespaceId: null },
        { op: 'bind', member: { kind: 'browser', profileId: 'p1' }, namespaceId: null },
      ];
      const preview = await topology.handle('POST', TOPOLOGY_ROUTES.preview, { version: 1, changes });
      expect(preview.status).toBe(200);
      const impact = preview.body as TopologyImpact;
      expect(impact.warnings).toContain('解除后该账号走本机网络');
      expect(impact.warnings).toContain('解除后该浏览器走本机网络');

      const applied = await topology.handle('POST', TOPOLOGY_ROUTES.apply, { version: 1, changes, token: impact.token });
      expect(applied.status).toBe(200);
      expect((applied.body as TopologyView).version).toBe(2);
    } finally {
      await topology.close();
    }

    // 3. 重新保存本机成功
    const saved = await api({ id: 'engineV2', enabled: true, placement: 'direct' });
    expect(saved.features.engineV2.placement.saved).toBe('direct');

    // 4. openProcessPlacement(home, 'direct') 能正常打开
    const opened = await openProcessPlacement(dir, 'direct');
    try {
      expect(opened.routing.bindings.namespaceOf({ machine: 'local', type: 'codex', accountId: 'a1' })).toBeNull();
    } finally {
      await opened.close();
    }
  });
});
