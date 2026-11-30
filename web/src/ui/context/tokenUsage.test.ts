import { describe, expect, it } from 'vitest';
import type { CachePoint, SessionUsage, SubagentCost, Turn } from '@cosyee/shared';
import { addedTokens, computeTokenUsage, hitRateOf, processedTokens } from './tokenUsage';

const mkPt = (over: Partial<CachePoint> & { id: string }): CachePoint => ({
  turn: 0,
  input: 0,
  create: 0,
  read: 0,
  rate: 0,
  output: 0,
  ...over,
});

const mkTurn = (id: string, subagents: Turn['subagents'] = []): Turn => ({
  id,
  userText: 'hi',
  attachments: [],
  status: 'done',
  statusText: '',
  steps: [],
  answer: '',
  subagents,
  startedAt: 0,
});

describe('tokenUsage', () => {
  it('无快照时退回到前端点求和（主会话 + SubagentCost.points + run.cache 去重）', () => {
    const points = [
      mkPt({ id: 'm1', input: 100, create: 5000, read: 0, output: 200, model: 'claude-sonnet-4-5' }),
      mkPt({ id: 'm2', input: 50, create: 200, read: 5100, output: 300, model: 'claude-sonnet-4-5' }),
    ];
    const turns = [
      mkTurn('t0', [
        {
          toolUseId: 'tu-1',
          title: '探索代码',
          subagentType: 'Explore',
          model: 'claude-sonnet-4-5',
          status: 'done',
          turn: mkTurn('sub-1'),
          cache: [mkPt({ id: 's1', input: 40, create: 1000, read: 2000, output: 100, model: 'claude-sonnet-4-5' })],
        },
        {
          toolUseId: 'tu-2',
          title: '运行中的委派',
          subagentType: 'Plan',
          delegate: true,
          route: { backend: 'agy', accountId: 'a1', model: 'gemini-4-neon' },
          model: 'gemini-4-neon',
          status: 'running',
          turn: mkTurn('sub-2'),
          cache: [mkPt({ id: 's2', input: 500, create: 0, read: 1500, output: 120, model: 'gemini-4-neon', estimated: true })],
        },
      ]),
    ];
    const subs: SubagentCost[] = [
      {
        agentId: 'ag-1',
        toolUseId: 'tu-1',
        agentType: 'Explore',
        source: 'native',
        requests: 1,
        cost: { input: 0, write: 0, read: 0, output: 0 },
        uncached: 0,
        unpriced: 0,
        models: ['claude-sonnet-4-5'],
        points: [mkPt({ id: 's1', input: 40, create: 1000, read: 2000, output: 100, model: 'claude-sonnet-4-5' })],
      },
    ];

    const res = computeTokenUsage({ snapshot: null, points, turns, subs });
    expect(res.fromSnapshot).toBe(false);
    expect(res.main).toEqual({ requests: 2, input: 150, create: 5200, read: 5100, output: 500 });
    expect(res.subs).toEqual({ requests: 2, input: 540, create: 1000, read: 3500, output: 220, estimated: 1 });
    expect(processedTokens(res.total)).toBe(10950 + 5260);
    expect(addedTokens(res.total)).toBe((150 + 5200 + 500) + (540 + 1000 + 220));
    expect(hitRateOf(res.main)).toBeCloseTo((5100 / (150 + 5200 + 5100)) * 100, 3);
    // 同模型主会话和子代理分开两行
    const sonnetRows = res.models.filter((m) => m.model === 'claude-sonnet-4-5');
    expect(sonnetRows.map((r) => r.side).sort()).toEqual(['main', 'sub']);
    expect(res.bySubagent).toHaveLength(2);
  });

  it('有服务端快照时只叠加 at > snapshot.at 的增量点', () => {
    const snapshot: SessionUsage = {
      at: 1000,
      main: {
        total: { requests: 10, input: 1000, create: 20_000, read: 80_000, output: 2000 },
        models: [{ model: 'claude-sonnet-4-5', requests: 10, input: 1000, create: 20_000, read: 80_000, output: 2000 }],
      },
      subs: {
        total: { requests: 2, input: 200, create: 0, read: 1000, output: 100 },
        models: [{ model: 'gpt-5.3-codex', requests: 2, input: 200, create: 0, read: 1000, output: 100 }],
      },
    };
    const points = [
      mkPt({ id: 'old', at: 900, input: 999, create: 999, read: 999, output: 999, model: 'claude-sonnet-4-5' }),
      mkPt({ id: 'eq', at: 1000, input: 888, create: 888, read: 888, output: 888, model: 'claude-sonnet-4-5' }),
      mkPt({ id: 'new', at: 1200, input: 100, create: 500, read: 4000, output: 150, model: 'claude-sonnet-4-5' }),
    ];
    const turns = [
      mkTurn('t0', [
        {
          toolUseId: 'tu-codex',
          title: '增量委派',
          subagentType: 'general-purpose',
          delegate: true,
          route: { backend: 'codex', accountId: 'c1', model: 'gpt-5.3-codex' },
          status: 'done',
          turn: mkTurn('sub-c'),
          cache: [
            mkPt({ id: 'sub-old', at: 950, input: 500, read: 500, output: 50, model: 'gpt-5.3-codex' }),
            mkPt({ id: 'sub-new', at: 1300, input: 300, read: 2000, output: 80, model: 'gpt-5.3-codex' }),
          ],
        },
      ]),
    ];

    const res = computeTokenUsage({ snapshot, points, turns });
    expect(res.fromSnapshot).toBe(true);
    expect(res.main).toEqual({ requests: 11, input: 1100, create: 20_500, read: 84_000, output: 2150 });
    expect(res.subs).toEqual({ requests: 3, input: 500, create: 0, read: 3000, output: 180 });
  });

  it('只报 credits 的点单独累计 credits，不计入 token 请求数与 token 合计', () => {
    const turns = [
      mkTurn('t0', [
        {
          toolUseId: 'tu-k',
          title: 'Kiro 任务',
          subagentType: 'Explore',
          delegate: true,
          route: { backend: 'kirocli', accountId: 'k1', model: 'auto' },
          status: 'done',
          turn: mkTurn('sub-k'),
          cache: [
            mkPt({ id: 'k1', credits: 0.42, contextTokens: 18_400, model: 'auto' }),
            mkPt({ id: 'k2', credits: 0.31, contextTokens: 24_000, model: 'auto' }),
          ],
        },
      ]),
    ];
    const res = computeTokenUsage({ turns });
    expect(res.empty).toBe(false);
    expect(res.subs.requests).toBe(0);
    expect(processedTokens(res.subs)).toBe(0);
    expect(res.subs.credits).toBeCloseTo(0.73, 5);
    expect(res.total.credits).toBeCloseTo(0.73, 5);
  });
});
