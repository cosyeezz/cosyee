import { describe, expect, it } from 'vitest';
import { mergeThreeWay } from './threeWay.js';

describe('单条文本三方合并', () => {
  it.each([
    ['旧', '旧', '新', '新'],
    ['旧', '我', '旧', '我'],
    ['旧', '同', '同', '同'],
    ['', '', '新增', '新增'],
    ['旧', '', '旧', ''],
    ['a\nb\n', 'A\nb\n', 'a\nB\n', 'A\nB\n'],
    ['a\nb\nc', 'A\nb\nc', 'a\nb\nC', 'A\nb\nC'],
    ['a\nb\nc\n', 'a\nc\n', 'x\na\nb\nc\ny\n', 'x\na\nc\ny\n'],
    ['a\nb\n', 'x\na\nb\n', 'A\nb\n', 'x\nA\nb\n'],
    ['a\nb\nc\n', 'A\nb\nc\n', 'A\nb\nC\n', 'A\nb\nC\n'],
    ['a\nb\n', 'x\na\nb\n', 'x\na\nB\n', 'x\na\nB\n'],
    ['a\r\nb\r\n', 'A\r\nb\r\n', 'a\r\nB\r\n', 'A\r\nB\r\n'],
  ])('无冲突且交换两侧结果相同 #%#', (base, user, next, text) => {
    const expected = { kind: 'merged', text };
    expect(mergeThreeWay(base, user, next)).toEqual(expected);
    expect(mergeThreeWay(base, next, user)).toEqual(expected);
  });

  it.each([
    ['旧', '用户', '新出厂'],
    ['', '用户', '新出厂'],
    ['a\nb\n', 'a\nx\nb\n', 'a\ny\nb\n'],
    ['a\nb\nc\n', 'a\nc\n', 'a\nB\nc\n'],
    ['a\nb\nc\n', 'c\n', 'a\nx\nb\nc\n'],
    ['a\nb\nc\n', 'A\nb\nC\n', 'a\nb\nD\n'],
    ['a\n', 'a', 'a\nb\n'],
  ])('冲突不返回部分结果或标记文本 #%#', (base, user, next) => {
    const expected = { kind: 'pending', reason: 'conflict' };
    expect(mergeThreeWay(base, user, next)).toEqual(expected);
    expect(mergeThreeWay(base, next, user)).toEqual(expected);
  });

  it('无底稿、非文本、重复行定位不唯一均不猜测', () => {
    expect(mergeThreeWay(null, '我', '新')).toEqual({ kind: 'pending', reason: 'no-base' });
    expect(mergeThreeWay('旧', '旧', '\0')).toEqual({ kind: 'pending', reason: 'non-text' });
    expect(mergeThreeWay('a\na\nb\n', 'a\nb\n', 'a\na\nB\n')).toEqual({ kind: 'pending', reason: 'ambiguous' });
  });

  it('限制文本长度、行数和矩阵大小，单方改动无需分配矩阵', () => {
    for (const base of ['a'.repeat(262145), 'a\n'.repeat(4097), 'a\n'.repeat(1000)]) {
      expect(mergeThreeWay(base, base + 'x', 'y')).toEqual({ kind: 'pending', reason: 'limit' });
      expect(mergeThreeWay(base, base, 'y')).toEqual({ kind: 'merged', text: 'y' });
    }
  });
});
