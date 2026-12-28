// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { readSegments } from './editorDom';
import { serialize } from '../../core/composer';
import { createChipElement } from './chipElement';
import { applyTextEdit, getSelectionOffsets, highlightEditor, scanDictation, scanEditor, setSelectionOffsets } from './mdEditorDom';

import { DictationRange } from './dictationRange';

const hosts: HTMLElement[] = [];
function editor(...nodes: (string | HTMLElement)[]): HTMLElement {
  const ed = document.createElement('div');
  ed.contentEditable = 'true';
  document.body.appendChild(ed);
  hosts.push(ed);
  for (const n of nodes) ed.append(typeof n === 'string' ? document.createTextNode(n) : n);
  return ed;
}
afterEach(() => {
  hosts.splice(0).forEach((h) => h.remove());
  window.getSelection()?.removeAllRanges();
});
const chip = (path: string) => createChipElement({ kind: 'file', path, label: '' });
const ser = (ed: HTMLElement) => serialize(readSegments(ed));

it('固定种子：随机替换、插删和占位移动不覆盖用户字或最终识别', () => {
  let seed = 92668;
  const pick = (n: number) => (((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n);
  const ed = editor();
  const slot = chip('pending');
  slot.setAttribute('data-pending', '');
  for (let i = 0; i < 4000; i++) {
    const prefix = '前'.repeat(pick(6)), suffix = '后'.repeat(pick(6));
    const range = new DictationRange(prefix + suffix, { from: prefix.length, to: prefix.length });
    range.replace(prefix + suffix, '临时');
    const old = prefix + '临时' + suffix;
    const a = pick(old.length + 1), b = a + pick(old.length - a + 1);
    const data = ['用户', '😄', '改', ''][pick(a === b ? 3 : 4)];
    const next = old.slice(0, a) + data + old.slice(b);
    const at = pick(next.length + 1);
    const left = document.createTextNode(next.slice(0, at));
    const right = document.createTextNode(next.slice(at));
    ed.replaceChildren(left, right);
    if (i & 2) ed.insertBefore(slot, right);
    const caret = a + data.length;
    const draft = scanDictation(ed, [caret < at ? { node: left, offset: caret } : { node: right, offset: caret - at }]);
    expect(draft.offsets[0]).toBe(caret);
    range.move(draft.text, i & 1 ? { from: a, to: b } : undefined, draft.offsets[0]);
    draft.apply(range.replace(draft.text, '最终'), false);
    // 独立按字符来源核对：用户内容原序保留；触及识别段才保留剩下的临时字。
    const touched = (a !== b || data !== '') && a < prefix.length + 2 && b > prefix.length;
    const expected = touched ? next : next.replace('临时', '');
    const actual = ser(ed);
    expect(actual.split('最终')).toHaveLength(2);
    expect(actual.replace('最终', '')).toBe(expected);
    expect(ed.contains(slot)).toBe(!!(i & 2));
  }
});

it('段首占位两侧映射到同一坐标，写回时占位仍在识别之前', () => {
  const slot = chip('pending');
  slot.setAttribute('data-pending', '');
  const ed = editor('前', slot, '临时后');
  const draft = scanDictation(ed, [{ node: ed, offset: 1 }, { node: ed, offset: 2 }]);
  expect(draft.offsets).toEqual([1, 1]);
  draft.apply({ from: 1, to: 3, insert: '最终', caret: 3 }, false);
  expect(slot.previousSibling?.textContent).toBe('前');
  expect(ser(ed)).toBe('前最终后');
});

describe('mdEditorDom', () => {
  it('着色后序列化文本不变，标签保留且是同一个元素', () => {
    const c = chip('/a/b.ts');
    const ed = editor('# 标题 **粗**\n- 项 ', c, ' `x`\n\n结尾\n');
    const before = ser(ed);
    expect(highlightEditor(ed)).toBe(true);
    expect(ser(ed)).toBe(before);
    expect(ed.contains(c)).toBe(true);
    expect(ed.querySelectorAll('.cz-md-b').length).toBe(1);
    expect(ed.querySelector('.cz-md-h1')).not.toBeNull();
    expect(ed.querySelector('.cz-md-icode')?.textContent).toBe('x');
  });

  it('再次着色没有变化（幂等，不写 DOM）', () => {
    const ed = editor('a **b**\n- c');
    highlightEditor(ed);
    const html = ed.innerHTML;
    expect(highlightEditor(ed)).toBe(false);
    expect(ed.innerHTML).toBe(html);
  });

  it('只改中间一行时前后行的 DOM 节点保持不变', () => {
    const ed = editor('第一行\n第二行\n第三行');
    highlightEditor(ed);
    const lines = Array.from(ed.children);
    const mid = lines[1].firstChild as Text;
    mid.data = '第二行 **粗**\n'; // 模拟用户在中间行输入（行尾换行仍在）
    highlightEditor(ed);
    expect(ed.children[0]).toBe(lines[0]);
    expect(ed.children[ed.children.length - 1]).toBe(lines[2]);
    expect(ser(ed)).toBe('第一行\n第二行 **粗**\n第三行');
  });

  it('光标偏移在重新着色前后保持不变', () => {
    const ed = editor('abc **def** ghi\n- 列表项');
    const node = ed.firstChild as Text;
    const sel = window.getSelection()!;
    sel.collapse(node, 8);
    expect(getSelectionOffsets(ed)).toEqual({ anchor: 8, focus: 8 });
    highlightEditor(ed);
    expect(getSelectionOffsets(ed)).toEqual({ anchor: 8, focus: 8 });
    setSelectionOffsets(ed, 20);
    expect(getSelectionOffsets(ed)).toEqual({ anchor: 20, focus: 20 });
  });

  it('末尾换行 + 占位 br：序列化不多出换行', () => {
    const ed = editor('- a\n');
    highlightEditor(ed);
    expect(ed.lastChild?.nodeName).toBe('BR');
    expect(ser(ed)).toBe('- a\n');
  });

  it('applyTextEdit：替换文本并把光标放到 caret，标签不丢', () => {
    const c = chip('/x.png');
    const ed = editor('- 看 ', c, ' 这个');
    highlightEditor(ed);
    const { text } = scanEditor(ed);
    applyTextEdit(ed, { from: text.length, to: text.length, insert: '\n- ', caret: text.length + 3 });
    expect(ser(ed)).toBe('- 看 @"/x.png" 这个\n- ');
    expect(ed.contains(c)).toBe(true);
    expect(getSelectionOffsets(ed)).toEqual({ anchor: text.length + 3, focus: text.length + 3 });
  });

  it('删除范围覆盖标签时标签一并被删', () => {
    const c = chip('/y.ts');
    const ed = editor('- ', c);
    const { text } = scanEditor(ed);
    applyTextEdit(ed, { from: 0, to: text.length, insert: '', caret: 0 });
    expect(ed.querySelector('.cz-chip')).toBeNull();
    expect(ser(ed)).toBe('');
  });

  it('几千字符的着色耗时可接受', () => {
    const ed = editor(Array.from({ length: 400 }, (_, i) => `- 第 ${i} 项 **粗** \`c\``).join('\n'));
    const t = performance.now();
    highlightEditor(ed);
    expect(performance.now() - t).toBeLessThan(1500);
  });
});

describe('删空后的占位 <br>', () => {
  const html = (s: string) => {
    const ed = editor();
    ed.innerHTML = s;
    return ed;
  };

  it('唯一一行被删空只剩 <br>：不算换行，编辑区清空', () => {
    const ed = html('<span class="cz-md-line"><br></span>');
    expect(scanEditor(ed).text).toBe('');
    highlightEditor(ed);
    expect(ed.innerHTML).toBe('');
  });

  it('最后一行被删空：只保留上一行的换行', () => {
    const ed = html('<span class="cz-md-line">a\n</span><span class="cz-md-line"><br></span>');
    expect(scanEditor(ed).text).toBe('a\n');
  });

  it('中间行的 <br> 仍按换行算', () => {
    const ed = html('<span class="cz-md-line"><br></span><span class="cz-md-line">b</span>');
    expect(scanEditor(ed).text).toBe('\nb');
  });
});
