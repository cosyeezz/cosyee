import { describe, expect, it } from 'vitest';
import type { CachePoint, CompactMark, SessionMeta, Turn } from '@cosyee/shared';
import { compactMarkOf } from '../../core/reducer/cacheHit';
import { buildDividers, placeDividers } from './dividers';
import { isHiddenTurn } from './format';
import { groupSteered } from './mergeSteer';

function makeTurn(id: string, over: Partial<Turn> = {}): Turn {
  return {
    id,
    userText: `问题 ${id}`,
    attachments: [],
    status: 'done',
    statusText: '',
    steps: [],
    answer: '答复',
    subagents: [],
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_001_000,
    ...over,
  };
}

function pt(id: string, turn: number, model?: string): CachePoint {
  return { id, turn, input: 100, create: 0, read: 0, rate: 0, ...(model !== undefined ? { model } : {}) };
}

function cmp(id: string, over: Partial<CompactMark> = {}): CompactMark {
  return {
    id,
    turn: 1,
    trigger: 'manual',
    pre: 182_400,
    post: 24_100,
    durationMs: 12_000,
    after: null,
    at: 1_700_000_010_000,
    ...over,
  };
}

describe('buildDividers', () => {
  it('meta 为空或无记录时返回空数组', () => {
    const turns = [makeTurn('t0')];
    expect(buildDividers(turns, undefined)).toEqual([]);
    expect(buildDividers(turns, {})).toEqual([]);
  });

  it('模型切换：首个模型不算切换，跳过无 model 的点，按是否该轮首点决定 before / after', () => {
    const turns = [makeTurn('t0'), makeTurn('t1'), makeTurn('t2')];
    const meta: SessionMeta = {
      cache: [
        pt('m0', 0), // 无 model，跳过（但仍占第 0 轮首点）
        pt('m1', 0, 'claude-opus-4-6'), // 会话首个有 model 的点，不算切换
        pt('m2', 1), // 第 1 轮首点无 model
        pt('m3', 1, 'claude-sonnet-4-6'), // 第 1 轮中途切模型 → after turn 1
        pt('m4', 2, 'claude-sonnet-4-6'), // 同模型，不生成
        pt('m5', 2, 'claude-haiku-4-5-20251001'), // 第 2 轮中途再切 → after turn 2
        pt('m6', 3, 'claude-opus-4-6'), // 第 3 轮首点切回 → before turn 3
      ],
    };

    const res = buildDividers(turns, meta);
    expect(res).toHaveLength(3);
    expect(res[0]).toMatchObject({
      key: 'model:m3',
      kind: 'model',
      text: '已切换到 Sonnet 4.6',
      anchor: { turn: 1, pos: 'after' },
    });
    expect(res[0]!.title).toContain('claude-sonnet-4-6');
    expect(res[1]).toMatchObject({
      key: 'model:m5',
      kind: 'model',
      text: '已切换到 Haiku 4.5',
      anchor: { turn: 2, pos: 'after' },
    });
    expect(res[2]).toMatchObject({
      key: 'model:m6',
      kind: 'model',
      text: '已切换到 Opus 4.6',
      anchor: { turn: 3, pos: 'before' },
    });
  });

  it('压缩：按 after 所在轮决定 before / after，只显示用量，区分估算与实测', () => {
    const turns = [makeTurn('t0'), makeTurn('t1', { local: true, answer: '' }), makeTurn('t2')];
    const meta: SessionMeta = {
      cache: [pt('m0', 0, 'claude-sonnet-4-6'), pt('m1', 2, 'claude-sonnet-4-6')],
      compactions: [
        // 会话开头（after: null）→ before 0
        compactMarkOf({ uuid: 'c0', compactMetadata: { trigger: 'auto', preTokens: 182_400, postTokens: 24_100, afterEstimated: true, durationMs: 12_000 } }, 0, null, 1_700_000_000_000)!,
        // 隐藏轮手动 /compact（after 在上一轮 0 < 1）→ before 1
        cmp('c1', { turn: 1, trigger: 'manual', pre: 95_600, post: null, durationMs: null, after: 'm0' }),
        // 轮中途自动压缩（after 在本轮 2 === 2）→ after 2
        compactMarkOf({ uuid: 'c2', compact_metadata: { trigger: 'auto', pre_tokens: 150_000, post_tokens: 30_000, after_estimated: false, duration_ms: 65_000 } }, 2, 'm1', 1_700_000_000_000)!,
      ],
    };

    const res = buildDividers(turns, meta);
    expect(res).toHaveLength(3);

    expect(res[0]).toMatchObject({
      key: 'compact:c0',
      kind: 'compact',
      text: '压缩 · 182k → 约 24k',
      anchor: { turn: 0, pos: 'before' },
    });
    expect(meta.compactions?.[0]).toMatchObject({ afterEstimated: true });
    expect(res[0]!.title).toBeUndefined();

    expect(res[1]).toMatchObject({
      key: 'compact:c1',
      kind: 'compact',
      text: '压缩前 96k',
      anchor: { turn: 1, pos: 'before' },
    });
    expect(res[1]!.title).toBeUndefined();

    expect(res[2]).toMatchObject({
      key: 'compact:c2',
      kind: 'compact',
      text: '压缩 · 150k → 30k',
      anchor: { turn: 2, pos: 'after' },
    });
  });

  it('前值或后值缺失时保留真实用量，不补零', () => {
    const mark = compactMarkOf({ uuid: 'c', compact_metadata: { post_tokens: 432 } }, 0, null, 1)!;
    expect(buildDividers([], { compactions: [mark] })[0]?.text).toBe('压缩后 约 432');
    expect(buildDividers([], { compactions: [{ ...mark, post: null }] })[0]?.text).toBe('压缩');
  });

  it('同位置连续多条事件按发生顺序排列', () => {
    const turns = [makeTurn('t0'), makeTurn('t1')];
    const meta: SessionMeta = {
      cache: [
        pt('m0', 0, 'claude-opus-4-6'),
        pt('m1', 0, 'claude-sonnet-4-6'), // 第 0 轮中途切模型
        pt('m2', 0, 'claude-haiku-4-5-20251001'), // 压缩后又切模型
      ],
      compactions: [
        cmp('c1', { turn: 0, trigger: 'auto', after: 'm1' }), // 发生在 m1 之后、m2 之前
      ],
    };

    const res = buildDividers(turns, meta);
    expect(res.map((d) => d.key)).toEqual(['model:m1', 'compact:c1', 'model:m2']);
  });
});

