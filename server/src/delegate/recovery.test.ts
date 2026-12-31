import { describe, expect, it, vi } from 'vitest';
import { RATE_LIMIT_MAX_WAIT_MS, TRANSIENT_RETRY_DELAYS_MS, type DelegateFailureKind } from './failure.js';
import type { DelegateCtx, DelegateRouteChoice } from './jobTypes.js';
import { effectiveFailure, judgeResult, TurnRecovery } from './recovery.js';

function result(stopReason: string, reply: string, overrides: Partial<Parameters<typeof judgeResult>[1]> = {}) {
  return judgeResult({ stopReason, response: reply, sessionId: 's', toolCalls: 0 }, {
    backend: 'codex', reply, quotaModel: null, now: () => 0, compact: false, steered: false,
    aborted: false, started: false, initialIsNewSession: true, responses: 0, ...overrides,
  });
}

describe('委派后端返回', () => {
  it.each([
    ['压缩优先于追加和取消', 'cancelled', '', { compact: true, steered: true, aborted: true }, { kind: 'compact' }],
    ['追加优先于异常结束', 'broken', '部分', { steered: true }, { kind: 'steer' }],
    ['正常结束不算打断', 'end_turn', '完成', { compact: true, steered: true }, { kind: 'done' }],
    ['后端自己取消', 'cancelled', '原因', {}, { kind: 'failure', message: '后端中途取消了这一轮：原因', replyIsError: true }],
    ['本方取消', 'cancelled', '', { aborted: true }, { kind: 'failure', message: '委派任务异常结束（cancelled）', replyIsError: false }],
    ['新会话空回答', 'end_turn', ' ', {}, { kind: 'failure', message: '后端没有返回任何内容就结束了', replyIsError: true }],
    ['已有回答', 'end_turn', '', { responses: 1 }, { kind: 'done' }],
    ['已执行工具', 'end_turn', 'model not found', { started: true }, { kind: 'done' }],
  ] as const)('%s', (_, stop, reply, facts, expected) => {
    expect(result(stop, reply, facts)).toEqual(expected);
  });
});

function route(accountId: string, fallbackKind: DelegateRouteChoice['fallbackKind'] = 'default'): DelegateRouteChoice {
  return {
    backend: { id: 'codex', label: 'Codex', available: () => true, models: vi.fn(), run: vi.fn() },
    accountId, defaults: { model: 'm', effort: null }, fallbackKind, accountDefault: fallbackKind === 'accountDefault',
  };
}

function failure(kind: DelegateFailureKind, resetsAt: number | null = null) {
  return effectiveFailure({ kind, label: '原因', resetsAt, pool: null }, 0, RATE_LIMIT_MAX_WAIT_MS);
}

const tried = { model: 'm', started: false, sawText: false };
const facts = {
  backend: 'codex', group: 'codex' as const, accountId: 'a', tried,
  message: '失败', replyIsError: false, aborted: false, responses: 0,
};

function setup(requestedAccountId?: string) {
  const candidates = vi.fn(() => ({ ids: ['a', 'b'], route: null }));
  const fallbackRoute = vi.fn<NonNullable<DelegateCtx['fallbackRoute']>>(() => route('c'));
  const chainInfo = vi.fn<NonNullable<DelegateCtx['chainInfo']>>(() => ({ hasChain: true, next: { group: 'claude', label: 'Claude' } }));
  const turn = new TurnRecovery({
    initialIsNewSession: true, requestedAccountId, retryDelaysMs: TRANSIENT_RETRY_DELAYS_MS,
    agent: { name: 'test', description: '', prompt: '', source: 'builtin', omitClaudeMd: false, omitGitStatus: false },
    ctx: { fallbackRoute, chainInfo },
  });
  return { turn, candidates, fallbackRoute, chainInfo };
}

