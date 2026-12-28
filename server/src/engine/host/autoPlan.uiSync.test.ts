import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { PermissionMode, SessionConfig } from '@cosyee/shared';
import type { RunnerHooks } from '../../claude/runnerTypes.js';
import { fakeAdapter } from '../runtime/fake-adapter.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { createV2MainEngine } from './mainEngine.js';

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of disposers.splice(0)) await fn();
});

async function until(check: () => boolean) {
  for (let i = 0; i < 300 && !check(); i++) await new Promise(r => setTimeout(r, 5));
  expect(check()).toBe(true);
}

function setup(viaHooks = false, ) {
  const base = fakeAdapter('local', true);
  const calls: boolean[] = [];
  const adapter = {
    ...base.adapter,
    type: 'claude',
    async accounts() {
      return (await base.adapter.accounts()).map(a => ({ ...a, ref: { ...a.ref, type: 'claude' } }));
    },
    async createDriver(ctx: Parameters<typeof base.adapter.createDriver>[0]) {
      const driver = await base.adapter.createDriver(ctx);
      const start = driver.start;
      driver.start = async (spec, emit) => {
        const live = await start(spec, emit);
        live.plan = async on => {
          calls.push(on);
          emit({ kind: 'settings', data: { permissionMode: on ? 'plan' : 'auto' } });
        };
        return live;
      };
      return driver;
    },
  };
  const registry = createHostTestRegistry([adapter], {
    database: join(process.env.COSYEE_HOME!, `cosyee-auto-ui-${randomUUID()}.sqlite`),
  });
  const savedModes: PermissionMode[] = [];
  const tempModes: PermissionMode[] = [];
  const config: SessionConfig = { model: 'one', effort: 'low', permissionMode: 'plan' };
  const hooks: RunnerHooks = {
    onEvent() {},
    onStatus() {},
    onSettings() {},
    onTurnEnd() {},
    onMode(mode) { savedModes.push(mode); },
    onExit() {},
    ...(viaHooks && { onTemporaryMode: (mode: PermissionMode) => tempModes.push(mode) }),
  };
  const sessionId = `s-${randomUUID()}`;
  const main = createV2MainEngine({
    engine: 'claude',
    accountId: 'a',
    init: { sessionId, cwd: base.cwd, isNew: false, config, hooks },
    open: async () => (await registry.get('claude')).open({ sessionId, cwd: base.cwd }),
    nativeId: () => undefined,
    ...(!viaHooks && { onTemporaryMode: (mode: PermissionMode) => tempModes.push(mode) }),
  });
  disposers.push(async () => {
    main.kill();
    await main.whenClosed();
    await registry.dispose();
  });
  return { base, registry, main, calls, savedModes, tempModes, config };
}

it('宿主层：临时自动回合只推临时界面模式，不调用 hooks.onMode、不改写保存配置', async () => {
  const { base, main, savedModes, tempModes, config } = setup();
  base.script([{ kind: 'gate', id: 'g' }, { kind: 'text', text: '完成' }]);
  await main.send('执行任务', config, 'run-1', 'later', undefined, 'system', true);
  await until(() => tempModes.includes('auto'));
  expect(main.autoTurn).toBe(true);
  expect(savedModes).toEqual([]);
  expect(main.config.permissionMode).toBe('plan');

  base.release('g');
  await until(() => tempModes.length === 2);
  expect(tempModes).toEqual(['auto', 'plan']);
  expect(savedModes).toEqual([]);
  expect(main.config.permissionMode).toBe('plan');
});

it('宿主层：临时自动中途驱动崩溃退出，临时界面回到 plan 且保存配置未改写', async () => {
  const { base, main, savedModes, tempModes, config } = setup();
  base.script([{ kind: 'gate', id: 'g' }, { kind: 'crash' }]);
  await main.send('执行任务', config, 'run-1', 'later', undefined, 'system', true);
  await until(() => tempModes.includes('auto'));
  expect(savedModes).toEqual([]);
  expect(main.config.permissionMode).toBe('plan');

  base.release('g');
  await until(() => main.exited);
  expect(tempModes).toEqual(['auto', 'plan']);
  expect(savedModes).toEqual([]);
  expect(main.config.permissionMode).toBe('plan');
});

it('宿主层：临时自动期间用户手动切到 auto，会转为正式配置并调用 hooks.onMode', async () => {
  const { base, main, savedModes, tempModes, config } = setup();
  base.script([{ kind: 'gate', id: 'g' }, { kind: 'text', text: '完成' }]);
  await main.send('执行任务', config, 'run-1', 'later', undefined, 'system', true);
  await until(() => tempModes.includes('auto'));
  expect(savedModes).toEqual([]);

  await main.configureLive({ permissionMode: 'auto' }, () => true);
  await until(() => savedModes.includes('auto'));
  expect(savedModes).toEqual(['auto']);
  expect(main.config.permissionMode).toBe('auto');

  base.release('g');
  await until(() => main.status === 'idle');
  expect(main.config.permissionMode).toBe('auto');
});

it('宿主层：没有传 onTemporaryMode 选项时走 hooks.onTemporaryMode（Manager 接线路径）', async () => {
  const { base, main, savedModes, tempModes, config } = setup(true);
  base.script([{ kind: 'gate', id: 'g' }, { kind: 'text', text: '完成' }]);
  await main.send('执行任务', config, 'run-1', 'later', undefined, 'system', true);
  await until(() => tempModes.includes('auto'));
  base.release('g');
  await until(() => tempModes.length === 2);
  expect(tempModes).toEqual(['auto', 'plan']);
  expect(savedModes).toEqual([]);
  expect(main.config.permissionMode).toBe('plan');
});