describe('placeDividers', () => {
  it('跨轮、末尾的隐藏命令归前一个执行组，模型切换仍在组外', () => {
    const allTurns = [
      makeTurn('t0'),
      makeTurn('t1', { local: true, answer: '' }), // 中间的 /compact
      makeTurn('t2'),
      makeTurn('t3', { local: true, answer: '' }), // 末尾刚执行的 /compact
    ];
    const visible = allTurns.filter((t) => !isHiddenTurn(t));
    const groups = groupSteered(visible);

    const meta: SessionMeta = {
      cache: [pt('m0', 0, 'claude-opus-4-6'), pt('m1', 2, 'claude-sonnet-4-6')],
      compactions: [
        cmp('c1', { turn: 1, trigger: 'manual', after: 'm0' }),
        cmp('c2', { turn: 3, trigger: 'manual', after: 'm1' }),
      ],
    };

    const placed = placeDividers(allTurns, groups, buildDividers(allTurns, meta));
    expect(placed.beforeGroup[0]).toEqual([]);
    expect(placed.beforeGroup[1]!.map((d) => d.key)).toEqual(['model:m1']);
    expect(placed.inGroup.map(list => list.map(d => d.item.key))).toEqual([['compact:c1'], ['compact:c2']]);
    expect(placed.afterGroup[0]).toEqual([]);
    expect(placed.afterGroup[1]).toEqual([]);
    expect(placed.trailing).toEqual([]);
  });

  it('插话合并组：插话轮之前的提示与轮中途压缩都插进组内，按工具定位到步骤之间', () => {
    const tool = (id: string) => ({ kind: 'tool' as const, id, name: 'Bash', input: {}, summary: id });
    // t0 未交付（answer 为空）+ t1 为插话 → 合并成第 0 组；合并后步骤 [a, b, c, d]
    const allTurns = [
      makeTurn('t0', { answer: '', steps: [tool('a'), tool('b')] }),
      makeTurn('t1', { steer: true, answer: '合并答复', steps: [tool('c'), tool('d')] }),
      makeTurn('t2'),
    ];
    const groups = groupSteered(allTurns);
    expect(groups).toHaveLength(2);

    const meta: SessionMeta = {
      cache: [
        { ...pt('m0', 0, 'claude-opus-4-6'), tools: ['a'] },
        { ...pt('m1', 0, 'claude-opus-4-6'), tools: ['b'] },
        { ...pt('m2', 1, 'claude-sonnet-4-6'), tools: ['c'] }, // 插话轮首点切模型 → 第 1 轮步骤开头（at 2）
        { ...pt('m3', 1, 'claude-sonnet-4-6'), tools: ['d'] },
      ],
      compactions: [
        cmp('c0', { turn: 0, trigger: 'auto', after: 'm0' }), // 第 0 轮中途，工具 a 之后（at 1）
        cmp('c1', { turn: 1, trigger: 'auto', after: 'm2' }), // 第 1 轮中途，工具 c 之后（at 3）
      ],
    };

    const placed = placeDividers(allTurns, groups, buildDividers(allTurns, meta));
    expect(placed.inGroup[0]!.map((d) => `${d.item.key}@${d.at}`)).toEqual(['compact:c0@1', 'model:m2@2', 'compact:c1@3']);
    expect(placed.beforeGroup[0]).toEqual([]);
    expect(placed.afterGroup[0]).toEqual([]);
    expect(placed.trailing).toEqual([]);
  });

  it('轮中途的提示找不到对应工具时放在该轮步骤开头，且组内位置不回退', () => {
    const tool = (id: string) => ({ kind: 'tool' as const, id, name: 'Bash', input: {}, summary: id });
    const allTurns = [makeTurn('t0', { steps: [tool('a'), tool('b'), tool('c')] })];
    const groups = groupSteered(allTurns);
    const meta: SessionMeta = {
      cache: [
        { ...pt('m0', 0, 'claude-opus-4-6'), tools: ['b'] },
        pt('m1', 0, 'claude-opus-4-6'), // 没有工具
        { ...pt('m2', 0, 'claude-opus-4-6'), tools: ['gone'] }, // 步骤里不存在
      ],
      compactions: [
        cmp('c0', { turn: 0, trigger: 'auto', after: 'm1' }), // 往前找到 m0 的 b → at 2
        cmp('c1', { turn: 0, trigger: 'auto', after: 'm2' }), // gone 找不到，b 找到 → at 2
      ],
    };
    const placed = placeDividers(allTurns, groups, buildDividers(allTurns, meta));
    expect(placed.inGroup[0]!.map((d) => `${d.item.key}@${d.at}`)).toEqual(['compact:c0@2', 'compact:c1@2']);

    const noTools: SessionMeta = { cache: [pt('m0', 0, 'claude-opus-4-6'), pt('m1', 0)], compactions: [cmp('c0', { turn: 0, trigger: 'auto', after: 'm0' })] };
    expect(placeDividers(allTurns, groups, buildDividers(allTurns, noTools)).inGroup[0]!.map((d) => d.at)).toEqual([0]);
  });

  it('锚点下标越界（如回退边界）不抛错，自然落到末尾或忽略', () => {
    const allTurns = [makeTurn('t0')];
    const groups = groupSteered(allTurns);
    const meta: SessionMeta = {
      cache: [pt('m0', 0, 'claude-opus-4-6'), pt('m1', 99, 'claude-sonnet-4-6')],
      compactions: [
        cmp('c-neg', { turn: -1, after: null }),
        cmp('c-high', { turn: 50, after: 'm0' }),
      ],
    };

    const placed = placeDividers(allTurns, groups, buildDividers(allTurns, meta));
    // 负下标被忽略，超出末尾的 before 落到 trailing
    expect(placed.beforeGroup[0]).toEqual([]);
    expect(placed.trailing.map((d) => d.key)).toEqual(['model:m1']);
    expect(placed.inGroup[0]!.map(d => d.item.key)).toEqual(['compact:c-high']);
  });

  it('进行中的 /compact 轮与 note=continue 轮不被 isHiddenTurn 隐藏；续接轮并进前一组，压缩分隔提示落在组内续接轮的步骤开头', () => {
    const activeCompact = makeTurn('t1', {
      local: true,
      userText: '/compact focus',
      status: 'understanding',
      statusText: '正在压缩上下文…',
      answer: '',
    });
    const doneCompact = makeTurn('t1', {
      local: true,
      userText: '/compact focus',
      status: 'done',
      answer: '',
    });
    const cont = makeTurn('t2', {
      note: 'continue',
      userText: 'The conversation was compacted at your request. Continue the task from the summary.',
      answer: '继续执行',
    });

    expect(isHiddenTurn(activeCompact)).toBe(false);
    expect(isHiddenTurn(doneCompact)).toBe(true);
    expect(isHiddenTurn(cont)).toBe(false);

    const allTurns = [makeTurn('t0'), doneCompact, cont];
    const visible = allTurns.filter((t) => !isHiddenTurn(t));
    expect(visible.map((t) => t.id)).toEqual(['t0', 't2']);
    const groups = groupSteered(visible);
    const meta: SessionMeta = {
      cache: [pt('m0', 0, 'claude-sonnet-4-6')],
      compactions: [cmp('c1', { turn: 1, trigger: 'manual', after: 'm0' })],
    };
    expect(groups).toHaveLength(1);
    expect(groups[0]!.parts.map((t) => t.id)).toEqual(['t0', 't2']);
    const placed = placeDividers(allTurns, groups, buildDividers(allTurns, meta));
    expect(placed.beforeGroup[0]).toEqual([]);
    expect(placed.inGroup[0]!.map((d) => [d.at, d.item.key])).toEqual([[groups[0]!.bases[1], 'compact:c1']]);

    // 压缩锚在前一轮「之后」（历史里压缩轮没成轮时）：同样落在前一轮末尾、续接轮之前
    const meta2: SessionMeta = {
      cache: [{ ...pt('m0', 0, 'claude-sonnet-4-6'), tools: ['x'] }],
      compactions: [cmp('c2', { turn: 0, trigger: 'manual', after: 'm0' })],
    };
    const placed2 = placeDividers(allTurns, groups, buildDividers(allTurns, meta2));
    expect(placed2.inGroup[0]!.map((d) => [d.at, d.item.key])).toEqual([[groups[0]!.bases[1], 'compact:c2']]);
  });
});
