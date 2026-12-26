import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import type { EngineAdapter, GuestInstall } from '../contract.js';
import { MAIN_ENGINE_IDS } from '@cosyee/shared';
import { ADAPTER_DECLARATIONS } from './declarations.js';
import { ACP_ENGINES, isAcpEngine, mainCaps, type EngineId } from '../types.js';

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

const standard = ['get_context_usage', 'get_settings', 'rename_session'];
const claude = ['apply_flag_settings', 'get_context_usage', 'get_settings', 'mcp_status', 'mcp_toggle', 'rename_session'];
const windows = ['measured', 'catalog'];

it('共享名单覆盖全部适配器，ACP 分组不含 Agy 和 Pi', () => {
  expect([...MAIN_ENGINE_IDS].sort()).toEqual(knownTypes);
  expect(ACP_ENGINES).toEqual(['codebuddy', 'dsh', 'kirocli']);
  expect(knownTypes.filter(isAcpEngine)).toEqual(['codebuddy', 'dsh', 'kirocli']);
});

it.each([
  ['claude', true, 'native', true, 'native', true, claude, windows],
  ['agy', true, false, true, 'host', true, standard, ['measured', 'catalog', 'inferred']],
  ['codex', true, 'native', true, 'host', true, standard, ['measured']],
  ['pi', true, 'fork', true, 'native', true, standard, windows],
  ['codebuddy', false, false, false, 'native', false, standard, windows],
  ['dsh', false, false, false, 'native', false, standard, windows],
  ['kirocli', false, false, false, 'native', false, standard, windows],
] as const)('%s 主会话能力和窗口触发来源保持原值', async (type, steer, rewind, fork, compact, images, controlRequests, sources) => {
  const { models, ...caps } = mainCaps(type as EngineId);
  expect(caps).toEqual({ steer, rewind, fork, compact, images, controlRequests });
  expect(await models()).toEqual([]);
  expect(ADAPTER_DECLARATIONS[type].triggerWindowSources).toEqual(sources);
  const adapter = (await loadAdapters()).find(a => a.type === type)!;
  const declared = (id: string) => adapter.capabilities.some(c => c.id === id && !c.disabledReason);
  expect(['steer', 'rewind', 'fork', 'compact', 'images'].map(declared)).toEqual([steer, !!rewind, fork, true, images]);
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
