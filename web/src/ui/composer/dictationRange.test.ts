import { describe, expect, it } from 'vitest';
import { computeDictationReplace, DictationRange } from './dictationRange';

function applyToString(base: string, from: number, to: number, insert: string): string {
  return base.slice(0, from) + insert + base.slice(to);
}

const apply = (base: string) => ({ from, to, insert, caret }: ReturnType<typeof computeDictationReplace>['edit']) =>
  ({ body: applyToString(base, from, to, insert), span: { from, to: caret } });

it.each([
  ['甲甲', '甲', 0, 1, '新甲'], ['甲甲', '甲甲甲', 2, 2, '甲甲甲新'],
  ['😀', '𐈀', 1, 0, '𐈀新'], ['😀', '😁', undefined, 0, '😁新'], ['😀', '𐈀', undefined, 0, '𐈀新'],
] as const)('推断替换 %s → %s，光标 %s 不越界或拆开代理对', (old, next, caret, to, expected) => {
  const range = new DictationRange(old, { from: 0, to });
  range.move(next, undefined, caret);
  const edit = range.replace(next, '新', apply(next));
  expect(applyToString(next, edit.from, edit.to, edit.insert)).toBe(expected);
});

it.each(['哈', '😀'])('光标错位时重复的 %s 可能插在段内，保留所有文字', word => {
  const range = new DictationRange('前后', { from: 1, to: 1 });
  range.replace('前后', word.repeat(2), apply('前后'));
  const body = `前${word.repeat(3)}后`;
  range.move(body, undefined, 0);
  const edit = range.replace(body, '最终', apply(body));
  expect(applyToString(body, edit.from, edit.to, edit.insert)).toBe(`前${word.repeat(3)}最终后`);
});

it('光标错位且后缀不符时不能把末字替换算成段前输入', () => {
  const range = new DictationRange('前后', { from: 1, to: 1 });
  range.replace('前后', '临时', apply('前后'));
  const body = '前临改后';
  range.move(body, undefined, 1);
  const edit = range.replace(body, '最终', apply(body));
  expect(applyToString(body, edit.from, edit.to, edit.insert)).toBe('前临改最终后');
});

it.each([1, 3])('同字插入有可信光标 %i 时仍能区分段首和段尾', caret => {
  const range = new DictationRange('', { from: 0, to: 0 });
  range.replace('', '哈哈', apply(''));
  range.move('哈哈哈', undefined, caret);
  const edit = range.replace('哈哈哈', '最终', apply('哈哈哈'));
  expect(applyToString('哈哈哈', edit.from, edit.to, edit.insert)).toBe(caret === 1 ? '哈最终' : '最终哈');
});

describe('computeDictationReplace', () => {
  it('在光标处连续替换听写段，支持二遍识别改字与缩短', () => {
    let text = '前缀 后缀';
    let span = { from: 3, to: 3 };

    // 第一次 partial
    const r1 = computeDictationReplace(text.length, span, '你好世');
    text = applyToString(text, r1.edit.from, r1.edit.to, r1.edit.insert);
    span = r1.nextSpan;
    expect(text).toBe('前缀 你好世后缀');
    expect(span).toEqual({ from: 3, to: 6 });
    expect(r1.edit.caret).toBe(6);

    // 二遍识别加标点并改字
    const r2 = computeDictationReplace(text.length, span, '你好，世界。');
    text = applyToString(text, r2.edit.from, r2.edit.to, r2.edit.insert);
    span = r2.nextSpan;
    expect(text).toBe('前缀 你好，世界。后缀');
    expect(span).toEqual({ from: 3, to: 9 });

    // 二遍识别精简文本
    const r3 = computeDictationReplace(text.length, span, '你好');
    text = applyToString(text, r3.edit.from, r3.edit.to, r3.edit.insert);
    span = r3.nextSpan;
    expect(text).toBe('前缀 你好后缀');
    expect(span).toEqual({ from: 3, to: 5 });
  });

  it('当外部清空或缩短文本时自动钳制区间不越界', () => {
    const r = computeDictationReplace(2, { from: 10, to: 15 }, '新内容');
    expect(r.edit).toEqual({ from: 2, to: 2, insert: '新内容', caret: 5 });
    expect(r.nextSpan).toEqual({ from: 2, to: 5 });
  });
});
