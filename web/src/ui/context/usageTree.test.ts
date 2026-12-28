import { describe, expect, it } from 'vitest';
import {
  BUILTIN_PRICES, costTotal, requestCost,
  type CachePoint, type SessionActivity, type SessionUsage, type SubagentCost, type SubagentRun, type TokenTotals, type Turn,
} from '@cosyee/shared';
import { OTHER_HINT, computeUsageTree, type UsageNode } from './usageTree';

const S45 = 'claude-sonnet-4-5';
const H55 = 'claude-haiku-5-5';
const CODEX = 'gpt-5.3-codex';

const pt = (over: Partial<CachePoint> & { id: string }): CachePoint => ({
  turn: 0, input: 0, create: 0, read: 0, rate: 0, output: 0, model: S45, ...over,
});

const mkTurn = (id: string, subagents: Turn['subagents'] = []): Turn => ({
  id, userText: id, attachments: [], status: 'done', statusText: '', steps: [], answer: '', subagents, startedAt: 0,
});

const mkRun = (over: Partial<SubagentRun> & { toolUseId: string }): SubagentRun => ({
  title: over.toolUseId, status: 'done', turn: mkTurn(`inner-${over.toolUseId}`), ...over,
});

const priceOf = (p: CachePoint) =>
  requestCost(BUILTIN_PRICES, { model: p.model, input: p.input, create: p.create, read: p.read, output: p.output ?? 0 })!;

/** 服务端记录：金额按它的逐次记录算 */
const mkSub = (agentId: string, points: CachePoint[], over: Partial<SubagentCost> = {}): SubagentCost => {
  const cost = { input: 0, write: 0, read: 0, output: 0 };
  for (const p of points) {
    const c = priceOf(p);
    for (const k of ['input', 'write', 'read', 'output'] as const) cost[k] += c[k];
  }
  return {
    agentId, toolUseId: null, requests: points.length, cost, uncached: costTotal(cost), unpriced: 0,
    models: [...new Set(points.map((p) => p.model!))], points, ...over,
  };
};

const TOKEN_KEYS = ['requests', 'input', 'create', 'read', 'output'] as const;
const PART_KEYS = ['input', 'write', 'read', 'output'] as const;

/** 有子节点的节点：子节点的 token / 金额 / 分类 / credits 相加等于自己 */
function expectAdditive(n: UsageNode): void {
  expect(costTotal(n.parts), n.key).toBeCloseTo(n.cost, 9);
  if (n.children.length === 0) return;
  const sum = (f: (c: UsageNode) => number) => n.children.reduce((a, c) => a + f(c), 0);
  for (const k of TOKEN_KEYS) expect(sum((c) => c.tokens[k]), `${n.key}.${k}`).toBe(n.tokens[k]);
  for (const k of PART_KEYS) expect(sum((c) => c.parts[k]), `${n.key}.parts.${k}`).toBeCloseTo(n.parts[k], 9);
  expect(sum((c) => c.cost), `${n.key}.cost`).toBeCloseTo(n.cost, 9);
  expect(sum((c) => c.credits), `${n.key}.credits`).toBeCloseTo(n.credits, 4);
  n.children.forEach(expectAdditive);
}

/** 一个两种来源的会话：原生两个类型，Codex 一个类型两次调用（其中一次还在跑，只有 run.cache） */
function fixture() {
  const m1 = pt({ id: 'm1', input: 1000, create: 2000, read: 50_000, output: 500 });
  const a1 = pt({ id: 'a1', input: 100, create: 1000, read: 2000, output: 100 });
  const a2 = pt({ id: 'a2', input: 200, create: 3000, read: 9000, output: 900 });
  const c1 = pt({ id: 'c1', input: 5000, read: 1000, output: 300, model: CODEX });
  const c2 = pt({ id: 'c2', input: 90_000, read: 1000, output: 2000, model: CODEX });
  const turns = [
    mkTurn('t0', [
      mkRun({ toolUseId: 'tu-a1', title: '探索', subagentType: 'Explore' }),
      mkRun({ toolUseId: 'tu-a2', title: '规划', subagentType: 'Plan' }),
      mkRun({ toolUseId: 'tu-c1', title: '小改动', subagentType: 'impl', delegate: true, route: { backend: 'codex', accountId: 'c', model: CODEX } }),
    ]),
    mkTurn('t1', [
      mkRun({ toolUseId: 'tu-c2', title: '大改动', subagentType: 'impl', delegate: true, status: 'running', model: CODEX, route: { backend: 'codex', accountId: 'c', model: CODEX }, cache: [c2] }),
    ]),
  ];
  const subs = [
    mkSub('ag-a1', [a1], { toolUseId: 'tu-a1', agentType: 'Explore', source: 'native' }),
    mkSub('ag-a2', [a2], { toolUseId: 'tu-a2', agentType: 'Plan', source: 'native' }),
    mkSub('ag-c1', [c1], { toolUseId: 'tu-c1', agentType: 'impl', source: 'codex' }),
  ];
  return { table: BUILTIN_PRICES, points: [m1], turns, subs };
}

