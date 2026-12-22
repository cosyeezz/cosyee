import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  applySubagentAccountPatch, backendForGroup, DEFAULT_SUBAGENTS, makeSubagentAccountPatch,
  type DelegateAccountGroup, type ServerMsg, type SubagentAccountOption, type SubagentAccountPatch,
  type SubagentAccountView, type SubagentState,
} from '@cosyee/shared';

function account(id: string, group: DelegateAccountGroup = 'claude'): SubagentAccountOption {
  return { group, id, label: id, backend: backendForGroup(group) };
}

function state(accounts: SubagentAccountOption[], revision = 0): SubagentState {
  return {
    accounts, accountOptionsRevision: revision, config: DEFAULT_SUBAGENTS, routeFallbacks: {},
    agents: [], disabledAgents: ['research'], sessionStale: true, probeStale: [],
  };
}

const a = account('a'), b = account('b'), c = account('c'), d = account('d');
const apply = applySubagentAccountPatch;
const make = makeSubagentAccountPatch;

function replay(before: SubagentState, after: SubagentAccountView): SubagentState {
  const patch = make(before, after, before.accountOptionsRevision!);
  expect(patch).not.toBeNull();
  const next = apply(before, JSON.parse(JSON.stringify(patch)));
  expect(next).toStrictEqual({ ...after, accountOptionsRevision: before.accountOptionsRevision! + 1 });
  return next!;
}

