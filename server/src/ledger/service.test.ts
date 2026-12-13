import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUILTIN_PRICES, type LedgerSummary, type LedgerWindowDetail, type LedgerWindowList } from '@cosyee/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { type RunningServer, startServer } from '../server.js';
import { buildAccountUsageSegments, createLedger } from './service.js';
import { FIVE_HOURS_MS, ledger as globalLedger, type LedgerRequest } from './sink.js';

const BASE = Date.UTC(2026, 10, 27, 10, 0, 0);
const MIN = 60_000;

describe('buildAccountUsageSegments', () => {
  const main = (backend: LedgerRequest['backend'], at: number): LedgerRequest => ({
    backend, id: String(at), at, account: 'default', accountKind: 'subscription',
    session: 's1', layer: 'main', agent: null, toolUseId: null, model: null, effort: null,
    input: 10, create5m: 0, create1h: 0, read: 0, output: 5, reasoning: 0,
    fast: false, usGeo: false, estimated: false,
  });

  it.each(['claude', 'codex', 'agy', 'pi'] as const)('%s 主会话连续计入用量，排除同后端和跨后端委派', (backend) => {
    const segments = buildAccountUsageSegments([
      main(backend, 1),
      { ...main(backend, 2), layer: 'delegate' },
      { ...main('codebuddy', 3), layer: 'delegate', account: 'other' },
      main(backend, 4),
    ], [{ sessionId: 's1', at: 1, from: 'old', to: 'default', forced: false }], BUILTIN_PRICES);
    expect(segments).toMatchObject([
      { account: 'default', from: 1, to: null, tokens: 30, switch: { forced: false } },
    ]);
  });

  it('不同后端的同名账号分段统计', () => {
    expect(buildAccountUsageSegments([main('agy', 1), main('pi', 2)], [], BUILTIN_PRICES)).toMatchObject([
      { account: 'default', from: 1, to: 2, tokens: 15 },
      { account: 'default', from: 2, to: null, tokens: 15 },
    ]);
  });
});

