import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_SUBAGENTS, type SubagentConfig, type ToolProfile } from '@cosyee/shared';
import { DELEGATE_AUX_TOOL_NAMES, DELEGATE_TOOL_NAME } from './delegate/mcp.js';
import { applyToolPatch, sameProfile, ToolProfiles, type ToolProfileState } from './toolProfiles.js';

function makeProfile(over: Partial<ToolProfile> = {}): ToolProfile {
  return {
    subagents: structuredClone(over.subagents ?? DEFAULT_SUBAGENTS),
    disabledTools: [...(over.disabledTools ?? [])],
    disabledAgents: {
      native: [...(over.disabledAgents?.native ?? [])],
      delegate: [...(over.disabledAgents?.delegate ?? [])],
    },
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
    const base = makeProfile({ disabledTools: ['WebFetch'], disabledAgents: { native: ['Explore'], delegate: [] } });
    const nextSub: SubagentConfig = {
      mode: 'delegate',
      native: { model: 'opus', effort: 'high' },
      delegate: { default: { backend: 'agy', group: 'agy', model: null, effort: null } },
    };
    // 同时切到 delegate 并写 native 的开关：必须按 agents 的模式键写入 native，不按 patch.subagents.mode 推断
    const patch = { subagents: nextSub, tools: { Bash: false }, agents: { native: { Plan: false } } };

    const out = applyToolPatch(base, patch);
    nextSub.native.model = 'haiku';
    out.disabledTools.push('Read');

    expect(base.subagents.mode).toBe('native');
    expect(base.disabledTools).toEqual(['WebFetch']);
    expect(base.disabledAgents).toEqual({ native: ['Explore'], delegate: [] });
    expect(out.subagents.native.model).toBe('opus');
    expect(out.disabledAgents).toEqual({ native: ['Explore', 'Plan'], delegate: [] });
  });

  it('保持原有顺序、新停用项追加末尾并去重，启用时移除；两种模式互不影响', () => {
    const base = makeProfile({
      disabledTools: ['WebFetch', 'Bash'],
      disabledAgents: { native: ['Explore', 'Plan'], delegate: ['Plan'] },
    });
    const out = applyToolPatch(base, {
      tools: { WebFetch: false, Read: false, Bash: true, Grep: false },
      agents: {
        native: { Explore: true, custom: false, Plan: false },
        delegate: { reviewer: false },
      },
    });
    expect(out.disabledTools).toEqual(['WebFetch', 'Read', 'Grep']);
    expect(out.disabledAgents).toEqual({
      native: ['Plan', 'custom'],
      delegate: ['Plan', 'reviewer'],
    });
  });

  it('忽略单独停用委派辅助工具；重新启用 delegate 时顺带清除残留的辅助工具停用项', () => {
    const aux0 = DELEGATE_AUX_TOOL_NAMES[0];
    const aux1 = DELEGATE_AUX_TOOL_NAMES[1];
    const base = makeProfile({ disabledTools: ['WebFetch', DELEGATE_TOOL_NAME, aux0, aux1] });

    // 单独停用辅助工具被忽略
    const r1 = applyToolPatch(makeProfile({ disabledTools: ['WebFetch'] }), {
      tools: { [aux0]: false, [aux1]: false, Bash: false },
    });
    expect(r1.disabledTools).toEqual(['WebFetch', 'Bash']);

    // 启用 delegate 时一并清掉残留的辅助工具
    const r2 = applyToolPatch(base, { tools: { [DELEGATE_TOOL_NAME]: true } });
    expect(r2.disabledTools).toEqual(['WebFetch']);
  });
});

describe('sameProfile', () => {
  it('按集合比较 disabled 列表、深比较 subagents', () => {
    const a = makeProfile({
      subagents: {
        mode: 'native',
        native: { model: 'sonnet', effort: 'medium', agents: { Explore: { model: 'haiku', effort: null } } },
        delegate: { default: null },
      },
      disabledTools: ['Bash', 'WebFetch', 'Bash'],
      disabledAgents: { native: ['Plan', 'Explore'], delegate: ['a', 'b'] },
    });
    const b = makeProfile({
      subagents: {
        delegate: { default: null, agents: undefined },
        mode: 'native',
        native: { effort: 'medium', model: 'sonnet', agents: { Explore: { effort: null, model: 'haiku' } } },
      },
      disabledTools: ['WebFetch', 'Bash'],
      disabledAgents: { native: ['Explore', 'Plan'], delegate: ['b', 'a'] },
    });
    expect(sameProfile(a, b)).toBe(true);

    const diffDelegate = applyToolPatch(a, { agents: { delegate: { c: false } } });
    expect(sameProfile(a, diffDelegate)).toBe(false);

    const c = applyToolPatch(a, { tools: { Read: false } });
    expect(sameProfile(a, c)).toBe(false);

    const d = applyToolPatch(a, {
      subagents: { ...a.subagents, native: { ...a.subagents.native, effort: 'high' } },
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

  it('migrate 兼容旧版平铺字段与快照里的旧单一名单（复制到两种模式），并清理 existing 中指向未知快照的引用', () => {
    const fromLegacy = ToolProfiles.migrate({ disabledTools: ['WebFetch'], disabledAgents: ['Explore'] });
    expect(fromLegacy.currentProfile).toBe('p0');
    expect(fromLegacy.legacyProfile).toBeNull();
    expect(fromLegacy.sessionProfiles).toEqual({});
    expect(fromLegacy.toolProfiles.p0).toEqual({
      subagents: DEFAULT_SUBAGENTS,
      disabledTools: ['WebFetch'],
      disabledAgents: { native: ['Explore'], delegate: ['Explore'] },
    });
    // 两种模式的数组互相独立
    expect(fromLegacy.toolProfiles.p0.disabledAgents.native).not.toBe(fromLegacy.toolProfiles.p0.disabledAgents.delegate);

    const partial: Partial<ToolProfileState> = {
      toolProfiles: {
        p1: { subagents: DEFAULT_SUBAGENTS, disabledTools: ['Bash'], disabledAgents: ['Plan'] as unknown as ToolProfile['disabledAgents'] },
      },
      currentProfile: 'p1',
      legacyProfile: 'missing-legacy',
      sessionProfiles: { s1: 'p1', s2: 'missing-profile' },
    };
    const migrated = ToolProfiles.migrate({}, partial);
    expect(migrated.currentProfile).toBe('p1');
    expect(migrated.legacyProfile).toBeNull();
    expect(migrated.sessionProfiles).toEqual({ s1: 'p1' });
    expect(migrated.toolProfiles.p1.disabledAgents).toEqual({ native: ['Plan'], delegate: ['Plan'] });

    // existing 的 currentProfile 找不到时回退到 legacy 迁移
    const fallback = ToolProfiles.migrate({ disabledTools: ['Read'] }, {
      toolProfiles: {},
      currentProfile: 'ghost',
    });
    expect(fallback.currentProfile).toBe('p0');
    expect(fallback.toolProfiles.p0.disabledTools).toEqual(['Read']);
  });
});