describe('委派每轮失败决策', () => {
  it.each([
    ['停止优先于临时故障', { aborted: true }, 'transient', undefined, 'end'],
    ['远端临时故障', { backend: 'remote' }, 'transient', undefined, 'end'],
    ['指定账号额度用完也不换号', {}, 'quota', 'a', 'end'],
    ['指定账号中途失效不查链', { responses: 1 }, 'quota', 'a', 'end'],
    ['指定账号仍可重试', {}, 'transient', 'a', 'retry'],
    ['取消不回退', {}, 'cancelled', undefined, 'end'],
  ] as const)('%s', (_, overrides, kind, requested, action) => {
    const { turn, candidates, fallbackRoute, chainInfo } = setup(requested);
    expect(turn.next(failure(kind), { ...facts, ...overrides }, candidates).kind).toBe(action);
    expect(candidates).not.toHaveBeenCalled();
    expect(fallbackRoute).not.toHaveBeenCalled();
    expect(chainInfo).not.toHaveBeenCalled();
  });

  it('限流刚好两分钟原地等，超过上限即使还有次数也换号', () => {
    const { turn, candidates, fallbackRoute, chainInfo } = setup();
    expect(turn.next(failure('rate_limit', 120_000), facts, candidates)).toMatchObject({ kind: 'retry', waitMs: 120_000 });
    expect(candidates).not.toHaveBeenCalled();
    const long = failure('rate_limit', 120_001);
    expect(long).toMatchObject({ kind: 'quota', rateLimitTooLong: true });
    expect(turn.next(long, facts, candidates)).toMatchObject({ kind: 'account', accountId: 'b', reasonLabel: '限流等待过长' });
    expect(candidates).toHaveBeenCalledTimes(1);
    expect(fallbackRoute).not.toHaveBeenCalled();
    expect(chainInfo).not.toHaveBeenCalled();
  });

  it('三次重试用尽才查候选并换号', () => {
    const { turn, candidates, fallbackRoute } = setup();
    for (const [i, waitMs] of [5000, 20000, 60000].entries()) {
      expect(turn.next(failure('transient'), facts, candidates)).toMatchObject({
        kind: 'retry', waitMs, attempt: i + 1, note: `账号 a 原因，${waitMs / 1000}s 后第 ${i + 1} 次重试`,
      });
    }
    expect(candidates).not.toHaveBeenCalled();
    expect(turn.next(failure('transient'), facts, candidates)).toMatchObject({ kind: 'account', accountId: 'b' });
    expect(candidates.mock.calls).toEqual([['codex']]);
    expect(fallbackRoute).not.toHaveBeenCalled();
  });

  it('换号后又临时故障，从第一次算', () => {
    const { turn, candidates } = setup();
    turn.next(failure('transient'), facts, candidates);
    expect(turn.next(failure('auth'), facts, candidates).kind).toBe('account');
    expect(turn.next(failure('transient'), { ...facts, accountId: 'b' }, candidates)).toMatchObject({ kind: 'retry', attempt: 1, waitMs: 5000 });
  });

  it('回退后清空失败账号和重试次数', () => {
    const { turn, candidates, fallbackRoute } = setup();
    fallbackRoute.mockReturnValueOnce(route('c', 'chain'));
    candidates.mockReturnValueOnce({ ids: ['a'], route: null });
    turn.next(failure('transient'), facts, candidates);
    expect(turn.next(failure('quota'), facts, candidates).kind).toBe('fallback');
    const next = { ...facts, accountId: 'c' };
    expect(turn.next(failure('transient'), next, candidates)).toMatchObject({ kind: 'retry', attempt: 1 });
    expect(turn.next(failure('auth'), next, candidates)).toMatchObject({ kind: 'account', accountId: 'a' });
  });

  it('已有输出且同类型全部失败，链有备选也只提示中途失效', () => {
    const { turn, candidates, fallbackRoute, chainInfo } = setup();
    const ongoing = { ...facts, responses: 1 };
    expect(turn.next(failure('auth'), ongoing, candidates).kind).toBe('account');
    expect(chainInfo).not.toHaveBeenCalled();
    expect(turn.next(failure('quota'), { ...ongoing, accountId: 'b' }, candidates)).toMatchObject({
      kind: 'end', error: expect.stringContaining('账号中途失效'), detail: '所有候选账号均失败：a（失败）；b（失败）',
      stale: { accounts: [['a', '失败'], ['b', '失败']], next: 'Claude' },
    });
    expect(chainInfo.mock.calls).toEqual([['test', 'codex']]);
    expect(fallbackRoute).not.toHaveBeenCalled();
  });

  it('报错当回答，有文字也能回退', () => {
    const { turn, candidates, chainInfo, fallbackRoute } = setup();
    fallbackRoute.mockReturnValueOnce(route('c', 'chain'));
    const decision = result('end_turn', ' model not found ');
    if (decision.kind !== 'failure') throw new Error('应识别为失败');
    expect(decision.message).toBe('model not found');
    expect(turn.next(failure('fatal'), { ...facts, ...decision, tried: { ...tried, sawText: true } }, candidates).kind).toBe('fallback');
    expect(candidates).not.toHaveBeenCalled();
    expect(chainInfo).not.toHaveBeenCalled();
  });

  it('默认路线再失败传 afterDefault 和失败链，仍能转备选类型', () => {
    const { turn, candidates, fallbackRoute } = setup();
    expect(turn.next(failure('fatal'), { ...facts, tried: { ...tried, model: null } }, candidates).kind).toBe('fallback');
    fallbackRoute.mockReturnValueOnce(route('d', 'chain'));
    expect(turn.next(failure('fatal'), { ...facts, accountId: 'c', own: false }, candidates).kind).toBe('fallback');
    const own = { group: 'codex', own: true };
    expect(fallbackRoute.mock.calls).toEqual([
      ['test', { failed: [own] }],
      ['test', { onDefault: true, afterDefault: true, failed: [own, { group: 'codex', own: false }] }],
    ]);
    expect(turn.fallback?.to).toBe('chain');
  });

  it.each(['accountDefault', 'default'] as const)('指定模型失败后拒绝隐式回退 %s', kind => {
    const { turn, candidates, fallbackRoute } = setup();
    fallbackRoute.mockReturnValue(route('b', kind));
    expect(turn.next(failure('fatal'), facts, candidates).kind).toBe('end');
    expect(fallbackRoute).toHaveBeenCalledTimes(1);
  });

  it('回退与失败路线相同不采用', () => {
    const { turn, candidates, fallbackRoute } = setup();
    fallbackRoute.mockReturnValue(route('a'));
    expect(turn.next(failure('fatal'), facts, candidates)).toMatchObject({ kind: 'end', error: '失败' });
    expect(turn.fallback).toBeUndefined();
  });
});
