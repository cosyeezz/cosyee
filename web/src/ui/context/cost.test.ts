import { describe, expect, it } from 'vitest';
import { BUILTIN_PRICES, costTotal, requestCost, type CachePoint, type SubagentCost, type Turn } from '@cosyee/shared';
import { formatCredits, formatUsd, inferRunSource, sessionCost } from './cost';

const S45 = 'claude-sonnet-4-5-20250929';

const pt = (over: Partial<CachePoint> & { id: string; turn: number }): CachePoint => ({
  input: 0,
  create: 0,
  read: 0,
  rate: 0,
  output: 0,
  model: S45,
  ...over,
});

const turn = (id: string, subagents: { toolUseId: string; taskId?: string }[] = []): Turn =>
  ({
    id,
    userText: id,
    attachments: [],
    status: 'done',
    statusText: '',
    steps: [],
    answer: '',
    subagents: subagents.map((s) => ({ ...s, title: '', status: 'done', turn: {} as Turn })),
    startedAt: 0,
  }) as Turn;

const sub = (over: Partial<SubagentCost> & { agentId: string }): SubagentCost => ({
  toolUseId: null,
  requests: 1,
  cost: { input: 0, write: 0, read: 0, output: 0.1 },
  uncached: 0.1,
  unpriced: 0,
  models: [S45],
  ...over,
});