describe('createLedger 服务', () => {
  it('list 过滤与 detail 详情查询（含账号显示名与字段裁剪）', () => {
    const end = BASE + FIVE_HOURS_MS;
    const svc = createLedger({
      path: ':memory:',
      prices: () => BUILTIN_PRICES,
      accountInfo: (backend, account) => {
        if (backend === 'claude' && account === 'default') return { name: '主账号' };
        if (backend === 'codex' && account === 'acc_1') return { name: 'Codex Pro' };
        return null;
      },
      now: () => BASE + 40 * MIN,
    });

    try {
      svc.sink.snapshot({
        backend: 'claude',
        account: 'default',
        accountKind: 'subscription',
        kind: 'session',
        group: null,
        at: BASE + 10 * MIN,
        percent: 10,
        resetsAt: end,
        windowMs: FIVE_HOURS_MS,
        source: 'event',
      });
      svc.sink.snapshot({
        backend: 'claude',
        account: 'default',
        accountKind: 'subscription',
        kind: 'session',
        group: null,
        at: BASE + 30 * MIN,
        percent: 20,
        resetsAt: end,
        windowMs: FIVE_HOURS_MS,
        source: 'probe',
      });
      svc.sink.snapshot({
        backend: 'codex',
        account: 'acc_1',
        accountKind: 'subscription',
        kind: 'session',
        group: null,
        at: BASE + 15 * MIN,
        percent: 5,
        resetsAt: end + 60 * MIN,
        windowMs: FIVE_HOURS_MS,
        source: 'event',
      });
      svc.sink.record({
        backend: 'claude',
        id: 'm1',
        at: BASE + 20 * MIN,
        account: 'default',
        accountKind: 'subscription',
        session: 's1',
        layer: 'main',
        agent: null,
        toolUseId: null,
        model: 'claude-opus-5-5',
        effort: 'medium',
        input: 250_000,
        create5m: 0,
        create1h: 0,
        read: 0,
        output: 0,
        reasoning: 0,
        fast: false,
        usGeo: false,
        estimated: false,
      });

      const all = svc.list();
      expect(all.enabled).toBe(true);
      expect(all.windows).toHaveLength(2);
      // 列表项不含 rows / snapshots
      expect('rows' in all.windows[0]!).toBe(false);
      expect('snapshots' in all.windows[0]!).toBe(false);
      expect(all.windows[0]!.accountName).toBe('Codex Pro');
      expect(all.windows[1]!.accountName).toBe('主账号');

      const filtered = svc.list({ backend: 'claude', kind: 'session' });
      expect(filtered.windows).toHaveLength(1);
      const id = filtered.windows[0]!.id;

      const detail = svc.detail(id);
      expect(detail).not.toBeNull();
      expect(detail!.accountName).toBe('主账号');
      expect(detail!.rows).toHaveLength(1);
      expect(detail!.snapshots).toHaveLength(2);
      expect(detail!.estimate.usdPer100).toBeCloseTo(10, 6);

      expect(svc.detail('claude|default|session||9999999999999')).toBeNull();
      expect(svc.detail('invalid-id')).toBeNull();
    } finally {
      svc.close();
    }
  });

  it('summary 多后端多账号多模型聚合、树排序、按天分桶、credits 与未计价统计、range 起点与停用兜底', () => {
    // 使用本地时间构造，确保跨天与 0 点起点在任意时区都确定
    const nowLocal = new Date(2026, 10, 27, 15, 30, 0).getTime(); // 2026-11-27 15:30:00
    const day0 = new Date(2026, 10, 27, 0, 0, 0).getTime(); // 今天 11-27
    const dayMinus1 = new Date(2026, 10, 26, 0, 0, 0).getTime(); // 昨天 11-26
    const dayMinus3 = new Date(2026, 10, 24, 0, 0, 0).getTime(); // 3 天前 11-24
    const dayMinus6 = new Date(2026, 10, 21, 0, 0, 0).getTime(); // 7d 起点 11-21
    const dayMinus7 = new Date(2026, 10, 20, 23, 59, 59).getTime(); // 7d 之外
    const dayMinus29 = new Date(2026, 9, 29, 0, 0, 0).getTime(); // 30d 起点 10-29

    const svc = createLedger({
      path: ':memory:',
      prices: () => BUILTIN_PRICES,
      accountInfo: (backend, account) => {
        if (backend === 'claude' && account === 'acc_a') return { name: 'Claude 主号' };
        if (backend === 'claude' && account === 'acc_b') return { name: 'Claude 副号' };
        if (backend === 'kirocli' && account === 'k1') return { name: 'Kiro 号' };
        return null;
      },
      now: () => nowLocal,
    });

    const baseReq = {
      session: 's1',
      layer: 'main' as const,
      agent: null,
      toolUseId: null,
      effort: null,
      input: 0,
      create5m: 0,
      create1h: 0,
      read: 0,
      output: 0,
      reasoning: 0,
      fast: false,
      usGeo: false,
      estimated: false,
      allocated: false,
    };

    try {
      // 1) 超出 7d 区间（仅 30d 包含）
      svc.sink.record({
        ...baseReq,
        backend: 'claude',
        id: 'old_1',
        at: dayMinus7,
        account: 'acc_a',
        accountKind: 'subscription',
        model: 'claude-opus-5-5',
        input: 100_000,
      });

      // 2) 边界：at === nowLocal（右开区间 [sinceAt, untilAt)，不应计入）
      svc.sink.record({
        ...baseReq,
        backend: 'claude',
        id: 'future_1',
        at: nowLocal,
        account: 'acc_a',
        accountKind: 'subscription',
        model: 'claude-opus-5-5',
        input: 100_000,
      });

      // 3) claude / acc_a：3 次请求（2 次 opus 正常计价 + 1 次未知模型未计价）
      svc.sink.record({
        ...baseReq,
        backend: 'claude',
        id: 'c_a_1',
        at: day0 + 3600_000,
        account: 'acc_a',
        accountKind: 'subscription',
        model: 'claude-opus-5-5',
        input: 100_000,
        output: 10_000,
      });
      svc.sink.record({
        ...baseReq,
        backend: 'claude',
        id: 'c_a_2',
        at: dayMinus1 + 3600_000,
        account: 'acc_a',
        accountKind: 'subscription',
        model: 'claude-opus-5-5',
        input: 100_000,
        read: 50_000,
      });
      svc.sink.record({
        ...baseReq,
        backend: 'claude',
        id: 'c_a_unknown',
        at: dayMinus1 + 7200_000,
        account: 'acc_a',
        accountKind: 'subscription',
        model: 'unknown-model-xyz',
        input: 10_000,
      });

      // 4) claude / acc_b：1 次请求（model = null -> 未计价）
      svc.sink.record({
        ...baseReq,
        backend: 'claude',
        id: 'c_b_1',
        at: dayMinus3 + 1000,
        account: 'acc_b',
        accountKind: 'api',
        model: null,
        input: 5_000,
      });

      // 5) agy / g1：2 次估算请求（1 次未定稿 unfinalized 计未计价 + 1 次已分摊 allocated 正常计价）
      svc.sink.record({
        ...baseReq,
        backend: 'agy',
        id: 'agy_unfin',
        at: day0 + 1000,
        account: 'g1',
        accountKind: 'subscription',
        model: 'gpt-5.4',
        input: 20_000,
        estimated: true,
        allocated: false,
      });
      svc.sink.record({
        ...baseReq,
        backend: 'agy',
        id: 'agy_alloc',
        at: day0 + 2000,
        account: 'g1',
        accountKind: 'subscription',
        model: 'gpt-5.4',
        input: 10_000,
        output: 2_000,
        reasoning: 500,
        estimated: true,
        allocated: true,
      });

      // 6) kirocli / k1：1 次 credits 请求（模型有定价照价折算等效花费，不计入未计价，累加 credits）
      svc.sink.record({
        ...baseReq,
        backend: 'kirocli',
        id: 'kiro_1',
        at: day0 + 3000,
        account: 'k1',
        accountKind: 'kiro',
        model: 'claude-sonnet-4-5',
        credits: 1.25,
      });

      // ── 7d 汇总校验 ──
      const s7 = svc.summary('7d');
      expect(s7.enabled).toBe(true);
      expect(s7.range).toBe('7d');
      expect(s7.sinceAt).toBe(dayMinus6);
      expect(s7.untilAt).toBe(nowLocal);

      // 总计：3 + 1 + 2 + 1 = 7 次；未计价：unknown-model + null model + agy_unfin = 3 次；credits = 1.25
      expect(s7.totals.requests).toBe(7);
      expect(s7.totals.unpricedRequests).toBe(3);
      expect(s7.totals.credits).toBe(1.25);
      expect(s7.totals.tokens).toEqual({
        input: 245_000,
        create5m: 0,
        create1h: 0,
        read: 50_000,
        output: 12_000,
        reasoning: 500,
      });
      expect(s7.totals.costUsd).toBeGreaterThan(0);

      // 树结构与按请求数倒序：claude (4) > agy (2) > kirocli (1)
      expect(s7.tree.map((b) => [b.backend, b.requests])).toEqual([
        ['claude', 4],
        ['agy', 2],
        ['kirocli', 1],
      ]);

      // claude 下账号排序：acc_a (3) > acc_b (1)
      const claudeNode = s7.tree[0]!;
      expect('credits' in claudeNode).toBe(false);
      expect(claudeNode.accounts.map((a) => [a.account, a.accountName, a.accountKind, a.requests])).toEqual([
        ['acc_a', 'Claude 主号', 'subscription', 3],
        ['acc_b', 'Claude 副号', 'api', 1],
      ]);
      // acc_a 下模型排序：claude-opus-5-5 (2) > unknown-model-xyz (1)
      expect(claudeNode.accounts[0]!.models.map((m) => [m.model, m.requests, m.unpricedRequests])).toEqual([
        ['claude-opus-5-5', 2, 0],
        ['unknown-model-xyz', 1, 1],
      ]);
      expect(claudeNode.accounts[1]!.models[0]!.model).toBeNull();

      // agy 节点：accountName 查不到为 null，1 条未计价 + 1 条正常计价
      const agyNode = s7.tree[1]!;
      expect(agyNode.accounts[0]!.accountName).toBeNull();
      expect(agyNode.unpricedRequests).toBe(1);
      expect(agyNode.costUsd).toBeGreaterThan(0);

      // kirocli 节点：未计价 0、credits 1.25（该请求 token 为 0，照价折算也是 0；积分请求照价折算见下一个用例）
      const kiroNode = s7.tree[2]!;
      expect(kiroNode.costUsd).toBe(0);
      expect(kiroNode.unpricedRequests).toBe(0);
      expect(kiroNode.credits).toBe(1.25);

      // daily：7 天正序，含空日
      expect(s7.daily).toHaveLength(7);
      expect(s7.daily[0]!.day).toBe('2026-11-21');
      expect(s7.daily[0]!.start).toBe(dayMinus6);
      expect(s7.daily[0]!.byBackend).toEqual({});
      expect(s7.daily[0]!.byNode).toEqual({});

      const d24 = s7.daily.find((x) => x.day === '2026-11-24')!;
      expect(d24.byBackend.claude?.requests).toBe(1);
      expect(d24.byNode['claude|acc_b']?.requests).toBe(1);
      expect(d24.byNode['claude|acc_b|']?.requests).toBe(1);

      const d26 = s7.daily.find((x) => x.day === '2026-11-26')!;
      expect(d26.byBackend.claude?.requests).toBe(2);
      expect(d26.byNode['claude|acc_a']?.requests).toBe(2);
      expect(d26.byNode['claude|acc_a|claude-opus-5-5']?.requests).toBe(1);
      expect(d26.byNode['claude|acc_a|unknown-model-xyz']?.requests).toBe(1);

      const d27 = s7.daily[6]!;
      expect(d27.day).toBe('2026-11-27');
      expect(d27.start).toBe(day0);
      expect(Object.keys(d27.byBackend).sort()).toEqual(['agy', 'claude', 'kirocli']);
      expect(d27.byBackend.kirocli?.credits).toBe(1.25);
      expect(d27.byBackend.kirocli?.costUsd).toBe(0);
      expect(d27.byNode['kirocli|k1|claude-sonnet-4-5']?.credits).toBe(1.25);

      // ── 1d / 30d 起点校验 ──
      const s1 = svc.summary('1d');
      expect(s1.sinceAt).toBe(day0);
      expect(s1.daily).toHaveLength(1);
      expect(s1.totals.requests).toBe(4); // 今天 4 条（不含 at === nowLocal）

      const s30 = svc.summary('30d');
      expect(s30.sinceAt).toBe(dayMinus29);
      expect(s30.daily).toHaveLength(30);
      expect(s30.totals.requests).toBe(8); // 含 7 天前的 old_1

      // ── 账本停用（close 后）兜底 ──
      svc.close();
      const disabled = svc.summary('7d');
      expect(disabled).toEqual({
        enabled: false,
        range: '7d',
        sinceAt: 0,
        untilAt: 0,
        totals: {
          requests: 0,
          tokens: { input: 0, create5m: 0, create1h: 0, read: 0, output: 0, reasoning: 0 },
          costUsd: 0,
          unpricedRequests: 0,
        },
        daily: [],
        tree: [],
      });
    } finally {
      svc.close();
    }
  });

  it('summary 积分请求：模型有定价照价折算等效花费，无定价记 0 且不算未计价', () => {
    const nowLocal = new Date(2026, 11, 9, 15, 0, 0).getTime();
    const at = new Date(2026, 11, 9, 10, 0, 0).getTime();
    const svc = createLedger({ path: ':memory:', prices: () => BUILTIN_PRICES, accountInfo: () => null, now: () => nowLocal });
    const base = {
      session: 's1',
      layer: 'delegate' as const,
      agent: null,
      toolUseId: null,
      effort: null,
      backend: 'codebuddy' as const,
      account: 'cb1',
      accountKind: 'subscription' as const,
      at,
      input: 1_000_000,
      create5m: 0,
      create1h: 0,
      read: 0,
      output: 0,
      reasoning: 0,
      fast: false,
      usGeo: false,
      estimated: false,
      allocated: false,
    };
    try {
      // 同模型：一条记了积分、一条没记，等效花费相同
      svc.sink.record({ ...base, id: 'cb_credit', model: 'deepseek-v4.1-flash', credits: 2 });
      svc.sink.record({ ...base, id: 'cb_plain', model: 'deepseek-v4.1-flash' });
      // 无定价模型 + 积分：花费 0、不计未计价
      svc.sink.record({ ...base, id: 'cb_free', model: 'hy4flash-free', credits: 1 });

      const s = svc.summary('1d');
      const cb = s.tree[0]!;
      expect(cb.requests).toBe(3);
      expect(cb.unpricedRequests).toBe(0);
      expect(cb.credits).toBe(3);
      const models = Object.fromEntries(cb.accounts[0]!.models.map((m) => [m.model, m]));
      expect(models['deepseek-v4.1-flash']!.costUsd).toBeCloseTo(0.6, 6); // 2 × 1M × $0.3/M
      expect(models['hy4flash-free']!.costUsd).toBe(0);
      expect(models['hy4flash-free']!.unpricedRequests).toBe(0);
    } finally {
      svc.close();
    }
  });
});