describe('computeUsageTree', () => {
  it('主会话 + 子代理 = 整体，各层 token 与金额相加一致，按金额降序', () => {
    const r = computeUsageTree(fixture());
    expect(r.empty).toBe(false);
    expect(r.fromSnapshot).toBe(false);
    expect(r.total.children).toEqual([r.main, r.subs]);
    expectAdditive(r.total);
    expect(r.total.cost).toBe(r.cost.total);
    expect(r.main.cost).toBe(r.cost.main);
    expect(r.subs.cost).toBe(r.cost.sub);
    expect(r.subs.count).toBe(4);
    expect(r.subs.children.map((n) => n.key)).toEqual(['src:codex', 'src:native']);

    const native = r.subs.children[1]!;
    expect(native).toMatchObject({ label: '子代理', color: 'var(--cz-ctx-sys-tools)', count: 2 });
    expect(native.cost).toBeCloseTo(r.cost.bySource.native, 9);
    expect(native.children.map((n) => [n.key, n.label, n.count])).toEqual([
      ['type:native:Plan', 'Plan', 1],
      ['type:native:Explore', 'Explore', 1],
    ]);
    const run = native.children[0]!.children[0]!;
    expect(run.key).toBe('run:tu-a2');
    expect(run.run).toEqual({ toolUseId: 'tu-a2', turnId: 't0', turnIdx: 0, title: '规划', model: S45, agentType: 'Plan' });
    expect(run.source).toBe('native');
  });

  it('来源下只有一个类型时扁平化，调用节点带类型名与来源', () => {
    const base = fixture();
    expect(computeUsageTree(base).subs.children[0]!.children[0]!.run?.turnId).toBeUndefined();
    const delegates = [{ toolUseId: 'tu-c2', state: 'running' } as import('@cosyee/shared').DelegateJobInfo];
    expect(computeUsageTree({ ...base, delegates }).subs.children[0]!.children[0]!.run?.turnId).toBe('t1');
    const activity = summaryOf([{ toolUseId: 'tu-c2', owned: true, delegate: true, title: '大改动', turn: 1, status: 'running' }]);
    const codex = computeUsageTree({ ...base, activity }).subs.children[0]!;
    expect(codex.count).toBe(2);
    expect(codex.children.map((n) => n.key)).toEqual(['run:tu-c2', 'run:tu-c1']);
    expect(codex.children[0]!.run).toEqual({ toolUseId: 'tu-c2', turnId: 't1', turnIdx: 1, title: '大改动', model: CODEX, agentType: 'impl' });
    expect(codex.children[0]!.cost).toBeCloseTo(costTotal(priceOf(fixture().turns[1]!.subagents[0]!.cache![0]!)), 9);
    expect(codex.children[0]!.tokens).toMatchObject({ requests: 1, input: 90_000, output: 2000 });
  });

  it('混合计费时订阅来源标 equivalent；全按订阅时不标', () => {
    const subagentAccounts = [{ backend: 'codex', group: 'codex', id: 'c', label: 'C', subscription: true }] as const;
    const mixed = computeUsageTree({ ...fixture(), subagentAccounts, billing: 'api' });
    expect(mixed.main.equivalent).toBe(false);
    expect(mixed.subs.children.map((n) => n.equivalent)).toEqual([true, false]);

    const all = computeUsageTree({ ...fixture(), subagentAccounts, billing: 'subscription' });
    expect(all.main.equivalent).toBe(false);
    expect(all.subs.children.map((n) => n.equivalent)).toEqual([false, false]);
  });

  it('有快照时，子代理合计里没有明细的部分列为「其它」放末尾，各层相加仍等于合计', () => {
    const base = fixture();
    const points = base.points.map((p) => ({ ...p, at: 500 }));
    const turns = base.turns.map((t) => ({
      ...t,
      subagents: t.subagents.map((s) => ({ ...s, cache: s.cache?.map((p) => ({ ...p, at: 500 })) })),
    }));
    const sumOf = (list: CachePoint[]): TokenTotals => ({
      requests: list.length,
      input: list.reduce((a, p) => a + p.input, 0),
      create: list.reduce((a, p) => a + p.create, 0),
      read: list.reduce((a, p) => a + p.read, 0),
      output: list.reduce((a, p) => a + (p.output ?? 0), 0),
    });
    const known = sumOf([...base.subs.flatMap((s) => s.points!), turns[1]!.subagents[0]!.cache![0]!]);
    const subTotal = { ...known, requests: known.requests + 1, input: known.input + 7000, output: known.output + 800 };
    const snapshot: SessionUsage = {
      at: 1000,
      main: { total: sumOf(points), models: [{ model: S45, ...sumOf(points) }] },
      subs: { total: subTotal, models: [{ model: S45, ...subTotal }] },
    };

    const r = computeUsageTree({ ...base, points, turns, snapshot });
    expect(r.fromSnapshot).toBe(true);
    const other = r.subs.children.at(-1)!;
    expect(other).toMatchObject({ key: 'subs:other', label: '其它', cost: 0, credits: 0 });
    expect(other.tokens).toEqual({ requests: 1, input: 7000, create: 0, read: 0, output: 800 });
    expect(OTHER_HINT).toContain('压缩摘要');
    expectAdditive(r.total);
    // 没有快照（没有差额）时不生成
    expect(computeUsageTree(base).subs.children.some((n) => n.key === 'subs:other')).toBe(false);
  });

  it('快照落后于明细时差额按 0 截断，不生成负数行', () => {
    const zero = { requests: 0, input: 0, create: 0, read: 0, output: 0 };
    const snapshot: SessionUsage = { at: 1000, main: { total: zero, models: [] }, subs: { total: zero, models: [] } };
    const r = computeUsageTree({ ...fixture(), snapshot });
    expect(r.subs.children.map((n) => n.key)).toEqual(['src:codex', 'src:native']);
  });

  it('模型金额按每次请求单独定价，不会因为合并 token 误触发长上下文价', () => {
    // [模型, 每次输入]：单次都没过门槛（Gemini 3.1 Pro 20 万、Haiku 5.5 10 万），两次合起来过了
    for (const [model, input] of [['gemini-3.1-pro', 150_000], [H55, 60_000]] as const) {
      const a = pt({ id: 'a', input, model });
      const r = computeUsageTree({ table: BUILTIN_PRICES, points: [a, { ...a, id: 'b' }] });
      const row = r.models[0]!;
      expect(row).toMatchObject({ side: 'main', model, credits: 0 });
      expect(row.totals.input).toBe(input * 2);
      expect(row.cost).toBeCloseTo(costTotal(priceOf(a)) * 2, 12);
      expect(row.cost!).toBeLessThan(costTotal(priceOf({ ...a, input: input * 2 })));
    }
  });

  it('模型行：主会话与子代理分开合并金额；价格表里没有的模型 cost 为 null', () => {
    const r = computeUsageTree({
      table: BUILTIN_PRICES,
      points: [pt({ id: 'm', input: 1000 }), pt({ id: 'x', input: 10, model: 'glm-4.6' })],
      subs: [mkSub('ag', [pt({ id: 's', input: 3000 })], { toolUseId: 'tu', source: 'native' })],
    });
    const row = (side: string, model: string) => r.models.find((m) => m.side === side && m.model === model)!;
    expect(row('main', S45).cost).toBeCloseTo(0.003, 9);
    expect(row('sub', S45).cost).toBeCloseTo(0.009, 9);
    expect(row('main', 'glm-4.6').cost).toBeNull();
  });

  it('credits 节点：只进 credits，不进美元与 token；credits 模型行 cost 为 null', () => {
    const kiro = (id: string, credits: number) => pt({ id, model: 'auto', credits });
    const turns = [
      mkTurn('t0', [
        mkRun({ toolUseId: 'tu-k1', subagentType: 'Explore', delegate: true, route: { backend: 'kirocli', accountId: 'k', model: 'auto' } }),
        mkRun({ toolUseId: 'tu-k2', subagentType: 'Explore', delegate: true, status: 'running', cache: [kiro('k2', 0.5)] }),
      ]),
    ];
    const r = computeUsageTree({
      table: BUILTIN_PRICES,
      points: [],
      turns,
      subs: [
        {
          agentId: 'k1', toolUseId: 'tu-k1', source: 'kirocli', requests: 0, cost: { input: 0, write: 0, read: 0, output: 0 },
          uncached: 0, unpriced: 0, models: ['auto'], credits: 0.73, points: [kiro('k1', 0.73)],
        },
      ],
    });
    expect(r.empty).toBe(false);
    expect(r.total.credits).toBeCloseTo(1.23, 6);
    expect(r.total.cost).toBe(0);
    expect(r.main.credits).toBe(0);
    expect(r.subs.credits).toBeCloseTo(1.23, 6);
    const src = r.subs.children[0]!;
    expect(src).toMatchObject({ key: 'src:kirocli', cost: 0, count: 2 });
    // 金额与处理量都是 0 时按 credits 降序
    expect(src.children.map((n) => [n.key, n.credits])).toEqual([['run:tu-k1', 0.73], ['run:tu-k2', 0.5]]);
    expect(r.models).toEqual([expect.objectContaining({ side: 'sub', model: 'auto', cost: null, credits: 1.23 })]);
    expectAdditive(r.total);
  });

  it('同组里没有 toolUseId 的记录按各自的记录合并（token 侧重排过顺序也不串）', () => {
    const small = pt({ id: 's', input: 100, output: 10 });
    const big = pt({ id: 'b', input: 100_000, output: 5000 });
    const r = computeUsageTree({
      table: BUILTIN_PRICES,
      points: [],
      subs: [
        mkSub('ag-small', [small], { agentType: 'compact', source: 'native' }),
        mkSub('ag-big', [big], { agentType: 'compact', source: 'native' }),
      ],
    });
    const runs = r.subs.children[0]!.children;
    expect(runs.map((n) => [n.key, n.tokens.input, n.run!.toolUseId])).toEqual([
      ['run:#1', 100_000, null],
      ['run:#0', 100, null],
    ]);
    expect(runs[0]!.cost).toBeCloseTo(costTotal(priceOf(big)), 9);
    expect(runs[1]!.cost).toBeCloseTo(costTotal(priceOf(small)), 9);
    expect(r.cost.byType[0]!.runs.map((x) => x.toolUseId)).toEqual([null, null]);
    expect(r.cost.byType[0]!.toolUseIds).toEqual([]);
    expectAdditive(r.total);
  });

  it('有实际路线时按路线归来源，不看设置', () => {
    const p = pt({ id: 'l', input: 1000, output: 100, model: CODEX });
    const r = computeUsageTree({
      table: BUILTIN_PRICES,
      points: [],
      turns: [mkTurn('t0', [mkRun({ toolUseId: 'tu', delegate: true, status: 'running', route: { backend: 'codex', accountId: 'c', model: CODEX }, cache: [p] })])],
      subagents: { delegate: { default: { backend: 'claude', accountId: 'a', model: S45 } } } as never,
    });
    expect(r.subs.children.map((n) => n.key)).toEqual(['src:codex']);
    expect(r.subs.children[0]!.cost).toBeCloseTo(costTotal(priceOf(p)), 9);
    expectAdditive(r.total);
  });

  it('没有实际路线也没有设置时按模型名归来源', () => {
    const p = pt({ id: 'l', input: 1000, output: 100, model: CODEX });
    const r = computeUsageTree({
      table: BUILTIN_PRICES,
      points: [],
      turns: [mkTurn('t0', [mkRun({ toolUseId: 'tu', delegate: true, status: 'running', cache: [p] })])],
    });
    expect(r.subs.children.map((n) => n.key)).toEqual(['src:codex']);
    expectAdditive(r.total);
  });

  it('empty：什么都没有时为 true，只有未定价请求时为 false', () => {
    expect(computeUsageTree({ table: BUILTIN_PRICES, points: [] }).empty).toBe(true);
    expect(computeUsageTree({ table: BUILTIN_PRICES, points: [pt({ id: 'a', input: 1, model: 'glm-4.6' })] }).empty).toBe(false);
  });
});

