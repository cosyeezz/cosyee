import { afterAll, describe, expect, it } from 'vitest';
import { REQUIRED_CAPS, type CapabilityDecl } from '@cosyee/shared';
import { fault } from '../contract.js';
import { createMockFixture } from '../testing/mock-engine.js';
import {
  capabilitySkipNote, missingRequiredCapabilities, skipUnsupportedCapability,
} from './capabilities.js';
import { runEngineConformance } from './suite.js';

describe('能力声明与跳过判定', () => {
  const all = [...REQUIRED_CAPS].map((id) => ({ id, version: 1 }));

  it('未声明或已启用的能力不跳过，只有声明带 disabledReason 才跳过', () => {
    const declarations = new Map<string, CapabilityDecl>([
      ['tools', { id: 'tools', version: 1 }],
      ['skills', { id: 'skills', version: 2, disabledReason: '当前 CLI 版本过低' }],
    ]);
    expect(capabilitySkipNote(declarations, 'tools')).toBeUndefined();
    expect(capabilitySkipNote(new Map(), 'tools')).toBeUndefined();
    expect(capabilitySkipNote(declarations, 'mcp', 'tools')).toBeUndefined();
    expect(capabilitySkipNote(declarations, 'mcp', 'skills'))
      .toBe('skills 不可用：当前 CLI 版本过低');
    expect(capabilitySkipNote(new Map([
      ['tools', { id: 'tools', version: 1, disabledReason: '不可用' }],
    ]), 'skills', 'tools')).toBe('tools 不可用：不可用');
    const notes: string[] = [];
    const ctx = { skip(note?: string) { notes.push(note ?? ''); } };
    expect(skipUnsupportedCapability(ctx, declarations, 'tools')).toBe(false);
    expect(skipUnsupportedCapability(ctx, new Map(), 'skills')).toBe(false);
    expect(notes).toEqual([]);
    expect(skipUnsupportedCapability(ctx, declarations, 'tools', 'skills')).toBe(true);
    expect(notes).toEqual(['skills 不可用：当前 CLI 版本过低']);
  });

  it('缺少必备能力声明会被判失败，带 disabledReason 仍算已声明', () => {
    expect(missingRequiredCapabilities(all)).toEqual([]);
    expect(missingRequiredCapabilities(all.filter((item) => item.id !== 'tools'))).toEqual(['tools']);
    expect(missingRequiredCapabilities(all.filter((item) => item.id !== 'mcp' && item.id !== 'usage')))
      .toEqual(['mcp', 'usage']);
    const disabled = all.map((item) => item.id === 'skills'
      ? { ...item, disabledReason: '停用' }
      : item);
    expect(missingRequiredCapabilities(disabled)).toEqual([]);
  });
});

interface Stats {
  model: number;
  effort: number;
  systemPrompt: number;
  title: number;
  tools: number;
  skills: number;
  mcp: number;
}

function disabledFixture(disabled: readonly string[], stats: Stats) {
  return () => {
    const f = createMockFixture();
    const get = f.registry.get.bind(f.registry);
    f.registry.get = (async (id, machine) => {
      const engine = await get(id, machine);
      const describe = engine.describe.bind(engine);
      engine.describe = async () => {
        const d = await describe();
        return {
          ...d,
          capabilities: d.capabilities.map((c) => disabled.includes(c.id)
            ? { ...c, disabledReason: `${c.id} 测试停用` }
            : c),
        };
      };
      if (disabled.includes('tools')) {
        engine.tools = async () => { throw fault('UNSUPPORTED', 'tools 测试停用'); };
      }
      if (disabled.includes('skills')) {
        engine.skills = async () => { throw fault('UNSUPPORTED', 'skills 测试停用'); };
      }
      if (disabled.includes('mcp')) {
        engine.mcp = async () => { throw fault('UNSUPPORTED', 'mcp 测试停用'); };
      }
      const open = engine.open.bind(engine);
      engine.open = async (options) => {
        const session = await open(options);
        const configure = session.configure.bind(session);
        session.configure = async (patch) => {
          if (patch.model !== undefined) stats.model++;
          if (patch.effort !== undefined) stats.effort++;
          if (patch.systemPrompt !== undefined) stats.systemPrompt++;
          if (patch.title !== undefined) stats.title++;
          if (patch.resources?.tools) stats.tools++;
          if (patch.resources?.skills) stats.skills++;
          if (patch.resources?.mcp) stats.mcp++;
          for (const key of ['tools', 'skills', 'mcp'] as const) {
            if (patch.resources?.[key] !== undefined && disabled.includes(key)) {
              throw fault('UNSUPPORTED', `${key} 测试停用`);
            }
          }
          return configure(patch);
        };
        return session;
      };
      return engine;
    }) as typeof f.registry.get;
    return f;
  };
}

describe('声明 tools 与 skills 停用的夹具', () => {
  const stats: Stats = { model: 0, effort: 0, systemPrompt: 0, title: 0, tools: 0, skills: 0, mcp: 0 };

  runEngineConformance('停用能力套件', disabledFixture(['tools', 'skills'], stats));

  afterAll((suite) => {
    const outcomes: { name: string; skipped: boolean }[] = [];
    const visit = (task: { type?: string; name?: string; pending?: boolean; tasks?: readonly unknown[] }) => {
      if (task.type === 'test') {
        const state = (task as { result?: { state?: string } }).result?.state;
        outcomes.push({ name: task.name ?? '', skipped: task.pending === true || state === 'skip' });
      }
      for (const child of task.tasks ?? []) visit(child as typeof task);
    };
    visit(suite as unknown as Parameters<typeof visit>[0]);
    expect(outcomes).toHaveLength(41);
    expect(outcomes.filter((item) => item.skipped).map((item) => item.name).sort()).toEqual([
      'ToolPolicy 先 only 再禁用单项和 edit 类别，锁定工具保留、非锁定工具移除',
      'policy/setPolicy 的 Skill 默认值可覆盖，手动模式只在点名时加载，关闭后不加载',
      'unattended 从请求中移除 ask 和 plan，保留普通工具',
    ].sort());
    expect(outcomes.filter((item) => !item.skipped)).toHaveLength(38);
    expect(stats.model).toBeGreaterThan(0);
    expect(stats.effort).toBeGreaterThan(0);
    expect(stats.systemPrompt).toBeGreaterThan(0);
    expect(stats.title).toBeGreaterThan(0);
    expect(stats.tools).toBe(0);
    expect(stats.skills).toBe(0);
    expect(stats.mcp).toBeGreaterThan(0);
  });
});
