import { describe, expect, it } from 'vitest';
import type { Turn } from '@cosyee/shared';
import type { ConvState } from '../core/reducer';
import { keepOlderTurns } from './useSessionStream';

const t = (n: number): Turn =>
  ({ id: `t${n}`, userId: `u${n}`, userText: `q${n}`, attachments: [], status: 'done', statusText: '', steps: [], answer: '', subagents: [], skills: [], startedAt: n }) as Turn;
const conv = (from: number, to: number, meta = {}): ConvState =>
  ({ turns: Array.from({ length: to - from + 1 }, (_, i) => t(from + i)), meta, book: null, ...(from > 0 ? { turnOffset: from } : {}) }) as unknown as ConvState;

describe('keepOlderTurns（重连只替换最新一页）', () => {
  it('拒绝未结束的边界和消息已改写的重叠页', () => {
    const prev = conv(3, 9);
    prev.turns[5]!.status = 'running';
    expect(keepOlderTurns(prev, conv(9, 10), 9)).toBeNull();
    prev.turns[5]!.status = 'done';
    prev.turns[6]!.userId = 'rewritten';
    expect(keepOlderTurns(prev, conv(9, 10), 9)).toBeNull();
  });

  it('保留最新一页之前已加载的轮次，用新页替换尾部', () => {
    const prev = conv(3, 9);
    const nextMeta = { fresh: true };
    const next = conv(9, 10, nextMeta);
    const r = keepOlderTurns(prev, next, 9)!;
    expect(r.turns.map((x) => x.id)).toEqual(['t3', 't4', 't5', 't6', 't7', 't8', 't9', 't10']);
    expect(r.turns[0]).toBe(prev.turns[0]);
    expect(r.turns[6]).toBe(next.turns[0]);
    expect(r.turnOffset).toBe(3);
    expect(r.meta).toBe(nextMeta);
  });

  it('之前只加载了最新一页、或轮次对不上（rewind 过）时返回 null，按整体替换处理', () => {
    expect(keepOlderTurns(conv(9, 9), conv(9, 10), 9)).toBeNull();
    expect(keepOlderTurns(conv(3, 5), conv(9, 10), 9)).toBeNull();
    const rewound = conv(3, 9);
    rewound.turns[5] = { ...rewound.turns[5]!, id: 'tx' };
    expect(keepOlderTurns(rewound, conv(9, 10), 9)).toBeNull();
  });
});