function summaryOf(subagents: SessionActivity['subagents']): SessionActivity {
  return { version: 'v1', subagents, skills: [], mcp: [], toolCalls: {}, skillCalls: {} };
}

describe('computeUsageTree 合并服务端活动汇总', () => {

  it('加载历史轮次前后，落盘的委派都按活动摘要中的实际账号标等价', () => {
    const base = fixture();
    const activity = summaryOf([{ toolUseId: 'tu-c1', title: '小改动', delegate: true, status: 'done', turn: 0,
      route: { backend: 'codex', accountId: 'c' } }]);
    for (const turns of [[], base.turns.slice(0, 1)]) {
      const r = computeUsageTree({ ...base, turns, activity, billing: 'api',
        subagentAccounts: [{ backend: 'codex', group: 'codex', id: 'c', label: 'C', subscription: true }] });
      expect(r.subs.children.find(n => n.source === 'codex')?.equivalent).toBe(true);
    }
  });

  it('没有用量的子代理（未加载的轮 / 刚派发）也列出来，标 noUsage，不改变合计，turnIdx 用全量序号', () => {
    const base = fixture();
    const before = computeUsageTree(base);
    const r = computeUsageTree({
      ...base,
      activity: summaryOf([
        { toolUseId: 'tu-a1', title: '探索', subagentType: 'Explore', status: 'done', turn: 0 },
        { toolUseId: 'tu-fork', title: '分叉历史', owned: false, delegate: true, status: 'done', turn: 3 },
        { toolUseId: 'tu-old', owned: true, title: '早先的委派', subagentType: 'impl', delegate: true, status: 'running', turn: 7, route: { backend: 'codex', accountId: 'c', model: CODEX } },
      ]),
    });
    expect(r.total.cost).toBeCloseTo(before.total.cost, 10);
    expect(r.subs.count).toBe((before.subs.count ?? 0) + 2);
    const all: UsageNode[] = [];
    const walk = (n: UsageNode) => { all.push(n); n.children.forEach(walk); };
    walk(r.subs);
    const old = all.find((n) => n.key === 'run:tu-old')!;
    expect(old.noUsage).toBe(true);
    expect(old.source).toBe('codex');
    expect(all.find(n => n.key === 'run:tu-fork')?.run).toMatchObject({ turnId: undefined, turnIdx: 3 });
    expect(old.run).toMatchObject({ toolUseId: 'tu-old', turnId: 't7', turnIdx: 7 });
  });

  it('已加载但还没有任何用量的子代理也列出来', () => {
    const base = fixture();
    const turns = [...base.turns, mkTurn('t2', [mkRun({ toolUseId: 'tu-new', title: '刚派发', subagentType: 'Explore', status: 'running' })])];
    const r = computeUsageTree({ ...base, turns });
    const all: UsageNode[] = [];
    const walk = (n: UsageNode) => { all.push(n); n.children.forEach(walk); };
    walk(r.subs);
    expect(all.find((n) => n.key === 'run:tu-new')).toMatchObject({ noUsage: true, run: { turnIdx: 2 } });
  });
});