describe('HTTP /api/ledger 路由', () => {
  let srv: RunningServer | null = null;
  let tmp: string | null = null;

  afterEach(async () => {
    if (srv) {
      await srv.stop();
      srv = null;
    }
    if (tmp) {
      fs.rmSync(tmp, { recursive: true, force: true });
      tmp = null;
    }
  });

  it('GET /api/ledger/windows 与 GET /api/ledger/windows/:id 正常返回与校验', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-ledger-http-'));
    srv = await startServer({
      port: 0,
      webDist: null,
      stateFile: path.join(tmp, 'state.json'),
      pricing: { table: () => BUILTIN_PRICES },
      cliModels: false,
    });
    const base = `http://127.0.0.1:${srv.port}`;

    // 通过全局 sink 写入一条快照与请求（确保都在 [start, end) 窗口内）
    const now = Date.now();
    const end = now + FIVE_HOURS_MS - 60_000;
    globalLedger.snapshot({
      backend: 'agy',
      account: 'a1',
      accountKind: 'subscription',
      kind: 'weekly',
      group: 'Claude · GPT',
      at: now - 10_000,
      percent: 12,
      resetsAt: end,
      windowMs: FIVE_HOURS_MS,
      source: 'event',
    });
    globalLedger.record({
      backend: 'agy',
      id: 'agy_1',
      at: now - 5_000,
      account: 'a1',
      accountKind: 'subscription',
      session: null,
      layer: 'delegate',
      agent: 'reviewer',
      toolUseId: 'tu_1',
      model: 'gpt-5.4',
      effort: null,
      input: 10_000,
      create5m: 0,
      create1h: 0,
      read: 0,
      output: 2_000,
      reasoning: 500,
      fast: false,
      usGeo: false,
      estimated: true,
    });

    const listRes = await fetch(`${base}/api/ledger/windows?backend=agy`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as LedgerWindowList;
    expect(listBody.enabled).toBe(true);
    expect(listBody.windows).toHaveLength(1);
    const winId = listBody.windows[0]!.id;

    const detailRes = await fetch(`${base}/api/ledger/windows/${encodeURIComponent(winId)}`);
    expect(detailRes.status).toBe(200);
    const detailBody = (await detailRes.json()) as LedgerWindowDetail;
    expect(detailBody.id).toBe(winId);
    expect(detailBody.group).toBe('Claude · GPT');
    expect(detailBody.rows).toHaveLength(1);
    expect(detailBody.rows[0]!.agent).toBe('reviewer');

    // 不存在的 id 返回 404；非法查询参数返回 400
    expect((await fetch(`${base}/api/ledger/windows/${encodeURIComponent('agy|a1|weekly||123')}`)).status).toBe(404);
    expect((await fetch(`${base}/api/ledger/windows?backend=invalid`)).status).toBe(400);
    expect((await fetch(`${base}/api/ledger/windows?kind=invalid`)).status).toBe(400);

    // GET /api/ledger/summary 缺省 7d、支持 1d/30d、非法 range 返回 400
    const sumDefaultRes = await fetch(`${base}/api/ledger/summary`);
    expect(sumDefaultRes.status).toBe(200);
    const sumDefault = (await sumDefaultRes.json()) as LedgerSummary;
    expect(sumDefault.enabled).toBe(true);
    expect(sumDefault.range).toBe('7d');
    expect(sumDefault.daily).toHaveLength(7);
    expect(sumDefault.totals.requests).toBeGreaterThanOrEqual(1);

    const sum1dRes = await fetch(`${base}/api/ledger/summary?range=1d`);
    expect(sum1dRes.status).toBe(200);
    const sum1d = (await sum1dRes.json()) as LedgerSummary;
    expect(sum1d.range).toBe('1d');
    expect(sum1d.daily).toHaveLength(1);

    const sum30dRes = await fetch(`${base}/api/ledger/summary?range=30d`);
    expect(sum30dRes.status).toBe(200);
    const sum30d = (await sum30dRes.json()) as LedgerSummary;
    expect(sum30d.range).toBe('30d');
    expect(sum30d.daily).toHaveLength(30);

    expect((await fetch(`${base}/api/ledger/summary?range=invalid`)).status).toBe(400);
  });
});