describe('sessionCost', () => {
  it('按价格表算主线程每次请求，分类合计与按轮归集', () => {
    const r = sessionCost({
      table: BUILTIN_PRICES,
      turns: [turn('t0'), turn('t1')],
      points: [
        pt({ id: 'a', turn: 0, input: 1000, read: 1_000_000, output: 1000 }),
        pt({ id: 'b', turn: 1, create: 10_000 }),
      ],
    });
    // a：0.003 + 0.3 + 0.015；b：10k × 3.75
    expect(r.turns).toHaveLength(2);
    expect(r.turns[0]!.requests).toBe(1);
    expect(r.parts.input).toBeCloseTo(0.003, 9);
    expect(r.parts.read).toBeCloseTo(0.3, 9);
    expect(r.parts.output).toBeCloseTo(0.015, 9);
    expect(r.parts.write).toBeCloseTo(0.0375, 9);
    expect(r.total).toBeCloseTo(0.3555, 9);
    expect(r.main).toBeCloseTo(r.total, 9);
    expect(r.sub).toBe(0);
    expect(r.requests).toBe(2);
    // 不用缓存：a (1000 + 1M) × 3 + 1000 × 15；b 10k × 3
    expect(r.uncached).toBeCloseTo(3.018 + 0.03, 9);
    expect(r.saved).toBeCloseTo(3.048 - 0.3555, 9);
  });

  it('1 小时缓存写入按 write1h 价算', () => {
    const r = sessionCost({ table: BUILTIN_PRICES, points: [pt({ id: 'a', turn: 0, create: 10_000, create1h: 4000 })] });
    expect(r.parts.write).toBeCloseTo((6000 * 3.75 + 4000 * 6) / 1e6, 9);
  });

  it('点里没有模型时用会话模型；都不认识就记为未定价', () => {
    const a = sessionCost({
      table: BUILTIN_PRICES,
      fallbackModel: 'claude-opus-4-5',
      points: [pt({ id: 'a', turn: 0, input: 1_000_000, model: undefined })],
    });
    expect(a.total).toBeCloseTo(5, 9);

    const b = sessionCost({
      table: BUILTIN_PRICES,
      points: [pt({ id: 'a', turn: 0, input: 1000, model: 'glm-4.6' }), pt({ id: 'b', turn: 0, input: 1000, model: undefined })],
    });
    expect(b.total).toBe(0);
    expect(b.requests).toBe(0);
    expect(b.unpriced).toBe(2);
    expect(b.unpricedModels).toEqual(['glm-4.6', '未知模型']);
  });

  it('子代理按 toolUseId、再按 taskId 归到所属轮；找不到的进 other', () => {
    const r = sessionCost({
      table: BUILTIN_PRICES,
      turns: [turn('t0', [{ toolUseId: 'tu1' }]), turn('t1', [{ toolUseId: 'tu2', taskId: 'ag2' }])],
      points: [pt({ id: 'a', turn: 0, input: 1000 })],
      subs: [
        sub({ agentId: 'ag1', toolUseId: 'tu1' }),
        sub({ agentId: 'ag2' }),
        sub({ agentId: 'compact', cost: { input: 0, write: 0, read: 0, output: 0.05 } }),
      ],
    });
    expect(r.turns[0]!.subRuns).toBe(1);
    expect(r.turns[0]!.sub.output).toBeCloseTo(0.1, 9);
    expect(r.turns[1]!.subRuns).toBe(1);
    expect(r.turns[1]!.requests).toBe(0);
    expect(r.other.output).toBeCloseTo(0.05, 9);
    expect(r.sub).toBeCloseTo(0.25, 9);
    expect(r.total).toBeCloseTo(0.003 + 0.25, 9);
    expect(r.requests).toBe(4);
  });

  it('子代理的未定价请求计入 unpriced，全部未定价时不计花费', () => {
    const r = sessionCost({
      table: BUILTIN_PRICES,
      points: [],
      subs: [sub({ agentId: 'x', requests: 2, unpriced: 2, models: ['glm-4.6'] })],
    });
    expect(r.unpriced).toBe(2);
    expect(r.unpricedModels).toEqual(['glm-4.6']);
    expect(r.total).toBe(0);
    expect(r.requests).toBe(0);
  });

  it('没有请求的轮也占一格', () => {
    const r = sessionCost({ table: BUILTIN_PRICES, turns: [turn('t0'), turn('t1'), turn('t2')], points: [pt({ id: 'a', turn: 1, input: 1 })] });
    expect(r.turns.map((t) => t.requests)).toEqual([0, 1, 0]);
  });

  it('合计去重：subCosts 与 run.cache 重叠按 toolUseId 去重，未覆盖的运行中子代理用 run.cache 补齐，并按来源/类型拆分', () => {
    const t0: Turn = {
      id: 't0',
      userText: '派任务',
      attachments: [],
      status: 'running',
      statusText: '',
      steps: [],
      answer: '',
      startedAt: 0,
      subagents: [
        {
          toolUseId: 'tu_done',
          title: '已完成原生',
          subagentType: 'Explore',
          status: 'done',
          model: S45,
          // 即使 run.cache 也有数据，subCosts 已覆盖 tu_done，不能重复计
          cache: [pt({ id: 'dup', turn: 0, input: 1_000_000 })],
          turn: {} as Turn,
        },
        {
          toolUseId: 'tu_live',
          title: '运行中 Codex',
          subagentType: 'general-purpose',
          delegate: true,
          status: 'running',
          model: 'gpt-5.3-codex',
          cache: [pt({ id: 'live1', turn: 0, input: 100_000, create: 0, read: 0, output: 1000, model: 'gpt-5.3-codex' })],
          turn: {} as Turn,
        },
        {
          toolUseId: 'tu_agy',
          title: '已完成 Agy',
          subagentType: 'Explore',
          delegate: true,
          status: 'done',
          model: 'gemini-4-neon',
          turn: {} as Turn,
        },
      ],
    };

    const r = sessionCost({
      table: BUILTIN_PRICES,
      turns: [t0],
      points: [pt({ id: 'm1', turn: 0, input: 100_000, output: 0 })], // $0.30
      subs: [
        sub({ agentId: 'ag1', toolUseId: 'tu_done', agentType: 'Explore', source: 'native', cost: { input: 0, write: 0, read: 0, output: 0.2 } }),
        sub({ agentId: 'ag2', toolUseId: 'tu_agy', agentType: 'Explore', source: 'agy', cost: { input: 0.1, write: 0, read: 0, output: 0.05 } }),
      ],
      billing: 'api',
    });

    // codex 实时：100k * 1.75 / 1M + 1000 * 14 / 1M = 0.175 + 0.014 = 0.189
    expect(r.bySource.main).toBeCloseTo(0.3, 6);
    expect(r.bySource.native).toBeCloseTo(0.2, 6);
    expect(r.bySource.agy).toBeCloseTo(0.15, 6);
    expect(r.bySource.codex).toBeCloseTo(0.189, 6);
    expect(r.bySource.claude).toBe(0);
    expect(r.total).toBeCloseTo(0.3 + 0.2 + 0.15 + 0.189, 6);
    expect(r.turns[0]!.subRuns).toBe(3);

    // 按类型明细
    expect(r.byType.map((x) => [x.source, x.agentType, x.count, x.toolUseIds])).toEqual([
      ['native', 'Explore', 1, ['tu_done']],
      ['codex', 'general-purpose', 1, ['tu_live']],
      ['agy', 'Explore', 1, ['tu_agy']],
    ]);

    // 只有模型名，没有实际账号，不能判定订阅。
    expect(r.mixedBilling).toBe(false);
    expect(r.subscriptionSources).toEqual([]);
  });
});

