import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TopologyStore } from './egress/store.js';
import { openProcessPlacement } from './engine/host/processPlacement.js';
import { bootFeatures, featureApi } from './features.js';
import { StateStore } from './workspaces.js';

describe('运行位置与开关的读取和保存', () => {
  const dirs: string[] = [];
  const stores: StateStore[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const s of stores.splice(0)) s.closeAccounts();
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  async function setup(initial?: Record<string, unknown>, env = {}) {
    const dir = await mkdtemp(path.join(tmpdir(), 'cosyee-feat-save-'));
    dirs.push(dir);
    const stateFile = path.join(dir, 'state.json');
    if (initial) await writeFile(stateFile, JSON.stringify({ features: initial }));
    const store = new StateStore(stateFile);
    stores.push(store);
    await store.load();
    const settings = bootFeatures(store, {}, env);
    return { dir, stateFile, store, settings, api: featureApi(store, settings),
      saved: async () => JSON.parse(await readFile(stateFile, 'utf8')).features };
  }

  it.each([
    ['没有任何记录', undefined, 'direct'],
    ['以前开着新引擎，在虚拟机运行', { engineV2: true, placement: 'wsl2' }, 'wsl2'],
    ['以前开着新引擎，没选过位置', { engineV2: true }, 'direct'],
    ['以前关着新引擎，留着虚拟机设置', { engineV2: false, placement: 'wsl2' }, 'direct'],
    ['新版保存的虚拟机', { placement: 'wsl2' }, 'wsl2'],
    ['位置无效', { placement: 'cloud' }, 'direct'],
  ])('%s', async (_name, initial, place) => {
    const { settings } = await setup(initial);
    expect(settings.placement).toEqual({ saved: place, active: place });
  });

  it('保存位置时删掉两个旧开关，重启后才换位置，其他开关不受影响', async () => {
    const { api, saved, settings } = await setup({ engineV2: false, usageV2: true, placement: 'wsl2', observability: false });
    expect((await api({ placement: 'wsl2' })).placement).toEqual({ saved: 'wsl2', active: 'direct' });
    expect(await saved()).toEqual({ placement: 'wsl2', observability: false });
    await api({ id: 'observability', enabled: true });
    expect(await saved()).toEqual({ placement: 'wsl2', observability: true });
    expect(settings.features.observability).toEqual({ saved: true, active: false, locked: false });
  });

  it('旧环境变量不再起作用，各提醒一次', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { settings, api } = await setup({ placement: 'direct' }, { COSYEE_ENGINE_V2: 'wsl2:0.179.0:1.11.0', COSYEE_USAGE_V2: '0' });
    expect(settings.placement).toEqual({ saved: 'direct', active: 'direct' });
    expect(warn).toHaveBeenCalledTimes(2);
    for (const name of ['COSYEE_ENGINE_V2', 'COSYEE_USAGE_V2']) expect(warn).toHaveBeenCalledWith(expect.stringContaining(name));
    expect((await api({ placement: 'wsl2' })).placement.saved).toBe('wsl2');
  });

  it('参数不对返回 400，不写文件', async () => {
    const { api, saved } = await setup({ placement: 'direct' });
    for (const body of [{}, { placement: 'vm' }, { id: 'engineV2', enabled: true }, { id: 'usageV2', enabled: true }, { id: 'observability', enabled: 1 },
      { id: 'observability', enabled: true, placement: 'wsl2' }, { placement: 'wsl2', active: true }]) {
      await expect(api(body)).rejects.toMatchObject({ status: 400 });
    }
    expect(await saved()).toEqual({ placement: 'direct' });
  });

  it('写盘失败时恢复原值，之后仍能保存；保存期间再次保存返回 409', async () => {
    const { api, store, settings } = await setup({ engineV2: true, placement: 'wsl2' });
    let fail!: (error: Error) => void;
    vi.spyOn(store, 'idle').mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    const first = api({ placement: 'direct' });
    await expect(api({ id: 'observability', enabled: true })).rejects.toMatchObject({ status: 409 });
    fail(new Error('磁盘已满'));
    await expect(first).rejects.toThrow('磁盘已满');
    expect(settings.placement.saved).toBe('wsl2');
    expect(store.state.features).toEqual({ engineV2: true, placement: 'wsl2' });
    expect((await api({ placement: 'direct' })).placement.saved).toBe('direct');
  });

  it('还选着节点也能切回本机，只有那个账号不能用', async () => {
    const { dir, api } = await setup({ placement: 'wsl2' });
    await new TopologyStore(dir).write({
      version: 1, subscriptions: [], namespaces: [{ id: 'ns1', name: '出口一', nodeId: 'n1' }],
      nodes: [{ id: 'n1', name: 'N1', source: 'manual', proxy: { type: 'socks5', server: '203.0.113.1', port: 1080 } }],
      bindings: [{ kind: 'account', type: 'codex', accountId: 'a1', namespaceId: 'ns1' }],
    });
    expect((await api({ placement: 'direct' })).placement.saved).toBe('direct');
    const opened = await openProcessPlacement(dir, 'direct', {
      places: { placeOf: ref => (ref.accountId === 'a1' ? null : 'host') },
    });
    try {
      const at = (accountId: string) => opened.routing.bindings.namespaceOf({ machine: 'local', type: 'codex', accountId });
      expect([at('a1'), at('a2')]).toEqual(['', null]);
    } finally { await opened.close(); }
  });
});
