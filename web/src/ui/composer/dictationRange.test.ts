import { describe, expect, it } from 'vitest';
import { computeDictationReplace } from './dictationRange';

function applyToString(base: string, from: number, to: number, insert: string): string {
  return base.slice(0, from) + insert + base.slice(to);
}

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