describe('sessionCost：按类别与按模型拆分', () => {
  const H55 = 'claude-haiku-5-5';
  const CODEX = 'gpt-5.3-codex';
  const priceOf = (p: CachePoint) =>
    costTotal(requestCost(BUILTIN_PRICES, { model: p.model, input: p.input, create: p.create, read: p.read, output: p.output ?? 0 })!);

  it('各 parts 的合计等于对应金额，mainParts + subParts = 总额', () => {
    const t = turn('t0', [{ toolUseId: 'tu1' }, { toolUseId: 'tu-live' }]);
    t.subagents[1] = {
      ...t.subagents[1]!,
      delegate: true,
      subagentType: 'Plan',
      model: CODEX,
      cache: [pt({ id: 'l1', turn: 0, input: 100_000, output: 1000, model: CODEX })],
    };
    const r = sessionCost({
      table: BUILTIN_PRICES,
      turns: [t],
      points: [pt({ id: 'm1', turn: 0, input: 1000, create: 2000, read: 3000, output: 400 })],
      subs: [
        sub({ agentId: 'ag1', toolUseId: 'tu1', agentType: 'Explore', source: 'native', cost: { input: 0.01, write: 0.02, read: 0.03, output: 0.04 } }),
        sub({ agentId: 'ag2', agentType: 'Explore', source: 'native', cost: { input: 0, write: 0, read: 0, output: 0.5 } }),
      ],
    });

    expect(costTotal(r.mainParts)).toBeCloseTo(r.main, 9);
    expect(costTotal(r.subParts)).toBeCloseTo(r.sub, 9);
    expect(costTotal(r.mainParts) + costTotal(r.subParts)).toBeCloseTo(r.total, 9);
    for (const k of ['input', 'write', 'read', 'output'] as const) {
      expect(r.mainParts[k] + r.subParts[k]).toBeCloseTo(r.parts[k], 9);
    }
    for (const [src, v] of Object.entries(r.bySource)) {
      expect(costTotal(r.bySourceParts[src as keyof typeof r.bySource])).toBeCloseTo(v, 9);
    }
    expect(r.bySourceParts.native).toEqual({ input: 0.01, write: 0.02, read: 0.03, output: 0.54 });
    expect(r.byType).toHaveLength(2);
    for (const g of r.byType) {
      expect(costTotal(g.parts)).toBeCloseTo(g.cost, 9);
      for (const run of g.runs) expect(costTotal(run.parts)).toBeCloseTo(run.cost, 9);
    }
    expect(r.byModel.reduce((a, m) => a + m.cost, 0)).toBeGreaterThan(0);
    expect(r.byModel.filter((m) => m.side === 'main').reduce((a, m) => a + m.cost, 0)).toBeCloseTo(r.main, 9);
    // 没有逐次记录的服务端子代理整笔记到第一个模型
    expect(r.byModel.find((m) => m.side === 'sub' && m.model === S45)!.cost).toBeCloseTo(0.1 + 0.5, 9);
    expect(r.byModel.find((m) => m.side === 'sub' && m.model === CODEX)!.cost).toBeCloseTo(0.189, 9);
  });

  it('byModel：主线程与子代理分开，逐次请求单独定价（不触发长上下文价）', () => {
    const a = pt({ id: 'a', turn: 0, input: 60_000, model: H55 });
    const b = pt({ id: 'b', turn: 0, input: 60_000, model: H55 });
    const s1 = pt({ id: 's1', turn: 0, input: 60_000, model: H55 });
    const s2 = pt({ id: 's2', turn: 0, input: 60_000, model: undefined });
    const each = priceOf(a);
    const r = sessionCost({
      table: BUILTIN_PRICES,
      points: [a, b],
      subs: [sub({ agentId: 'x', requests: 2, models: [H55], cost: { input: each * 2, write: 0, read: 0, output: 0 }, points: [s1, s2] })],
    });
    expect(r.byModel).toHaveLength(2);
    for (const side of ['main', 'sub'] as const) {
      const row = r.byModel.find((m) => m.side === side)!;
      expect(row.model).toBe(H55);
      expect(row.cost).toBeCloseTo(each * 2, 9);
      expect(row.cost).toBeLessThan(priceOf({ ...a, input: 120_000 }));
    }
  });

  it('byModel：credits 记到对应模型；点里没带 credits 时记到第一个模型', () => {
    const r = sessionCost({
      table: BUILTIN_PRICES,
      points: [pt({ id: 'm', turn: 0, model: 'auto', credits: 0.1 })],
      subs: [
        sub({
          agentId: 'k1', source: 'kirocli', requests: 0, cost: { input: 0, write: 0, read: 0, output: 0 }, uncached: 0,
          models: ['auto'], credits: 0.5, points: [pt({ id: 'k', turn: 0, model: 'auto', credits: 0.5 })],
        }),
        sub({ agentId: 'k2', source: 'kirocli', requests: 0, cost: { input: 0, write: 0, read: 0, output: 0 }, uncached: 0, models: ['kiro-x'], credits: 0.25 }),
      ],
    });
    expect(r.byModel).toEqual([
      { side: 'sub', model: 'auto', cost: 0, credits: 0.5 },
      { side: 'sub', model: 'kiro-x', cost: 0, credits: 0.25 },
      { side: 'main', model: 'auto', cost: 0, credits: 0.1 },
    ]);
    expect(r.byType[0]!.parts).toEqual({ input: 0, write: 0, read: 0, output: 0 });
  });
});

