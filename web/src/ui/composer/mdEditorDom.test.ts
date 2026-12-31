// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { readSegments } from './editorDom';
import { serialize } from '../../core/composer';
import { createChipElement } from './chipElement';
import { applyTextEdit, getSelectionOffsets, highlightEditor, scanDictation, scanEditor, setEditorContent, setSelectionOffsets } from './mdEditorDom';

import { createSessionChip } from './sessionChip';
import { DraftWrites, textToNodes } from './draftWrites';
import { readSessionDraft, writeSessionDraft } from './draft';
import { DictationRange } from './dictationRange';

const hosts: HTMLElement[] = [];
const plain = (base: string): Parameters<DictationRange['replace']>[2] => ({ from, to, insert, caret }) =>
  ({ body: base.slice(0, from) + insert + base.slice(to), span: { from, to: caret } });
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
    range.replace(prefix + suffix, '临时', plain(prefix + suffix));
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
    range.replace(draft.text, '最终', edit => draft.apply(edit, false));
    // 独立按字符来源核对：用户内容原序保留；触及识别段才保留剩下的临时字。
    const touched = !(i & 1) && a !== b ? a <= prefix.length + 2 && b >= prefix.length
      : (a !== b || data !== '') && a < prefix.length + 2 && b > prefix.length;
    const expected = touched ? next : next.replace('临时', '');
    const actual = ser(ed);
    expect(actual.split('最终')).toHaveLength(2);
    expect(actual.replace('最终', '')).toBe(expected);
    expect(ed.contains(slot)).toBe(!!(i & 2));
  }
});

it('附件后会话引用内部的听写落点吸附到引用前', () => {
  const ref = createSessionChip('123', '标题');
  const ed = editor(chip('/a'), ref);
  const snap = scanDictation(ed);
  const from = snap.text.indexOf('123') + 1;
  expect(from).toBeGreaterThan(2);
  snap.apply({ from, to: from, insert: '新', caret: from + 1 }, false);
  expect(scanEditor(ed).text).toBe('\ufffc新\ufffc');
  expect(ed.contains(ref)).toBe(true);
});

it('首行字面对象符不占用下一行的附件索引', () => {
  const file = chip('/b');
  const ed = editor('\ufffc\n', file);
  highlightEditor(ed);
  expect(ed.contains(file)).toBe(true);
  expect(scanEditor(ed).positions).toEqual([2]);
  expect(highlightEditor(ed)).toBe(false);
});

it('听写替换保留两个在途节点的顺序，手动删除则移除它们', () => {
  const a = chip('a'), b = chip('b');
  a.dataset.pending = b.dataset.pending = '';
  const ed = editor('甲', a, b, '乙尾');
  scanDictation(ed).apply({ from: 0, to: 2, insert: '新', caret: 1 }, false);
  expect(scanEditor(ed).text).toBe('新\ufffc\ufffc尾');
  expect(scanEditor(ed).chips).toEqual([a, b]);
  applyTextEdit(ed, { from: 1, to: 3, insert: '', caret: 1 }, false);
  expect(scanEditor(ed).text).toBe('新尾');
  expect(scanEditor(ed).chips).toHaveLength(0);
});

it('附件和文字之间的占位两侧都在补出的空格之后', () => {
  const p = chip('pending');
  p.dataset.pending = '';
  const ed = editor(chip('/a'), p, '后');
  const snap = scanDictation(ed, [{ node: ed, offset: 1 }, { node: ed, offset: 2 }]);
  expect(snap.offsets).toEqual([2, 2]);
  snap.apply({ from: 2, to: 3, insert: '新', caret: 3 }, true);
  expect(ser(ed)).toBe('@"/a" 新');
  expect(scanEditor(ed).positions).toEqual([0, 1]);
  expect(ed.contains(p)).toBe(true);
});