describe('选中翻译', () => {
  it('服务端的 source=translate 记录作为独立来源「翻译」，与原生 / Codex 同级，token 与花费都计入', () => {
    const base = fixture();
    const t1 = pt({ id: 't1', input: 800, read: 4000, output: 600, model: H55 });
    const t2 = pt({ id: 't2', input: 300, output: 200, model: H55 });
    const tr = mkSub('translate', [t1, t2], { agentType: '翻译', source: 'translate' });
    const r = computeUsageTree({ ...base, subs: [...base.subs, tr] });
    expectAdditive(r.total);
    const src = r.subs.children.find((n) => n.key === 'src:translate')!;
    expect(src).toMatchObject({ label: '翻译', color: 'var(--cz-ctx-translate)', source: 'translate', count: 1 });
    expect(src.tokens).toMatchObject({ requests: 2, input: 1100, read: 4000, output: 800 });
    expect(src.cost).toBeCloseTo(costTotal(priceOf(t1)) + costTotal(priceOf(t2)), 9);
    expect(src.cost).toBeCloseTo(r.cost.bySource.translate, 9);
    // 来源下只有一个类型：直接挂调用节点，没有 toolUseId（不能打开浮层）
    expect(src.children).toHaveLength(1);
    expect(src.children[0]!.run).toMatchObject({ toolUseId: null, title: '翻译', agentType: '翻译' });
    expect(r.subs.children.map((n) => n.key).sort()).toEqual(['src:codex', 'src:native', 'src:translate']);
  });
});
