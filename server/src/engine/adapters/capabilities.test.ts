import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import type { EngineAdapter, GuestInstall } from '../contract.js';
import { mainCaps, type EngineId } from '../types.js';

const install: GuestInstall = { kind: 'npm', package: 'fixture', bin: 'fixture', version: '1' };
const adaptersDir = path.dirname(fileURLToPath(import.meta.url));

/** 兼容 HostOptions、ClaudeOptions 与 ACP AdapterOptions 的最小测试替身，不启动真实 CLI。 */
function fixtureOptions() {
  const accounts = Object.assign(async () => [], {
    list: (_o?: { probe?: boolean }) => ({ list: [] }),
    accountFor: () => null,
    listAsync: async () => ({ list: [] }),
    activeId: () => 'default',
    subagentClaudeId: () => 'default',
    dirFor: () => null,
    sessionAccountState: (id: string) => ({ id, missing: false }),
  });
  return {
    machine: 'local',
    accounts,
    install: async () => install,
    guest: install,
    version: async () => '1.0.0',
    baseHome: path.join(tmpdir(), 'cosyee-capability-fixture'),
    cli: { command: 'fixture' },
    instances: { forAccount: async () => { throw new Error('unused'); } },
  };
}

// 已知类型只限定覆盖下限，新增适配器仍由目录枚举自动纳入。
const knownTypes = ['agy', 'claude', 'codebuddy', 'codex', 'dsh', 'kirocli', 'pi'];

async function loadAdapters() {
  const dirs = readdirSync(adaptersDir, { withFileTypes: true })
    .filter(e => e.isDirectory() && existsSync(path.join(adaptersDir, e.name, 'index.ts')))
    .map(e => e.name)
    .sort();
  expect(dirs).toEqual(expect.arrayContaining(knownTypes));
  const adapters: EngineAdapter[] = [];
  for (const dir of dirs) {
    const mod = await import(`./${dir}/index.ts`) as Record<string, unknown>;
    const factories = Object.entries(mod).filter(([key, value]) =>
      /^create\w*Adapter$/.test(key) && typeof value === 'function');
    expect(factories.length, `${dir} 缺少适配器工厂`).toBeGreaterThan(0);
    for (const [key, factory] of factories) {
      const adapter = (factory as (o: unknown) => EngineAdapter)(fixtureOptions());
      expect(adapter.type, `${dir}.${key}`).toBe(dir);
      adapters.push(adapter);
    }
  }
  expect(adapters.map(a => a.type).sort()).toEqual(dirs);
  return adapters;
}

it.each(knownTypes)('%s 作主会话时的能力与适配器声明一致', async type => {
  const adapter = (await loadAdapters()).find(a => a.type === type)!;
  const declared = (id: string) => adapter.capabilities.some(c => c.id === id && !c.disabledReason);
  const caps = mainCaps(type as EngineId);
  expect({ steer: caps.steer, rewind: !!caps.rewind, fork: caps.fork, compact: !!caps.compact, images: caps.images })
    .toEqual({ steer: declared('steer'), rewind: declared('rewind'), fork: declared('fork'), compact: declared('compact'), images: declared('images') });
});

it('自动枚举所有已注册适配器，login 能力声明与实际实现一致', async () => {
  const adapters = await loadAdapters();
  for (const adapter of adapters) {
    const declared = adapter.capabilities.some(c => c.id === 'login');
    const implemented = typeof adapter.login === 'function';
    expect(declared, `${adapter.type} 声明与实现不一致`).toBe(implemented);
  }
  const byType = new Map(adapters.map(a => [a.type, a]));
  for (const type of knownTypes) {
    expect(byType.has(type), type).toBe(true);
  }
  expect(byType.get('claude')?.capabilities.some(c => c.id === 'login')).toBe(true);
  expect(byType.get('codex')?.capabilities.some(c => c.id === 'login')).toBe(true);
  expect(byType.get('agy')?.capabilities.some(c => c.id === 'login')).toBe(true);
  for (const type of ['pi', 'codebuddy', 'dsh', 'kirocli']) {
    expect(byType.get(type)!.login, type).toBeUndefined();
  }
});