it('会话芯片两侧写回不删引用，替换整颗芯片时只删该引用', () => {
  const h = createSessionChip('123', '标题');
  const ed = editor('前', h, '后');
  const snap = scanDictation(ed);
  snap.apply({ from: 1, to: snap.text.length - 1, insert: '新', caret: 2 }, true);
  expect(ser(ed)).toBe('前新后');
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

it.each(['原稿临时', '原稿临时改', '临时用户', '改临时用户'])('无目标跨段重输：%s', next => {
  const left = next.startsWith('原稿');
  const range = new DictationRange('原稿用户', { from: 2, to: 2 });
  range.replace('原稿用户', '临时', plain('原稿用户'));
  range.move(next, undefined, left ? next.length : next.length - 3);
  const edit = range.replace(next, '最终', plain(next));
  expect(next.slice(0, edit.from) + edit.insert + next.slice(edit.to)).toBe(left ? next + '最终' : next.replace('用户', '最终用户'));
});

it('来源模型：57123，保留非歧义输入、完整识别和占位', () => {
  let seed = 57123;
  const pick = (n: number) => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) % n; };
  const ed = editor(), slot = chip('slot');
  slot.dataset.pending = '';
  type Token = string | { v: string };
  const str = (tokens: Token[]) => tokens.map(x => typeof x === 'string' ? x : x.v).join('');
  const losses: number[] = [];
  for (let i = 0; i < 5000; i++) {
    const mode = i % 5;
    const voice = ['哈哈', '临时', '😀😄', '👩🏽‍💻👍🏻', '哈时哈'][pick(5)];
    const tokens: Token[] = ['前', '哈', ...[...voice].map(v => ({ v })), '哈', '后'];
    const range = new DictationRange('前哈哈后', { from: 2, to: 2 });
    range.replace('前哈哈后', voice, plain('前哈哈后'));
    for (let j = 0, n = 1 + pick(4); j < n; j++) {
      const a = pick(tokens.length + 1), b = a + pick(tokens.length - a + 1);
      const data = ['😃', '甲', '哈', '👨🏻‍🔧', '临改', '乙'.repeat(800), ''][pick(7)];
      const from = str(tokens.slice(0, a)).length, to = str(tokens.slice(0, b)).length;
      const old = str(tokens), next = old.slice(0, from) + data + old.slice(to);
      // 不可观察的重输保留旧来源；仅把边界纯插入中新出现的字符标为用户输入。
      const delta = next.length - old.length;
      const start = tokens.findIndex(x => typeof x !== 'string');
      const end = start + tokens.filter(x => typeof x !== 'string').length;
      const edge = mode && delta > 0 && start >= 0 ? [start, end].find(index => {
        const k = str(tokens.slice(0, index)).length;
        return next.slice(0, k) + next.slice(k + delta) === old;
      }) : undefined;
      if (edge !== undefined) {
        const k = str(tokens.slice(0, edge)).length;
        tokens.splice(edge, 0, ...next.slice(k, k + delta));
      }
      else if (!mode || old !== next) tokens.splice(a, b - a, ...data);
      range.move(next, mode === 0 ? { from, to } : undefined, mode === 1 ? from + data.length : mode === 2 ? 0 : mode === 4 ? next.length : undefined);
    }
    const s = str(tokens), cut = str(tokens.slice(0, pick(tokens.length + 1))).length;
    ed.replaceChildren(s.slice(0, cut), ...(i % 2 ? [slot] : []), s.slice(cut));
    const snap = scanDictation(ed);
    range.replace(snap.text, '最终', edit => snap.apply(edit, false));
    const out = ser(ed);
    expect(out.split('最终')).toHaveLength(2);
    expect(/[\uD800-\uDFFF]/u.test(out)).toBe(false);
    expect(ed.contains(slot)).toBe(!!(i % 2));
    const rest = [...out.replace('最终', '')];
    let index = 0;
    for (const token of tokens) if (typeof token === 'string') {
      index = rest.indexOf(token, index);
      if (index < 0) { losses.push(i); break; }
      index++;
    }
  }
  expect(losses).toEqual([]);
}, 30000);

it('字面对象符与真实芯片互换时只重建位置变化的行', () => {
  const a = chip('/a'), b = chip('/b');
  const ed = editor(a, '甲\n', b, '\ufffc尾');
  highlightEditor(ed);
  const first = ed.firstChild;
  const { text, positions } = scanEditor(ed);
  expect(positions).toEqual([0, 3]);
  setEditorContent(ed, text, [a, b], [0, 4]);
  expect(ed.firstChild).toBe(first);
  expect(scanEditor(ed).positions).toEqual([0, 4]);
  expect(ser(ed)).toBe('@"/a" 甲\n\ufffc @"/b" 尾');
});

