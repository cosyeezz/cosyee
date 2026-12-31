// @vitest-environment jsdom
// 输入框里的会话芯片：粘贴 / 输入本机已知会话的完整 sessionId → 芯片（标题 + 复制按钮）；发送时只还原 sessionId
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createRef, startTransition, Suspense } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { SessionSummary } from '@cosyee/shared';
import { Composer, type ComposerHandle, type ComposerProps } from './Composer';
import { FlowMetaContext, defaultSkillLoader, type FlowMeta } from '../flow/flowContext';
import { readSessionDraft, writeSessionDraft } from './draft';
import { DraftWrites } from './draftWrites';
import { readSegments } from './editorDom';
import { scanEditor, setSelectionOffsets } from './mdEditorDom';
import { chipifySessionRefs, createSessionChip } from './sessionChip';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const A = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const UNKNOWN = '00000000-1111-4222-8333-444444444444';
const titles: Record<string, string> = { [A]: '修复登录' };
const meta: FlowMeta = {
  mcpServers: [],
  loadSkill: defaultSkillLoader,
  findSession: (id) => (titles[id] ? ({ id, title: titles[id] } as SessionSummary) : undefined),
};

let root: Root | null = null;
let host: HTMLElement | null = null;

function mount(extra: Partial<ComposerProps> = {}) {
  const onSend = vi.fn();
  const ref = createRef<ComposerHandle>();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const props: ComposerProps = {
    onSend, onInterrupt: () => {}, running: false,
    pick: async () => ({ items: [], supportsMixed: false }), supportsMixed: false,
    previewInfo: async () => { throw new Error('unused'); }, previewRawUrl: () => '',
    slashCommands: [], skills: [], config: { model: 'sonnet', effort: 'medium' }, onConfigChange: () => {},
    ...extra,
  };
  const wait = new Promise<void>(() => {});
  const block = vi.fn((): never => { throw wait; });
  const Block = block;
  const render = (key = props.sessionKey, pause = false, disabled = props.disabled) => root!.render(<Suspense fallback={null}>
    <FlowMetaContext.Provider value={meta}><Composer ref={ref} {...props} sessionKey={key} disabled={disabled} />{pause && <Block />}</FlowMetaContext.Provider>
  </Suspense>);
  act(() => render());
  const ed = () => host!.querySelector<HTMLElement>('.cz-composer__editor')!;
  const key = (k: string) => {
    act(() => { ed().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })); });
  };
  const type = (text: string) => {
    act(() => {
      ed().textContent = text;
      window.getSelection()!.collapse(ed().firstChild, text.length);
      ed().dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const paste = (text: string) => {
    act(() => {
      ed().focus();
      const sel = window.getSelection()!;
      // 光标放到最后一个文本节点末尾（着色后文字在 .cz-md-line 里）
      const walker = document.createTreeWalker(ed(), NodeFilter.SHOW_TEXT);
      let last: Text | null = null;
      for (let n = walker.nextNode(); n; n = walker.nextNode()) last = n as Text;
      if (!last) last = ed().appendChild(document.createTextNode(''));
      sel.collapse(last, last.data.length);
      const ev = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'clipboardData', { value: { files: [], getData: () => text } });
      ed().dispatchEvent(ev);
    });
  };
  const chips = () => Array.from(ed().querySelectorAll<HTMLElement>('.cz-sref--edit'));
  return { onSend, ref, ed, key, type, paste, chips, render, block };
}

let writeText: ReturnType<typeof vi.fn>;
beforeEach(() => {
  localStorage.clear();
  // jsdom 没有 execCommand：粘贴退回 insertNodesAt
  (document as { execCommand?: unknown }).execCommand = () => false;
  writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  localStorage.clear();
  window.getSelection()?.removeAllRanges();
});

describe('草稿提交边界', () => {
  it('组字中卸载保存正文、引用和附件', () => {
    const quotes = [{ quote: '摘录', reply: '回答' }];
    const { ed, type, ref } = mount({ sessionKey: A, quotes });
    type('正文');
    act(() => { ref.current!.insertChips([{ kind: 'file', path: '/doc.txt' }]); });
    act(() => {
      ed().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      ed().append('组字');
      ed().dispatchEvent(new Event('input', { bubbles: true }));
      root!.render(null);
    });
    expect(readSessionDraft(A)).toEqual({ text: expect.stringMatching(/正文.*doc.txt.*组字/), quotes });
  });

  it('切换和卸载不覆盖后来写入的草稿，发送后不写回', () => {
    const { type, render, ref } = mount({ sessionKey: A });
    type('旧');
    writeSessionDraft(A, { text: '较新' });
    act(() => render(UNKNOWN));
    expect(readSessionDraft(A).text).toContain('较新');
    type('已发');
    act(() => { ref.current!.submit(); root!.render(null); });
    expect(readSessionDraft(UNKNOWN).text).toBe('');
  });

  it.each(['解禁', '切走', '永久删除'])('禁用时先等待，%s 后处理恢复原文', path => {
    const draftWrites = new DraftWrites(vi.fn());
    const m = mount({ sessionKey: A, draftWrites });
    m.type('原文');
    act(() => m.render(A, false, true));
    act(() => draftWrites.restore(A, '恢复'));
    expect(m.ed().textContent).toBe('原文');
    if (path === '永久删除') draftWrites.purge(A);
    act(() => m.render(path === '解禁' ? A : UNKNOWN, false, false));
    expect(m.ed().textContent).toBe(path === '解禁' ? '原文\n恢复' : '');
    expect(readSessionDraft(A).text).toBe(path === '永久删除' ? '' : '原文\n恢复');
  });

  it('分支预填不覆盖未防抖的正文', () => {
    const draftWrites = new DraftWrites(vi.fn());
    const m = mount({ sessionKey: A, draftWrites });
    m.type('未保存');
    act(() => draftWrites.restore(A, '预填', 'prefill'));
    expect(m.ed().textContent).toBe('未保存');
  });

  it('下游暂停渲染时防抖只写已挂载会话', () => {
    vi.useFakeTimers();
    try {
      writeSessionDraft(UNKNOWN, { text: '另一个草稿' });
      const { type, render, block } = mount({ sessionKey: A });
      type('未切走');
      act(() => startTransition(() => render(UNKNOWN, true)));
      expect(block).toHaveBeenCalled();
      act(() => vi.advanceTimersByTime(400));
      expect(readSessionDraft(UNKNOWN).text).toBe('另一个草稿');
      expect(readSessionDraft(A).text).toBe('未切走');
    } finally { vi.useRealTimers(); }
  });

  it('下游暂停渲染时仍能提交已挂载会话', () => {
    const { type, render, ref, block, onSend } = mount({ sessionKey: A });
    type('未切走');
    act(() => startTransition(() => render(UNKNOWN, true)));
    expect(block).toHaveBeenCalled();
    act(() => ref.current!.submit());
    expect(onSend).toHaveBeenCalledWith('未切走', []);
  });
});

describe('明确拒发后恢复原文', () => {
  it('仅写回目标会话，保留新草稿，立即保存且不抢焦点', () => {
    const { ref, ed, type, onSend } = mount({ sessionKey: A });
    type('新草稿');
    ed().blur();
    act(() => {
      expect(ref.current!.restoreRejectedText(UNKNOWN, '其他会话')).toBe(false);
      expect(ref.current!.restoreRejectedText(A, '原文\n第二行')).toBe(true);
    });
    expect(document.activeElement).not.toBe(ed());
    expect(readSessionDraft(A).text).toBe('新草稿\n原文\n第二行');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('输入法组合时暂缓，结束后可恢复至空编辑区', () => {
    const { ref, ed } = mount({ sessionKey: A });
    act(() => {
      ed().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      expect(ref.current!.restoreRejectedText(A, '原文')).toBe(false);
      ed().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      expect(ref.current!.restoreRejectedText(A, '原文')).toBe(true);
    });
    expect(readSessionDraft(A).text).toBe('原文');
  });

  it('不可编辑时返回未消费，不清除草稿', () => {
    writeSessionDraft(A, { text: '原草稿', quotes: [] });
    const { ref } = mount({ sessionKey: A, disabled: true });
    expect(ref.current!.restoreRejectedText(A, '拒发')).toBe(false);
    expect(readSessionDraft(A).text).toBe('原草稿');
  });
});

describe('输入框会话芯片', () => {
  it('粘贴已知 sessionId 变成会话芯片，发送时还原成文字（不算附件）', () => {
    const m = mount();
    m.type('看看 ');
    m.paste(A);
    const [chip, ...rest] = m.chips();
    expect(rest).toHaveLength(0);
    expect(chip!.querySelector('.cz-sref__title')!.textContent).toBe('修复登录');
    expect(chip!.title).toContain(A);
    expect(m.ed().textContent).not.toContain(A);
    m.key('Enter');
    expect(m.onSend).toHaveBeenCalledWith(`看看 ${A}`, []);
  });

  it('输入完整 id 后也转成芯片；未知 id、行内代码里的不转', () => {
    const m = mount();
    m.type(`${UNKNOWN} \`${A}\``);
    expect(m.chips()).toHaveLength(0);
    m.type(`问 ${A}`);
    expect(m.chips()).toHaveLength(1);
  });

  it('粘贴整段 会话「标题」（sessionId: id） 只出一个芯片', () => {
    const m = mount();
    m.paste(`会话「旧名」（sessionId: ${A}）`);
    expect(m.chips()).toHaveLength(1);
    expect(m.ed().textContent).not.toContain('旧名');
  });

  it('复制按钮复制完整 id，点芯片不打开附件预览', async () => {
    const m = mount();
    m.paste(A);
    const chip = m.chips()[0]!;
    await act(async () => { chip.querySelector<HTMLButtonElement>('.cz-sref__copy')!.click(); });
    expect(writeText).toHaveBeenCalledWith(A);
    act(() => { chip.querySelector<HTMLElement>('.cz-sref__title')!.click(); });
    expect(document.querySelector('.cz-preview')).toBeNull();
  });

  it('草稿里的会话文字恢复后仍是芯片', () => {
    writeSessionDraft('s1', { text: `接着 ${A}`, quotes: [] });
    const m = mount({ sessionKey: 's1' });
    expect(m.chips()).toHaveLength(1);
  });
});

describe('chipifySessionRefs / readSegments', () => {
  it('整段引用内只有字面对象符时可转换，包含真实节点时不吞节点', () => {
    const ed = document.createElement('div');
    const old = createSessionChip(A, '旧');
    ed.append('会话「', old, `」（sessionId: ${A}） 会话「\ufffc」（sessionId: ${A}）`);
    expect(chipifySessionRefs(ed, id => titles[id])).toBe(true);
    expect(scanEditor(ed).chips[0]).toBe(old);
    expect(scanEditor(ed).text).toBe(`会话「\ufffc」（sessionId: ${A}） \ufffc`);
  });

  it('选区恰好止于芯片之前，退格交给浏览器', () => {
    const { ed, chips } = mount();
    ed().replaceChildren('甲', createSessionChip(A, '标题'));
    setSelectionOffsets(ed(), 0, 1);
    const event = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true });
    act(() => { ed().dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(false);
    expect(chips()).toHaveLength(1);
  });

  it('列表缩进映射真实引用位置，退格不误删字面对象符', () => {
    const m = mount();
    m.type(`- \ufffc ${A}`);
    const ed = m.ed(), old = m.chips()[0];
    setSelectionOffsets(ed, 2, 2);
    m.key('Tab');
    expect(scanEditor(ed).text).toBe('  - \ufffc \ufffc');
    expect(scanEditor(ed).positions).toEqual([6]);
    setSelectionOffsets(ed, 5, 5);
    m.key('Backspace');
    expect(scanEditor(ed).text).toBe('  - \ufffc \ufffc');
    expect(m.chips()[0]).toBe(old);
  });

  it('已知会话编号前的字面对象符不占用芯片', () => {
    const ed = document.createElement('div');
    const old = createSessionChip(A, '旧');
    ed.append(`前\ufffc ${A} `, old, '\ufffc');
    expect(chipifySessionRefs(ed, id => titles[id])).toBe(true);
    expect(ed.querySelectorAll('.cz-sref--edit')[1]).toBe(old);
    expect(readSegments(ed)).toEqual([{ t: 'text', text: `前\ufffc 会话「修复登录」（sessionId: ${A}） 会话「旧」（sessionId: ${A}）\ufffc` }]);
  });
  it('换成芯片后 readSegments 输出还原文字，光标落在芯片之后', () => {
    const ed = document.createElement('div');
    ed.contentEditable = 'true';
    document.body.appendChild(ed);
    ed.textContent = `a ${A} b`;
    window.getSelection()!.collapse(ed.firstChild, ed.textContent.length);
    expect(chipifySessionRefs(ed, (id) => titles[id])).toBe(true);
    expect(ed.querySelectorAll('.cz-sref--edit')).toHaveLength(1);
    expect(readSegments(ed)).toEqual([{ t: 'text', text: `a ${A} b` }]);
    expect(chipifySessionRefs(ed, (id) => titles[id])).toBe(false); // 已是芯片，不再重复
    ed.remove();
  });

  it('标题里的首条请求和附件路径不进入消息', () => {
    const ed = document.createElement('div');
    ed.append(createSessionChip(A, '@"F:/Cosyee/.cosyee-attachments/paste.png" 请优化界面'));
    expect(readSegments(ed)).toEqual([{ t: 'text', text: A }]);
  });

  it('芯片本身：标题 + 复制按钮，悬停完整 id', () => {
    const el = createSessionChip(A, '修复登录');
    expect(el.classList.contains('cz-chip')).toBe(true);
    expect(el.contentEditable).toBe('false');
    expect(el.title).toContain(A);
    expect(el.querySelector('button.cz-sref__copy')).not.toBeNull();
  });
});