describe('委派账号选项增量', () => {
  it('裸事件和旧 GET 仍合法；没有来源或序号时不猜基线', () => {
    const bare: ServerMsg = { t: 'subagents.changed' };
    const legacy: SubagentState = { config: DEFAULT_SUBAGENTS, accounts: [], routeFallbacks: {} };
    const patch = make(legacy, state([a]), 0)!;
    const msg: ServerMsg = { ...bare, accountPatch: patch };
    expect(bare.accountPatch).toBeUndefined();
    expect(apply(legacy, msg.accountPatch!)).toBeNull();
    expect(make(JSON.parse('null'), legacy, 0)).toBeNull();
    expect(make(legacy, legacy, 0)).toBeNull();
    expect(make(state([a]), state([a, a]), 0)).toBeNull();
    expect(make(state([a]), state([b]), Number.MAX_SAFE_INTEGER)).toBeNull();
  });

  it.each([4, 100])('%i 行只改一个标签，只发该行且不改变配置和其他引用', n => {
    const rows = Array.from({ length: n }, (_, i) => account(`a${i}`));
    const before = state(rows, 7);
    const after = structuredClone(before);
    after.accounts[2].label = 'mock@example.invalid';
    const patch = make(before, after, 7)!;
    expect(patch).toStrictEqual({ baseRevision: 7, revision: 8, upserts: [{ index: 2, account: after.accounts[2] }], removals: [] });
    const next = replay(before, after);
    for (const key of ['config', 'agents', 'disabledAgents', 'routeFallbacks', 'sessionStale', 'probeStale'] as const) {
      expect(next[key]).toBe(before[key]);
    }
    for (let i = 0; i < n; i++) if (i !== 2) expect(next.accounts[i]).toBe(rows[i]);
    expect(rows[2].label).toBe('a2');
    const unrelated = { ...before, sessionStale: false };
    expect(make(before, unrelated, 7)).toBeNull();
  });

  it('头插、停用、重排和复活使用最终下标，不传被动位移的行', () => {
    let current = state([a, b, c, d]);
    const e = account('e');
    const after = state([e, b, c, d]);
    expect(make(current, after, 0)).toStrictEqual({
      baseRevision: 0, revision: 1, upserts: [{ index: 0, account: e }], removals: [{ group: 'claude', id: 'a' }],
    });
    current = replay(current, after);
    const rotate = state([d, e, b, c]);
    expect(make(current, rotate, 1)?.upserts).toHaveLength(1);
    current = replay(current, rotate);
    expect(current.accounts[0]).toBe(d);
    current = replay(current, state([c, a, d, b]));
    current = replay(current, state([]));
    replay(current, state([a, b, c, d]));
  });

  it('四行全部有序子集两两回放，含全删、乱序、插入和反转', () => {
    const subsets: SubagentAccountOption[][] = [];
    function visit(taken: SubagentAccountOption[], left: SubagentAccountOption[]) {
      subsets.push(taken);
      for (const row of left) visit([...taken, row], left.filter(x => x !== row));
    }
    visit([], [a, b, c, d]);
    for (const from of subsets) for (const to of subsets) {
      const before = state(from), after = state(to);
      const patch = make(before, after, 0);
      if (from === to) expect(patch).toBeNull();
      else expect(apply(before, patch!)?.accounts).toStrictEqual(to);
    }
  });

  it('同名 default、Kiro 和 Kiro CLI 以组隔离，默认变化只更新相关行', () => {
    const rows = [account('default'), account('default', 'codex'), account('same', 'kiro'), account('same', 'kirocli')];
    const before = state([{ ...rows[0], delegateDefault: true }, ...rows.slice(1), b]);
    before.defaultAccounts = { claude: 'default', codex: 'default' };
    const after = state([rows[0], rows[1], rows[3], { ...b, delegateDefault: true }]);
    after.defaultAccounts = { claude: 'b', codex: 'default' };
    const patch = make(before, after, 0)!;
    expect(patch.upserts.map(x => x.index)).toEqual([0, 3]);
    expect(patch.removals).toEqual([{ group: 'kiro', id: 'same' }]);
    const next = replay(before, after);
    expect(next.accounts[1]).toBe(rows[1]);
    expect(next.accounts[2]).toBe(rows[3]);
  });

  it('仅路线变化时替换完整展示子集，省略字段清除；字典顺序不影响判等', () => {
    const before = state([a]);
    const after = state([a]);
    after.defaultAccounts = { claude: 'a' };
    after.routeFallbacks = { 'plugin:check': 'Opus 每周额度已用完，约 2h3m 后重置', research: '委派工具已在工具面板停用' };
    after.routeStatus = {
      default: { ok: true, mcp: false, chainIndex: 1 },
      'agent:plugin:check': { ok: false, reason: 'Claude 没有已登录账号' },
      'group:dsh': { ok: false, reason: 'DeepSeek Harness 需要 Node.js 24.9 以上，没有找到可用的 node' },
    };
    const next = replay(before, after);
    expect(next.accounts).toBe(before.accounts);
    expect(next.config).toBe(before.config);
    expect(next.disabledAgents).toBe(before.disabledAgents);
    expect(make(next, { ...after, routeStatus: Object.fromEntries(Object.entries(after.routeStatus).reverse()) }, 1)).toBeNull();
    const cleared = replay(next, before);
    expect(cleared).not.toHaveProperty('routeStatus');
    expect(cleared).not.toHaveProperty('defaultAccounts');
    expect(cleared).not.toHaveProperty('fallbackReason');
    expect(cleared.routeFallbacks).toStrictEqual({});
  });

  it('路线只投影当前展示字段，拒收夹带旧模式或配置的补丁', () => {
    expectTypeOf<keyof SubagentAccountView>().toEqualTypeOf<'accounts' | 'defaultAccounts' | 'routeFallbacks' | 'routeStatus'>();
    const before = state([a]);
    const routes = { routeFallbacks: {}, defaultAccounts: { claude: 'a' } };
    for (const extra of [{ effective: 'delegate' }, { fallbackReason: '路线不可用' }, { disabledAgents: [] }]) {
      const after = { ...before, ...routes, ...extra };
      const patch = make(before, after, 0)!;
      expect(patch.routes).toStrictEqual(routes);
      expect(apply(before, { ...patch, routes: { ...routes, ...extra } })).toBeNull();
      const invalid = { ...patch, ...extra };
      expect(apply(before, invalid)).toBeNull();
    }
  });

  it('公开状态的受控原因不会阻断后续账号变化', () => {
    const before = state([a]);
    for (const reason of ['未安装 Claude Code CLI', '委派后端暂不可用', '账号状态暂不可用', 'DeepSeek Harness 需要 Node.js 版本升级']) {
      const changed = state([a]);
      changed.routeStatus = { default: { ok: false, reason } };
      const current = replay(before, changed);
      const patch = make(current, { ...changed, accounts: [b] }, 1);
      expect(patch?.upserts).toHaveLength(1);
      expect(patch).not.toHaveProperty('routes');
    }
  });

  it('重复和较旧帧原引用返回，真缺口、越级及不安全版本拒绝', () => {
    const before = state([a]);
    const patch = make(before, state([]), 0)!;
    const next = apply(before, patch)!;
    expect(apply(next, patch)).toBe(next);
    const later = state([b], 8);
    expect(apply(later, patch)).toBe(later);
    expect(apply(before, { ...patch, baseRevision: 2, revision: 3 })).toBeNull();
    for (const n of [-1, 0, 0.5, NaN, Infinity, 2, Number.MAX_SAFE_INTEGER + 1]) {
      expect(apply(before, { ...patch, revision: n })).toBeNull();
    }
    for (const n of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(make(before, next, n)).toBeNull();
      expect(apply(state([a], n), patch)).toBeNull();
      expect(apply(next, { ...patch, baseRevision: n, revision: n + 1 })).toBeNull();
    }
    const max = Number.MAX_SAFE_INTEGER;
    const last = make(before, next, max - 1)!;
    expect(apply(state([a], max - 1), last)?.accountOptionsRevision).toBe(max);
  });

  it('拒绝未知字段、冲突键、稀疏数组、畸形账号、重复或越界位置', () => {
    const before = state([a]);
    const patch = make(before, state([a, b]), 0)!;
    const item = patch.upserts[0];
    const remove = { group: a.group, id: a.id };
    const malformed = [
      { internal: true }, { upserts: [] }, { upserts: Array(1) }, { removals: Array(1) },
      { upserts: [item, { index: 0, account: b }] }, { upserts: [item, { index: 1, account: c }] },
      { removals: [remove, remove] }, { removals: [{ ...remove, id: 'b' }] }, { removals: [{ ...remove, id: 'missing' }] },
      { upserts: [{ ...item, internal: true }] }, { removals: [{ ...remove, path: 'hidden' }] },
      ...[-1, 0.25, 2, Infinity].map(index => ({ upserts: [{ ...item, index }] })),
      ...[{ backend: 'pi' }, { group: 'unknown' }, { id: '' }, { label: '/mock/config' }, { subscription: 1 },
        { delegateDefault: null }, { config: {} }, { models: [] }].map(extra => ({ upserts: [{ index: 1, account: { ...b, ...extra } }] })),
    ];
    for (const invalid of malformed) expect(apply(before, JSON.parse(JSON.stringify({ ...patch, ...invalid })))).toBeNull();
    expect(apply(before, { ...patch, upserts: Array(1) })).toBeNull();
    expect(apply(before, { ...patch, removals: Array(1) })).toBeNull();
  });

  it('发送和接收均拒绝嵌套泄露、未识别的原因和非法路线键', () => {
    const before = state([a]);
    const patch: SubagentAccountPatch = { baseRevision: 0, revision: 1, upserts: [], removals: [] };
    const fields = { routeFallbacks: {} };
    const badRoutes = [
      { defaultAccounts: { bad: 'a' } }, { defaultAccounts: { claude: { secret: 1 } } },
      { fallbackReason: 'Error: private' }, { routeFallbacks: { x: 'internal error' } },
      { routeStatus: { default: { ok: false, reason: '/mock/private' } } },
      { routeStatus: { 'group:bad': { ok: true } } }, { routeStatus: { 'agent:': { ok: true } } },
      { routeStatus: { default: { ok: false, error: 'private' } } }, { routeStatus: { default: { ok: 1 } } },
      { routeStatus: { default: { ok: true, chainIndex: -1 } } }, { routeStatus: { default: { ok: true, mcp: {} } } },
    ];
    for (const extra of badRoutes) {
      const routes = { ...fields, ...extra };
      expect(make(before, JSON.parse(JSON.stringify({ ...before, ...routes })), 0)).toBeNull();
      expect(apply(before, JSON.parse(JSON.stringify({ ...patch, routes })))).toBeNull();
    }
    const extraRoutes = { ...before, accounts: [b] };
    expect(apply(before, { ...patch, routes: extraRoutes })).toBeNull();
    const leaked = { ...b, apiKey: 'mock' };
    expect(make(before, state([leaked]), 0)).toBeNull();
  });
});