it.each([0, 61000])('字面对象符与芯片混排写回：%i', size => {
  const prefix = '文'.repeat(size) + '**甲\ufffc乙**';
  const a = chip('/a.txt'), p = chip('p'), h = createSessionChip('123', '标题');
  p.dataset.pending = '';
  const ed = editor(prefix, a, '临', p, '时', h, '\ufffc');
  const original = ser(ed);
  highlightEditor(ed);
  expect(ser(ed)).toBe(original);
  const snap = scanDictation(ed);
  const from = snap.text.indexOf('临');
  expect(snap.text.slice(from, from + 2)).toBe('临时');
  snap.apply({ from, to: from + 2, insert: '最终', caret: from + 2 }, false);
  expect(scanEditor(ed).chips).toEqual([a, p, h]);
  expect(ser(ed)).toBe(original.replace('临时', '最终'));
});

it.each([1, 2])('前方 %i 个在途占位，写回光标在插入文字末尾', count => {
  const slots = Array.from({ length: count }, () => {
    const p = chip('p');
    p.dataset.pending = '';
    return p;
  });
  const ed = editor('前', ...slots, '临时后');
  scanDictation(ed).apply({ from: 1, to: 3, insert: '最终', caret: 3 }, true);
  expect(getSelectionOffsets(ed)).toEqual({ anchor: 3 + count, focus: 3 + count });
});

it('段内附件删除、占位写回保留原节点', () => {
  const p = chip('p'), a = chip('/a');
  p.dataset.pending = '';
  const ed = editor('临', a, p, '时');
  const snap = scanDictation(ed);
  snap.apply({ from: 0, to: snap.text.length, insert: '最终', caret: 2 }, false);
  expect(scanEditor(ed).chips).toEqual([p]);
  expect(ser(ed)).toBe('最终');
});

it('段内占位写回保留原节点', () => {
  const p = chip('p');
  p.dataset.pending = '';
  const ed = editor('临', p, '时');
  scanDictation(ed).apply({ from: 0, to: 2, insert: '最终', caret: 2 }, false);
  expect(ed.contains(p)).toBe(true);
});

it.each(['恢复替换', '发送', '双听写'])('离线听写与草稿交错：%s', mode => {
  const owner = { id: mode }, writes = new DraftWrites(() => {});
  const original = mode === '双听写' ? '甲临时乙乙乙乙' : '甲甲临时';
  const range = new DictationRange(original, mode === '双听写' ? { from: 3, to: 7 } : { from: 2, to: 3 });
  const voice = { owner, range, cancel() {} };
  writes.start(voice);
  if (mode === '发送') writes.sent(mode);
  if (mode === '双听写') {
    const second = { ...voice, range: new DictationRange(original, { from: 0, to: 0 }) };
    const edit = range.replace(original, '临时', plain(original));
    const body = original.slice(0, edit.from) + edit.insert;
    second.range.move(body);
    writes.start(second);
    writeSessionDraft(mode, { text: body, quotes: [] });
    writes.write(owner, { kind: 'files', items: [{ path: '/a', kind: 'file', previewToken: 'a', isImage: false }] });
    writes.restore(mode, '临时', 'replace');
    writes.write(owner, { kind: 'voice', voice: second, text: '新', final: true });
  } else writes.restore(mode, mode === '发送' ? '临时' : '恢复的原文', 'replace');
  writes.write(owner, { kind: 'voice', voice, text: '最终', final: true });
  expect(readSessionDraft(mode).text).toBe(mode === '双听写' ? '临时新最终' : mode === '发送' ? '临时最终' : '恢复的原文最终');
  writes.write(owner, { kind: 'voice', voice, text: '重复', final: true });
  expect(readSessionDraft(mode).text).not.toContain('重复');
  expect(writes['voices'].size).toBe(0);
});

it('组字积压仅保留最后识别，按入队次序处理恢复和最终结果', () => {
  const ed = editor('甲临时'), owner = { id: '组字' }, writes = new DraftWrites(() => {});
  const voice = { owner, range: new DictationRange('甲临时', { from: 3, to: 3 }), cancel() {} };
  let blocked = true;
  const detach = writes.attach(owner, { ed, blocked: () => blocked, quoted: () => false, save() {}, resume() {},
    uploading() {}, hint() {}, changed() { writes.track(owner.id, ed); } });
  writes.start(voice);
  writes.write(owner, { kind: 'voice', voice, text: '临', final: false });
  writes.restore(owner.id, '恢复', 'append');
  writes.write(owner, { kind: 'voice', voice, text: '最终', final: true });
  blocked = false;
  writes.flush();
  expect(ser(ed)).toBe('甲临时\n恢复最终');
  expect(getSelectionOffsets(ed)).toEqual({ anchor: 8, focus: 8 });
  detach();
});

