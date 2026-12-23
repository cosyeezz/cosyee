import { expect, it, vi } from 'vitest';
import { fakeAdapter } from './fake-adapter.js';
import { createHostTestRegistry } from './testing.js';

it('仅 Claude 无人值守一次性显式模型跳过重复查菜单，主会话和自动化不放宽', async () => {
  const f = fakeAdapter();
  const models = vi.fn(async () => [{ id: 'one', label: 'one', efforts: ['low'] }]);
  const registry = createHostTestRegistry([{ ...f.adapter, type: 'claude',
    async accounts() {
      return (await f.adapter.accounts()).map(a => ({ ...a, ref: { ...a.ref, type: 'claude' } }));
    },
    async createDriver(ctx) { return { ...await f.adapter.createDriver(ctx), models }; },
  }]);
  try {
    const engine = await registry.get('claude');
    const spec = { cwd: f.cwd, model: 'external-model', kind: 'oneshot', ephemeral: true, unattended: true };
    const session = await engine.open(spec);
    expect((await session.info()).model).toBe('external-model');
    await session.warm();
    await session.close();
    expect(models).not.toHaveBeenCalled();
    for (const patch of [{ kind: 'chat', ephemeral: false }, { kind: 'automation', ephemeral: false }, { unattended: false }]) {
      await expect(engine.open({ ...spec, ...patch })).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' });
    }
    expect(models).toHaveBeenCalledTimes(3);
  } finally { await registry.dispose(); }
});
