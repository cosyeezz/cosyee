import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SUBAGENTS,
  canonicalCosyeeToolName,
  filterDisabledToolsForEngine,
  isFixedBuiltinTool,
  isHostBlockedTool,
  isLockedTool,
  isToolApplicableToEngine,
  type SubagentConfig,
  type ToolProfile,
} from '@cosyee/shared';
import { buildToolCatalog, hostBridgeTools, staticEngineTools } from './engine/kit/catalog.js';
import { applyToolPatch, sameProfile, ToolProfiles, type ToolProfileState } from './toolProfiles.js';

function makeProfile(over: Partial<ToolProfile> = {}): ToolProfile {
  return {
    subagents: structuredClone(over.subagents ?? DEFAULT_SUBAGENTS),
    disabledTools: [...(over.disabledTools ?? [])],
    disabledAgents: [...(over.disabledAgents ?? [])],
  };
}

function makeStore(
  legacy: { subagents?: SubagentConfig; disabledTools?: string[]; disabledAgents?: string[] | ToolProfile['disabledAgents'] } = {},
  max = 2000,
) {
  const state = ToolProfiles.migrate(legacy);
  const save = vi.fn();
  const store = new ToolProfiles(state, save, max);
  return { state, save, store };
}

describe('applyToolPatch', () => {
  it('不修改入参 profile 和 patch，并深拷贝 subagents', () => {
    const base = makeProfile({ disabledTools: ['WebFetch'], disabledAgents: ['Explore'] });
    const nextSub: SubagentConfig = {
      delegate: { default: { backend: 'agy', group: 'agy', model: null, effort: null } },
    };
    const patch = { subagents: nextSub, tools: { Bash: false }, agents: { Plan: false } };

    const out = applyToolPatch(base, patch);
    nextSub.delegate.default = { backend: 'claude', group: 'claude', model: 'haiku', effort: null };
    out.disabledTools.push('Read');

    expect(base.disabledTools).toEqual(['WebFetch']);
    expect(base.disabledAgents).toEqual(['Explore']);
    expect(out.subagents.delegate.default?.group).toBe('agy');
    expect(out.disabledAgents).toEqual(['Explore', 'Plan']);
  });

  it('保持原有顺序、新停用项追加末尾并去重，启用时移除', () => {
    const base = makeProfile({
      disabledTools: ['WebFetch', 'Bash'],
      disabledAgents: ['Explore', 'Plan'],
    });
    const out = applyToolPatch(base, {
      tools: { WebFetch: false, Read: false, Bash: true, Grep: false },
      agents: { Explore: true, custom: false, Plan: false, reviewer: false },
    });
    expect(out.disabledTools).toEqual(['WebFetch', 'Read', 'Grep']);
    expect(out.disabledAgents).toEqual(['Plan', 'custom', 'reviewer']);
  });

  it('应用快照时不再展开旧格式 agents { delegate, native }', () => {
    const base = makeProfile({ disabledAgents: ['Plan'] });
    const out = applyToolPatch(base, {
      agents: { delegate: { Plan: true, reviewer: false }, native: { Explore: false } } as unknown as Record<string, boolean>,
    });
    expect(out.disabledAgents).toEqual(['Plan']);
    const nativeOnly = applyToolPatch(base, {
      agents: { native: { Explore: false } } as unknown as Record<string, boolean>,
    });
    expect(nativeOnly.disabledAgents).toEqual(['Plan']);
  });

  it('代理工具分别启停，同一工具的裸名与规范名去重', () => {
    const base = makeProfile({ disabledTools: ['WebFetch', 'AgentAppend', 'mcp__cosyee__AgentAppend', 'AgentResult'] });
    const r1 = applyToolPatch(base, { tools: { AgentStart: true, AgentCancel: false } });
    expect(r1.disabledTools).toEqual(['WebFetch', 'mcp__cosyee__AgentAppend', 'mcp__cosyee__AgentResult', 'mcp__cosyee__AgentCancel']);
    const all = ['AgentList', 'AgentStart', 'AgentAppend', 'AgentCancel', 'AgentResult'];
    const r2 = applyToolPatch(makeProfile({ disabledTools: all }), { tools: { AgentStart: true } });
    expect(r2.disabledTools).toEqual(['AgentList','AgentAppend','AgentCancel','AgentResult'].map(canonicalCosyeeToolName));
  });
});