it.each(['前', '后', '混排', '字面'])('离线听写写回会话芯片：%s', mode => {
  const h = createSessionChip('123', '标题');
  const ed = editor(mode === '字面' ? '前\ufffc' : '前', ...(mode === '后' ? ['临时', h] : [h, '临时']), ...(mode === '混排' ? [chip('/a.txt')] : []), '尾');
  const text = ser(ed), body = scanDictation(ed).text;
  const owner = { id: mode }, writes = new DraftWrites(() => {});
  const from = body.indexOf('临时');
  const voice = { owner, range: new DictationRange(body, { from, to: from + 2 }), cancel() {} };
  writes.start(voice);
  writeSessionDraft(mode, { text, quotes: [] });
  writes.write(owner, { kind: 'voice', voice, text: '最终', final: true });
  const recovered = readSessionDraft(mode).text;
  expect(recovered).toBe(text.replace('临时', '最终'));
  ed.replaceChildren(...textToNodes(recovered));
  highlightEditor(ed);
  expect(ser(ed)).toBe(recovered);
});

it('组字中卸载立即将积压正文写回离线草稿', () => {
  const id = '组字卸载', writes = new DraftWrites(() => {});
  const detach = writes.attach({ id }, { ed: editor(), blocked: () => true, quoted: () => false,
    save() {}, resume() {}, uploading() {}, hint() {}, changed() {} });
  writes.restore(id, '待写', 'replace');
  detach();
  expect(readSessionDraft(id).text).toBe('待写');
});

it('未挂载的匿名来源没有写入目标，只提示一次', () => {
  const notices: string[] = [], writes = new DraftWrites(message => notices.push(message));
  const owner = { id: null };
  for (let i = 0; i < 2; i++) writes.write(owner, { kind: 'files', items: [] });
  expect(notices).toEqual(['文件没有可写入的会话']);
});

it('匿名认领后重复清理旧实例不摘掉当前框', () => {
  const writes = new DraftWrites(() => {}), ed = editor();
  const handlers = { ed, blocked: () => false, quoted: () => false, save() {}, resume() {}, uploading() {}, hint() {}, changed() {} };
  const detach = writes.attach({ id: null }, handlers);
  writes.adopt('重复');
  writes.attach({ id: '重复' }, handlers);
  detach();
  detach();
  writes.restore('重复', '还在');
  expect(ser(ed)).toBe('还在');
});

it('用户插入标点让附件补空格消失，继续听写不能删除用户字', () => {
  const ed = editor(chip('/a'), '尾'), owner = { id: '补空格' }, writes = new DraftWrites(() => {});
  const voice = { owner, range: new DictationRange(scanDictation(ed).text, { from: 2, to: 2 }), cancel() {} };
  writes.attach(owner, { ed, blocked: () => false, quoted: () => false, save() {}, resume() {}, uploading() {}, hint() {},
    changed() { writes.track(owner.id, ed); } });
  writes.start(voice);
  writes.write(owner, { kind: 'voice', voice, text: '临时', final: false });
  ed.querySelector('.cz-chip')!.after('，用户');
  writes.track(owner.id, ed);
  writes.write(owner, { kind: 'voice', voice, text: '最终', final: true });
  expect(ser(ed)).toMatch(/^@"\/a"，用户(?:临时)?最终尾$/);
});