describe('formatUsd', () => {
  it.each([
    [0, '$0'],
    [-1, '$0'],
    [Number.NaN, '$0'],
    [0.0004, '<$0.001'],
    [0.0042, '$0.004'],
    [0.318, '$0.32'],
    [12.344, '$12.34'],
    [1234.5, '$1,235'],
  ])('%s → %s', (v, s) => {
    expect(formatUsd(v)).toBe(s);
  });
});

describe('sessionCost：Kiro CLI 按 credits 计量', () => {
  const kiroPt = (id: string, credits: number): CachePoint => pt({ id, turn: 0, model: 'auto', credits, contextTokens: 12_000 });

  it('服务端已落盘的 credits 只进 credits，不算请求、不算没定价、不进美元合计', () => {
    const c = sessionCost({
      points: [pt({ id: 'm1', turn: 0, input: 1000, output: 100 })],
      turns: [turn('t0', [{ toolUseId: 'tu-k' }])],
      subs: [
        sub({
          agentId: 'k1', toolUseId: 'tu-k', source: 'kirocli', requests: 0, cost: { input: 0, write: 0, read: 0, output: 0 },
          uncached: 0, models: ['auto'], credits: 0.73, points: [kiroPt('kirocli:s:1', 0.42), kiroPt('kirocli:s:2', 0.31)],
        }),
      ],
      table: BUILTIN_PRICES,
      billing: 'subscription',
    });
    expect(c.credits).toBeCloseTo(0.73, 6);
    expect(c.creditRequests).toBe(2);
    expect(c.unpriced).toBe(0);
    expect(c.requests).toBe(1);
    expect(c.bySource.kirocli).toBe(0);
    expect(c.byType).toEqual([expect.objectContaining({ source: 'kirocli', credits: 0.73, cost: 0 })]);
  });

  it('运行中（只有 run.cache）也按 credits 累计，并按 credits 认出是 Kiro CLI', () => {
    const t = turn('t0');
    t.subagents = [{ toolUseId: 'tu-live', title: '', status: 'running', delegate: true, turn: {} as Turn, cache: [kiroPt('kirocli:s:1', 0.5)] }];
    const c = sessionCost({ points: [], turns: [t], subs: [], table: BUILTIN_PRICES });
    expect(c.credits).toBeCloseTo(0.5, 6);
    expect(c.unpriced).toBe(0);
    expect(c.total).toBe(0);
    expect(c.byType[0]).toMatchObject({ source: 'kirocli', credits: 0.5 });
  });

  it.each([
    [0, '0 credits'],
    [0.004, '<0.01 credits'],
    [0.42, '0.42 credits'],
    [1.5, '1.5 credits'],
    [12, '12 credits'],
  ])('formatCredits(%s) → %s', (v, s) => {
    expect(formatCredits(v)).toBe(s);
  });
});