describe('sameProfile', () => {
  it('按集合比较 disabled 列表、深比较 subagents', () => {
    const a = makeProfile({
      subagents: {
        delegate: { default: null, agents: { research: { backend: 'claude', group: 'claude', model: 'haiku', effort: null } } },
      },
      disabledTools: ['Bash', 'WebFetch', 'Bash'],
      disabledAgents: ['Plan', 'Explore', 'a', 'b'],
    });
    const b = makeProfile({
      subagents: {
        delegate: {
          default: null,
          agents: { research: { group: 'claude', backend: 'claude', effort: null, model: 'haiku' } },
        },
      },
      disabledTools: ['WebFetch', 'Bash'],
      disabledAgents: ['Explore', 'Plan', 'b', 'a'],
    });
    expect(sameProfile(a, b)).toBe(true);

    const diffDelegate = applyToolPatch(a, { agents: { c: false } });
    expect(sameProfile(a, diffDelegate)).toBe(false);

    const c = applyToolPatch(a, { tools: { Read: false } });
    expect(sameProfile(a, c)).toBe(false);

    const d = applyToolPatch(a, {
      subagents: {
        delegate: {
          ...a.subagents.delegate,
          default: { backend: 'claude', group: 'claude', model: null, effort: null },
        },
      },
    });
    expect(sameProfile(a, d)).toBe(false);
  });
});

