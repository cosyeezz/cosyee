// 验证 LocalEngine.open 未指定模型时优先选 isDefault: true，
// 缺失 isDefault 标记时回退到第一个模型，显式传入 model 时按指定模型开会话。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REQUIRED_CAPS, type EngineModel } from '@cosyee/shared';
import { fault, type EngineAdapter } from '../contract.js';
import { createHostTestRegistry } from '../runtime/testing.js';

let tmp: string;
const cleanups: Array<() => Promise<void> | void> = [];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-def-model-'));
});

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  expect(path.dirname(tmp)).toBe(os.tmpdir());
  expect(path.basename(tmp)).toMatch(/^cosyee-def-model-/);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function createModelAdapter(type: string, models: EngineModel[]): EngineAdapter {
  return {
    type,
    label: type,
    icon: 'test',
    history: 'runtime',
    capabilities: REQUIRED_CAPS.map(id => ({ id, version: 1 })),
    async accounts() {
      return [{ ref: { machine: 'local', type, accountId: 'a1' }, label: 'A1', state: 'ready', isDefault: true }];
    },
    async defaultAccount() { return 'a1'; },
    async site() { return { home: tmp, env: {}, mounts: [] }; },
    async guestInstall() { throw fault('UNSUPPORTED', '不安装'); },
    async createDriver() {
      return {
        async probe() { return { available: true }; },
        async models() { return models; },
        async inventory() { return { tools: [], mcp: [] }; },
        async start() { throw fault('UNSUPPORTED', '本例不启动进程'); },
        async release() {},
        async dispose() {},
      };
    },
  };
}

describe('未指定模型时选默认模型', () => {
  it('未传 model 时优先选 isDefault: true，无标记时回退到首个模型，显式传入时按指定模型开会话', async () => {
    const cwd = path.join(tmp, 'work-model');
    fs.mkdirSync(cwd, { recursive: true });
    const withDefault = createModelAdapter('m_default', [
      { id: 'alpha', label: 'Alpha', images: false, efforts: [] },
      { id: 'beta', label: 'Beta', images: false, efforts: [], isDefault: true },
    ]);
    const withoutDefault = createModelAdapter('m_first', [
      { id: 'first', label: 'First', images: false, efforts: [] },
      { id: 'second', label: 'Second', images: false, efforts: [] },
    ]);

    const registry = createHostTestRegistry([withDefault, withoutDefault], { database: ':memory:' });
    cleanups.push(() => registry.dispose());

    const e1 = await registry.get('m_default');
    const sDefault = await e1.open({ cwd });
    expect((await sDefault.info()).model).toBe('beta');

    const sExplicit = await e1.open({ cwd, model: 'alpha' });
    expect((await sExplicit.info()).model).toBe('alpha');

    const e2 = await registry.get('m_first');
    const sFirst = await e2.open({ cwd });
    expect((await sFirst.info()).model).toBe('first');

    await sDefault.close();
    await sExplicit.close();
    await sFirst.close();
  });
});