describe('inferRunSource：离真实数据由近到远', () => {
  const run = (over: Record<string, unknown>) => ({ toolUseId: 'tu', title: '', status: 'done', delegate: true, ...over }) as never;
  const cfg = { delegate: { default: { backend: 'claude', accountId: 'a' }, agents: { impl: { backend: 'pi', accountId: 'p' } } } } as never;

  it('非委派为 native', () => {
    expect(inferRunSource(run({ delegate: false, route: { backend: 'codex', accountId: 'c' } }), cfg)).toBe('native');
  });
  it('实际路线优先于设置', () => {
    expect(inferRunSource(run({ subagentType: 'impl', route: { backend: 'codex', accountId: 'c' } }), cfg)).toBe('codex');
  });
  it('带 credits 的点优先于设置', () => {
    expect(inferRunSource(run({ subagentType: 'impl', cache: [pt({ id: 'k', turn: 0, credits: 1.5 })] }), cfg)).toBe('kirocli');
  });
  it('带 credits 的 CodeBuddy 点判为 codebuddy，不误判成 Kiro CLI', () => {
    expect(inferRunSource(run({ subagentType: 'impl', cache: [pt({ id: 'codebuddy:s1:m1', turn: 0, credits: 0.4 })] }), cfg)).toBe('codebuddy');
  });
  it('无路线且无 credits 时不读设置，按模型名推断，最后兜底 claude', () => {
    expect(inferRunSource(run({ subagentType: 'impl', model: 'gpt-5.3-codex' }), cfg)).toBe('codex');
    expect(inferRunSource(run({ subagentType: 'impl' }), cfg)).toBe('claude');
    expect(inferRunSource(run({ model: 'gemini-3.1-pro' }))).toBe('agy');
    expect(inferRunSource(run({ model: 'gpt-5.3-codex' }))).toBe('codex');
    expect(inferRunSource(run({}))).toBe('claude');
  });

  it('委派无实际路线时计费不读当前设置（不因设置改为 API 账号而误判为混合计费）', () => {
    const t = turn('t0');
    t.subagents = [{
      toolUseId: 'tu',
      title: 'x',
      status: 'done',
      delegate: true,
      subagentType: 'impl',
      turn: t,
      cache: [pt({ id: 's', turn: 0, input: 1000 })],
    } as never];
    const r = sessionCost({
      table: BUILTIN_PRICES,
      billing: 'subscription',
      points: [pt({ id: 'm', turn: 0, input: 1000 })],
      turns: [t],
      subagents: { delegate: { default: { backend: 'claude', group: 'api', model: null, effort: null } } } as never,
    });
    expect(r.bySource.claude).toBeGreaterThan(0);
    expect(r.mixedBilling).toBe(false);
    expect(r.subscriptionSources).toEqual(['main']);
  });

  it.each([
    ['codex', true], ['codex', false], ['dsh', false], ['pi', true], ['pi', false], ['codex', undefined], ['pi', undefined],
  ] as const)('%s 按实际账号计费，订阅标记 %s', (backend, subscription) => {
    const t = turn('t0');
    t.subagents = [{ toolUseId: 'tu', title: 'x', status: 'done', delegate: true, turn: t,
      route: { backend, accountId: 'a' }, cache: [pt({ id: 's', turn: 0, input: 1000 })] } as never];
    const r = sessionCost({ table: BUILTIN_PRICES, turns: [t], billing: 'subscription',
      points: [pt({ id: 'm', turn: 0, input: 1000 })],
      subagentAccounts: [{ backend: 'agy', group: 'agy', id: 'a', label: 'A', subscription: true },
        ...subscription === undefined ? [] : [{ backend, group: backend, id: 'a', label: 'B', subscription }]],
    });
    expect(r.subscriptionSources.includes(backend)).toBe(subscription === true);
    expect(r.mixedBilling).toBe(subscription === false);
  });

  it('计费按实际路线的账号判断，不按设置', () => {
    const t = turn('t0');
    t.subagents = [{ toolUseId: 'tu', title: 'x', status: 'done', delegate: true, subagentType: 'impl', turn: t,
      route: { backend: 'claude', accountId: 'api-acc' }, cache: [pt({ id: 's', turn: 0, input: 1000 })] } as never];
    const base = {
      table: BUILTIN_PRICES,
      billing: 'subscription' as const,
      points: [pt({ id: 'm', turn: 0, input: 1000 })],
      turns: [t],
      subagents: { delegate: { default: { backend: 'claude', accountId: 'sub-acc' } } } as never,
      accounts: [
        { id: 'sub-acc' },
        { id: 'api-acc', api: { baseUrl: '' } },
      ] as never,
    };
    const r = sessionCost(base);
    // 主线程订阅、委派实际走 API 账号 → 混合计费，claude 来源不算订阅
    expect(r.bySource.claude).toBeGreaterThan(0);
    expect(r.mixedBilling).toBe(true);
    expect(r.subscriptionSources).toEqual(['main']);
  });
});
