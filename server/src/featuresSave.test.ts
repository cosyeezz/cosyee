import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bootFeatures, featureApi } from './features.js';
import { StateStore } from './workspaces.js';

describe('功能开关不再控制账号运行位置', () => {
  const dirs: string[] = [];
  const stores: StateStore[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    for (const s of stores.splice(0)) s.closeAccounts();
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });
  async function setup(placement?: string) {
    const dir = await mkdtemp(path.join(tmpdir(), 'cosyee-feat-save-'));
    dirs.push(dir);
    const file = path.join(dir, 'state.json');
    await writeFile(file, JSON.stringify({ features: { placement, observability: false } }));
    const store = new StateStore(file);
    stores.push(store);
    await store.load();
    const settings = bootFeatures(store, {}, {});
    return { store, settings, api: featureApi(store, settings), saved: async () => JSON.parse(await readFile(file, 'utf8')).features };
  }
  const update = { id: 'observability', enabled: true };
  it.each(['wsl2', 'direct', undefined])('旧设置 %s 只参与首次填充', async placement => {
    const { store, api, saved } = await setup(placement);
    expect(store.previousPlacement).toBe(placement);
    expect(await api()).not.toHaveProperty('placement');
    for (const body of [{ placement: 'direct' }, { placement: 'wsl2' }, { ...update, placement: 'wsl2' }, {}, { id: 'engineV2', enabled: true }]) {
      await expect(api(body)).rejects.toMatchObject({ status: 400 });
    }
    expect((await api(update)).features.observability).toMatchObject({ saved: true, active: false });
    expect(await saved()).toEqual({ observability: true });
  });
  it('并行保存被拒绝，失败后回滚并允许重试', async () => {
    const { store, api, settings } = await setup();
    vi.spyOn(store, 'idle').mockRejectedValueOnce(new Error('磁盘已满'));
    const first = api(update);
    await expect(api(update)).rejects.toMatchObject({ status: 409 });
    await expect(first).rejects.toThrow('磁盘已满');
    expect(settings.features.observability.saved).toBe(false);
    expect(store.state.features).toEqual({ observability: false });
    expect((await api(update)).features.observability.saved).toBe(true);
  });
});