describe('ToolProfiles', () => {
  it('commit(new) 保留旧会话为 legacy，新草稿用最新；无变化时复用 id', () => {
    const { state, save, store } = makeStore({ disabledTools: ['WebFetch'] });
    const p0Id = store.current().id;

    // 无变化提交：复用 id
    const same = store.commit({ tools: { WebFetch: false } }, 'new');
    expect(same.id).toBe(p0Id);
    expect(state.legacyProfile).toBeNull();
    expect(save).toHaveBeenCalledTimes(1);

    // 第一次变更：legacy 指向 p0，current 指向新 id
    const p1 = store.commit({ tools: { Bash: false } }, 'new');
    expect(p1.id).not.toBe(p0Id);
    expect(state.legacyProfile).toBe(p0Id);
    expect(store.current().id).toBe(p1.id);
    expect(store.resolve('old-session', false)).toBe(p0Id);
    expect(store.resolve('draft-session', true)).toBe(p1.id);

    // 第二次变更：legacy 仍保持 p0，未被引用的 p1 会被 gc 回收
    const p2 = store.commit({ tools: { Read: false } }, 'new');
    expect(state.legacyProfile).toBe(p0Id);
    expect(store.current().id).toBe(p2.id);
    expect(state.toolProfiles[p1.id]).toBeUndefined();
    expect(store.resolve('old-session', false)).toBe(p0Id);
    expect(store.resolve('draft-session', true)).toBe(p2.id);
  });

  it('commit(live) 清空 sessionProfiles 和 legacyProfile，并回收旧快照', () => {
    const { state, store } = makeStore();
    const p0Id = store.current().id;
    const p1 = store.commit({ tools: { Bash: false } }, 'new');
    store.bind('s1', p0Id);
    store.bind('s2', p1.id);

    const p2 = store.commit({ tools: { Read: false } }, 'live');
    expect(state.legacyProfile).toBeNull();
    expect(state.sessionProfiles).toEqual({});
    expect(Object.keys(state.toolProfiles)).toEqual([p2.id]);
    expect(store.resolve('s1', false)).toBe(p2.id);
    expect(store.resolve('s2', false)).toBe(p2.id);
    expect(store.isBound('s1')).toBe(false);
  });

  it('commit(session) 缺少 sessionId 抛错；有 sessionId 时更新 current 并绑定该会话', () => {
    const { state, store } = makeStore();
    const p0Id = store.current().id;

    expect(() => store.commit({ tools: { Bash: false } }, 'session')).toThrow();

    const p1 = store.commit({ tools: { Bash: false } }, 'session', 's1');
    expect(state.legacyProfile).toBe(p0Id);
    expect(state.currentProfile).toBe(p1.id);
    expect(store.isBound('s1')).toBe(true);
    expect(store.resolve('s1', false)).toBe(p1.id);
    expect(store.resolve('s2', false)).toBe(p0Id);

    // 即使补丁未改变 current，也应把旧会话绑定到 current
    const same = store.commit({}, 'session', 's2');
    expect(same.id).toBe(p1.id);
    expect(store.resolve('s2', false)).toBe(p1.id);
  });

  it('bind 按 LRU 上限淘汰最早的会话绑定', () => {
    const { state, save, store } = makeStore({}, 3);
    const p0Id = store.current().id;

    store.bind('s1', p0Id);
    store.bind('s2', p0Id);
    store.bind('s3', p0Id);
    // 重新绑定 s1 使其变为最新，s2 变为最旧
    store.bind('s1', p0Id);
    store.bind('s4', p0Id);

    expect(Object.keys(state.sessionProfiles)).toEqual(['s3', 's1', 's4']);
    expect(store.isBound('s2')).toBe(false);
    expect(store.isBound('s1')).toBe(true);
    expect(save).toHaveBeenCalledTimes(5);
  });

  it('get 遇到未知 id 退回 current；gc 仅删除无引用快照且无变化时不 save', () => {
    const { state, save, store } = makeStore({ disabledTools: ['Bash'] });
    const cur = store.current();
    expect(store.get('nonexistent')).toEqual(cur.profile);

    // 无垃圾时 gc 不调用 save
    store.gc();
    expect(save).not.toHaveBeenCalled();

    // 手动塞入孤儿快照后 gc 清理并调用 save
    state.toolProfiles.orphan = makeProfile({ disabledTools: ['Read'] });
    store.gc();
    expect(state.toolProfiles.orphan).toBeUndefined();
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('migrate 丢弃平铺字段与快照里的分组名单，并清理 existing 中指向未知快照的引用', () => {
    const fromLegacy = ToolProfiles.migrate({ disabledTools: ['WebFetch'], disabledAgents: ['Explore'] });
    expect(fromLegacy.currentProfile).toBe('p0');
    expect(fromLegacy.legacyProfile).toBeNull();
    expect(fromLegacy.sessionProfiles).toEqual({});
    expect(fromLegacy.toolProfiles.p0).toEqual({
      subagents: DEFAULT_SUBAGENTS,
      disabledTools: ['WebFetch'],
      disabledAgents: ['Explore'],
    });

    const legacyObj = ToolProfiles.migrate({
      disabledAgents: { native: ['Explore'], delegate: ['Plan'] } as unknown as ToolProfile['disabledAgents'],
    });
    expect(legacyObj.toolProfiles.p0.disabledAgents).toEqual([]);

    const partial: Partial<ToolProfileState> = {
      toolProfiles: {
        p1: {
          subagents: DEFAULT_SUBAGENTS,
          disabledTools: ['Bash'],
          disabledAgents: { native: ['Explore'], delegate: ['Plan'] } as unknown as ToolProfile['disabledAgents'],
        },
      },
      currentProfile: 'p1',
      legacyProfile: 'missing-legacy',
      sessionProfiles: { s1: 'p1', s2: 'missing-profile' },
    };
    const migrated = ToolProfiles.migrate({}, partial);
    expect(migrated.currentProfile).toBe('p1');
    expect(migrated.legacyProfile).toBeNull();
    expect(migrated.sessionProfiles).toEqual({ s1: 'p1' });
    expect(migrated.toolProfiles.p1.disabledAgents).toEqual([]);

    // existing 的 currentProfile 找不到时回退到 legacy 迁移
    const fallback = ToolProfiles.migrate({ disabledTools: ['Read'] }, {
      toolProfiles: {},
      currentProfile: 'ghost',
    });
    expect(fallback.currentProfile).toBe('p0');
    expect(fallback.toolProfiles.p0.disabledTools).toEqual(['Read']);
  });
});

describe('lockedTools 与 catalog', () => {
  it('四引擎锁定工具、固定内置与宿主永久封禁判定及名称归一化', () => {
    // 名称归一化
    for (const engine of ['claude', 'codex', 'pi', 'agy'] as const) {
      expect(filterDisabledToolsForEngine(['organize_decision', 'mcp_cosyee_organize_decision'], engine))
        .toEqual(['mcp__cosyee__organize_decision']);
    }
    expect(canonicalCosyeeToolName('mcp_cosyee_record_decision')).toBe('mcp__cosyee__record_decision');
    expect(canonicalCosyeeToolName('vault_save')).toBe('mcp__cosyee__vault_save');
    expect(canonicalCosyeeToolName('mcp_cosyee_Skill')).toBe('Skill');
    expect(canonicalCosyeeToolName('mcp__cosyee__AskUserQuestion')).toBe('AskUserQuestion');
    expect(canonicalCosyeeToolName('mcp__github__search')).toBe('mcp__github__search');
    expect(canonicalCosyeeToolName('read_file')).toBe('read_file');

    // 通用宿主桥锁定，不包含可单独停用的代理工具
    expect(isLockedTool('AgentAppend')).toBe(false);
    for (const n of ['Skill', 'mcp_cosyee_Skill', 'request_compaction']) {
      expect(isLockedTool(n)).toBe(true);
      expect(isLockedTool(n, 'agy')).toBe(true);
      expect(isLockedTool(n, 'pi')).toBe(true);
      expect(isLockedTool(n, 'codex')).toBe(true);
    }

    // agy 固定内置工具同时满足 isFixedBuiltinTool 与 isLockedTool
    expect(isFixedBuiltinTool('ask_question', 'agy')).toBe(true);
    expect(isLockedTool('ask_question', 'agy')).toBe(true);
    expect(isFixedBuiltinTool('read_file', 'agy')).toBe(false);
    expect(isLockedTool('read_file', 'agy')).toBe(true);

    // pi 的 ls 不锁定
    expect(isLockedTool('ls', 'pi')).toBe(false);
    expect(isLockedTool('read', 'pi')).toBe(true);

    // codex 原生锁定
    for (const n of ['exec_command', 'write_stdin', 'apply_patch', 'web_search', 'view_image']) {
      expect(isLockedTool(n, 'codex')).toBe(true);
    }

    // agy 宿主永久封禁
    for (const n of ['invoke_subagent', 'swarm', 'run_workflow', 'enter_plan_mode', 'submit_plan']) {
      expect(isHostBlockedTool(n, 'agy')).toBe(true);
      expect(isHostBlockedTool(n)).toBe(true);
      expect(isToolApplicableToEngine(n, 'agy')).toBe(false);
    }
  });

  it('filterDisabledToolsForEngine 按引擎过滤无关项、锁定项与封禁项', () => {
    const dirty = [
      'ls',
      'NotebookEdit',
      'AskUserQuestion',
      'mcp_cosyee_record_decision',
      'Bash',
      'read_file',
      'invoke_subagent',
      'AgentAppend',
      'mcp__github__search',
    ];
    expect(filterDisabledToolsForEngine(dirty, 'agy')).toEqual(['mcp__cosyee__record_decision', 'mcp__cosyee__AgentAppend']);
    expect(filterDisabledToolsForEngine(dirty, 'pi')).toEqual(['ls', 'AskUserQuestion', 'mcp__cosyee__record_decision', 'mcp__cosyee__AgentAppend']);
    expect(filterDisabledToolsForEngine(dirty, 'codex')).toEqual([
      'AskUserQuestion',
      'mcp__cosyee__record_decision',
      'mcp__cosyee__AgentAppend',
      'mcp__github__search',
    ]);
    expect(filterDisabledToolsForEngine(dirty, 'claude')).toEqual([
      'NotebookEdit',
      'AskUserQuestion',
      'mcp__cosyee__record_decision',
      'mcp__cosyee__AgentAppend',
      'mcp__github__search',
    ]);
    // 传入 knownTools 时外部 MCP 按会话已知集合过滤
    expect(filterDisabledToolsForEngine(dirty, 'agy', new Set(['mcp__github__search']))).toContain('mcp__github__search');
  });

  it('catalog 区分 codex gpt-5.5 与 gpt-5.4 的 apply_patch，并正确生成 toolCatalog', () => {
    expect(staticEngineTools('codex', 'gpt-5.5')).toContain('apply_patch');
    expect(staticEngineTools('codex', 'gpt-5.4')).not.toContain('apply_patch');
    expect(hostBridgeTools('agy')).not.toContain('AskUserQuestion');
    expect(hostBridgeTools('pi')).toContain('AskUserQuestion');
    const cat = buildToolCatalog({
      engine: 'agy',
      tools: ['read_file', 'ask_question', 'mcp__cosyee__record_decision'],
      disabledTools: ['mcp__cosyee__record_decision'],
    });
    expect(cat.read_file).toMatchObject({ source: 'native', lockedReason: 'essential', active: true });
    expect(cat.ask_question).toMatchObject({ source: 'builtin', lockedReason: 'fixed_builtin', active: true });
    expect(cat.mcp__cosyee__record_decision).toMatchObject({ source: 'mcp:cosyee', active: false });
    expect(cat.invoke_subagent).toMatchObject({ lockedReason: 'host_blocked', active: false });
  });
});