it('永久删除立即清空受阻的文字、文件、听写和在途上传，不清其他编号', () => {
  const writes = new DraftWrites(() => {}), owner = { id: '永久删除' }, ed = editor();
  const handlers = { ed, blocked: () => true, quoted: () => false, save() {}, resume() {},
    uploading() {}, hint() {}, changed() {} };
  writes.attach(owner, handlers);
  writes.begin(owner, [{ el: editor(), setProgress() {} }], null);
  writes.restore(owner.id, '恢复');
  writes.write(owner, { kind: 'files', items: [{ kind: 'file', path: '/a.txt', previewToken: 'a', isImage: false }] });
  const voice = { owner, range: new DictationRange('', { from: 0, to: 0 }), cancel() { writes.stop(voice); } };
  writes.start(voice);
  writes.write(owner, { kind: 'voice', voice, text: '最终', final: true });
  const counts = () => [writes['waiting'].length, writes['voices'].size, writes['uploads'].size];
  expect(counts()).toEqual([3, 1, 1]);
  writes.purge(owner.id);
  expect(counts()).toEqual([0, 0, 0]);
  const other = { id: '其他' };
  writes.attach(other, { ...handlers, ed: editor() });
  writes.restore(other.id, '保留');
  writes.purge(owner.id);
  expect(writes['waiting'].map(entry => entry.owner.id)).toEqual([other.id]);
});

it('组字期间连续取消 100 次听写不积压，保留其他回执', () => {
  const writes = new DraftWrites(() => {}), owner = { id: '积压' }, ed = editor();
  writes.attach(owner, { ed, blocked: () => true, quoted: () => false, save() {}, resume() {},
    uploading() {}, hint() {}, changed() {} });
  writes.restore(owner.id, '恢复');
  for (let i = 0; i < 100; i++) {
    const voice = { owner, range: new DictationRange('', { from: 0, to: 0 }), cancel() {} };
    writes.start(voice);
    writes.write(owner, { kind: 'voice', voice, text: '临', final: false });
    writes.stop(voice);
  }
  expect(writes['waiting']).toHaveLength(1);
  expect(writes['waiting'][0].change.kind).toBe('text');
});

it.each([false, true])('固定种子：300 组连续识别等于只写最终，切走=%s', offline => {
  let seed = 12607;
  const pick = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n;
  const words = ['，好', '。', ' 临', '尾 ', '\n换行', '😀', '最终', ' 两端 '];
  const ed = editor();
  for (let i = 0; i < 300; i++) {
    const middle = Array.from({ length: 1 + pick(5) }, () => words[pick(words.length + 1)] ?? '');
    const final = words[pick(words.length)];
    const run = (partials: string[]) => {
      const pending = chip('/p');
      pending.dataset.pending = '';
      ed.replaceChildren('前', chip('/a.txt'), '尾', chip('/b.txt'), chip('/c.txt'), createSessionChip('123', '标题'), pending, '末');
      const { text, offsets: [from] } = scanDictation(ed, [{ node: ed, offset: i % 9 }]);
      const owner = { id: '连续' }, writes = new DraftWrites(() => {});
      const voice = { owner, range: new DictationRange(text, { from, to: from }), cancel() {} };
      const detach = writes.attach(owner, { ed, blocked: () => false, quoted: () => false, save() {}, resume() {},
        uploading() {}, hint() {}, changed() { writes.track(owner.id, ed); } });
      writes.start(voice);
      for (const part of partials) writes.write(owner, { kind: 'voice', voice, text: part, final: false });
      if (offline) {
        writeSessionDraft(owner.id, { text: ser(ed), quotes: [] });
        detach();
      }
      writes.write(owner, { kind: 'voice', voice, text: final, final: true });
      // 后台重新解析后，原来补的附件分隔符可能已成为真实空格。
      return offline ? readSessionDraft(owner.id).text.replace(/(@"\/[abc]\.txt") +/g, '$1').replace(/ +(?=@"\/)/g, '') : ser(ed);
    };
    expect(run(middle), JSON.stringify({ i, middle, final })).toBe(run([]));
  }
}, 30000);

it('固定种子：500 组混排坐标与草稿往返一致', () => {
  let seed = 57123;
  const ed = editor();
  for (let i = 0; i < 500; i++) {
    ed.replaceChildren();
    for (let j = 0; j < 12; j++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const k = seed % 7;
      const node = k < 4 ? ['文', '\n', '😀', '\ufffc'][k] : k === 4 ? createSessionChip('123', '标题') : chip('/a.txt');
      if (k === 6 && typeof node !== 'string') node.dataset.pending = '';
      ed.append(node);
    }
    const body = scanDictation(ed).text;
    ed.replaceChildren(...textToNodes(ser(ed)));
    expect(scanDictation(ed).text).toBe(body);
  }
}, 15000);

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
