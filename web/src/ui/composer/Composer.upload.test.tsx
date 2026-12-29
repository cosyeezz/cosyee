// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { PickedItem } from '@cosyee/shared';
import { readSessionDraft, writeSessionDraft } from './draft';
import { DraftWrites } from './draftWrites';
import { createChipElement } from './chipElement';
import { createSessionChip } from './sessionChip';
import { DictationRange } from './dictationRange';
import { setSelectionOffsets, scanEditor } from './mdEditorDom';
import { api } from '../../core/api';
import { Composer, type ComposerHandle, type ComposerProps } from './Composer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

const UP = 'C:\\Users\\u\\.cosyee\\uploads\\1795354327668-0123456789ab\\';

/** 可以手动结束的上传：记下每次调用的进度回调和 resolve / reject */
function controlledUpload() {
  const calls: { name: string; progress?: (r: number) => void; resolve: (i: PickedItem) => void; reject: (e: unknown) => void }[] = [];
  const upload = vi.fn((_blob: Blob, name: string, progress?: (r: number) => void) =>
    new Promise<PickedItem>((resolve, reject) => { calls.push({ name, progress, resolve, reject }); }));
  const done = (i: number, isImage = false) =>
    act(async () => {
      calls[i]!.resolve({ path: UP + calls[i]!.name, kind: 'file', previewToken: `t${i}`, isImage });
      await Promise.resolve();
    });
  return { upload, calls, done };
}

function mount(extra: Partial<ComposerProps>) {
  const onSend = vi.fn();
  const pick = vi.fn(async () => ({ items: [] as PickedItem[], supportsMixed: false }));
  const ref = createRef<ComposerHandle>();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const props: ComposerProps = {
    onSend, onInterrupt: () => {}, running: false,
    pick, supportsMixed: false,
    previewInfo: async () => { throw new Error('unused'); }, previewRawUrl: () => '',
    slashCommands: [], skills: [], config: { model: 'sonnet', effort: 'medium' }, onConfigChange: () => {},
    ...extra,
  };
  act(() => root!.render(<Composer ref={ref} {...props} />));
  const ed = () => host!.querySelector<HTMLElement>('.cz-composer__editor')!;
  const plus = () => host!.querySelector<HTMLButtonElement>('button[aria-label="添加文件"]')!;
  const input = () => host!.querySelector<HTMLInputElement>('.cz-composer__file');
  const sendBtn = () => host!.querySelector<HTMLButtonElement>('.cz-composer__btn--send');
  const pending = () => ed().querySelectorAll('.cz-chip--pending');
  const chips = () => ed().querySelectorAll('.cz-chip:not([data-pending])');
  const choose = (files: File[]) =>
    act(async () => {
      Object.defineProperty(input()!, 'files', { value: files, configurable: true });
      input()!.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve(); // prepareUpload（jsdom 没有 createImageBitmap，原样返回）
      await Promise.resolve();
    });
  const enter = () => act(() => { ed().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
  const block = (state: Partial<ComposerProps>) => act(() => root!.render(<Composer ref={ref} {...props} {...state} />));
  const switchTo = (key: string) => act(() => root!.render(<Composer ref={ref} {...props} sessionKey={key} />));
  const pasteImage = () => act(() => {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { files: [file('clip.png', 1, 'image/png')] } });
    ed().dispatchEvent(event);
  });
  const pair = (show: 'both' | 'first' | 'second') => act(() => root!.render(<>
    {show !== 'second' && <Composer key="first" ref={ref} {...props} />}
    {show !== 'first' && <Composer key="second" {...props} />}
  </>));
  const layers = (keys: string) => act(() => root!.render(<>{[...keys].map(key => <Composer key={key} {...props} />)}</>));
  return { layers, pair, block, switchTo, pasteImage, onSend, pick, ref, ed, plus, input, sendBtn, pending, chips, choose, enter, host: host! };
}

const file = (name: string, size = 10, type = 'text/plain') => {
  const f = new File(['x'], name, { type });
  if (size !== 1) Object.defineProperty(f, 'size', { value: size });
  return f;
};
const menuLabels = () => [...document.querySelectorAll('.cz-menu__row .cz-menu__label')].map((n) => n.textContent);
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.restoreAllMocks();
});

describe('同编号交接保护', () => {
  it('交出编辑权后旧框引用变更不能覆盖新稿', () => {
    const writes = new DraftWrites(vi.fn()), id = '旧框引用变更';
    const m = mount({ sessionKey: id, draftWrites: writes });
    act(() => writes['current'](id)!.save());
    writeSessionDraft(id, { text: '新稿', quotes: [] });
    m.block({ quotes: [] });
    expect(readSessionDraft(id).text).toBe('新稿');
  });

  it('交接到重新渲染之间的发送点击不能触发预检', () => {
    const writes = new DraftWrites(vi.fn()), id = '旧框发送预检', beforeSend = vi.fn(() => true);
    const m = mount({ sessionKey: id, draftWrites: writes, beforeSend });
    act(() => m.ref.current!.appendText('正文'));
    act(() => {
      writes['current'](id)!.save();
      m.sendBtn()!.click();
    });
    expect(beforeSend).not.toHaveBeenCalled();
    expect(m.onSend).not.toHaveBeenCalled();
  });

  it('旧框迟到的 input 不读取输入法状态', () => {
    const m = mount({ sessionKey: '旧框输入事件', draftWrites: new DraftWrites(vi.fn()) });
    m.pair('both');
    const input = new InputEvent('input', { bubbles: true });
    const read = vi.spyOn(input, 'isComposing', 'get');
    act(() => { m.ed().dispatchEvent(input); });
    expect(read).not.toHaveBeenCalled();
  });

  it('禁用期间的组字开始不能阻塞重新启用后的恢复', () => {
    const id = '禁用组字';
    const m = mount({ sessionKey: id, disabled: true, draftWrites: new DraftWrites(vi.fn()) });
    act(() => { m.ed().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
    m.block({ disabled: false });
    act(() => { expect(m.ref.current!.restoreRejectedText(id, '恢复', 'replace')).toBe(true); });
    expect(m.ed().textContent).toBe('恢复');
  });
  const rewindTargets = [{ id: 'target', text: '原文' }];
  const key = (ed: HTMLElement, key: string) => act(() => {
    ed.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });

  it.each([1, 2])('交出编辑权清除连续 %i 次 Escape 和回退菜单，不截获新框 Enter', presses => {
    const onRewind = vi.fn();
    const m = mount({ sessionKey: '回退交接', draftWrites: new DraftWrites(vi.fn()), rewindTargets, onRewind });
    m.layers('A');
    const old = m.ed();
    for (let i = 0; i < presses; i++) key(old, 'Escape');
    const menu = () => m.host.querySelector('.cz-rewind');
    expect(!!menu()).toBe(presses === 2);
    m.layers('AB');
    const next = m.host.querySelectorAll<HTMLElement>('.cz-composer__editor')[1];
    act(() => {
      next.focus();
      next.textContent = '新稿';
      next.dispatchEvent(new Event('input', { bubbles: true }));
    });
    key(next, 'Enter');
    expect(onRewind).not.toHaveBeenCalled();
    expect(m.onSend).toHaveBeenCalledWith('新稿', []);
    m.layers('A');
    if (presses === 1) key(old, 'Escape');
    expect(menu()).toBeNull();
  });

  it('普通禁用也卸载已打开的回退菜单', () => {
    const m = mount({ rewindTargets, onRewind: vi.fn() });
    key(m.ed(), 'Escape');
    key(m.ed(), 'Escape');
    expect(m.host.querySelector('.cz-rewind')).not.toBeNull();
    m.block({ disabled: true });
    expect(m.host.querySelector('.cz-rewind')).toBeNull();
  });

  it.each([['文字', true], ['附件', true], ['文字', false], ['附件', false]] as const)(
    '缓存入口追加%s，新稿已保存=%s，先卸载旧框不合稿', (kind, saved) => {
      vi.useFakeTimers();
      try {
        const sessionKey = `缓存${kind}${saved}`;
        const m = mount({ sessionKey, draftWrites: new DraftWrites(vi.fn()) });
        m.pair('first');
        const cached = m.ref.current!, old = m.ed();
        act(() => cached.appendText('old'));
        m.pair('both');
        const next = m.host.querySelectorAll<HTMLElement>('.cz-composer__editor')[1];
        act(() => {
          next.textContent = 'new';
          next.dispatchEvent(new Event('input', { bubbles: true }));
          if (saved) vi.advanceTimersByTime(350);
        });
        expect(readSessionDraft(sessionKey).text).toBe(saved ? 'new' : 'old');
        act(() => {
          if (kind === '文字') cached.appendText('late');
          else cached.insertChips([{ kind: 'file', path: '/x.txt' }]);
        });
        m.pair('second');
        expect(readSessionDraft(sessionKey).text).toBe(saved ? 'new' : 'old');
        m.layers('');
        expect(readSessionDraft(sessionKey).text).toBe('new');
        expect(old.textContent).toBe('old');
      } finally { vi.useRealTimers(); }
    });

  it.each(['交接', '禁用', '锁定'])('缓存入口实时检查%s，不聚焦、恢复或提交', mode => {
    const beforeSend = vi.fn(() => true), sessionKey = `只读${mode}`;
    const m = mount({ sessionKey, beforeSend, draftWrites: new DraftWrites(vi.fn()) });
    if (mode === '交接') m.pair('first');
    const cached = m.ref.current!, focus = vi.spyOn(m.ed(), 'focus');
    if (mode === '交接') m.pair('both');
    else m.block(mode === '禁用' ? { disabled: true } : { lock: '锁定' });
    act(() => {
      cached.focusQuote(0);
      cached.submit();
      expect(cached.restoreRejectedText(sessionKey, '迟到')).toBe(false);
    });
    expect(beforeSend).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
  });

  it('旧框禁用队列、停止和通话，普通禁用不影响这些按钮', () => {
    const action = vi.fn();
    const m = mount({ sessionKey: '动作', draftWrites: new DraftWrites(vi.fn()), running: true, disabled: true,
      queue: [{ id: 'q', text: '原文', mode: 'later', at: 1 }], onQueueSendNow: action, onQueueCancel: action,
      onInterrupt: action, onCall: action });
    m.pair('first');
    const buttons = m.host.querySelectorAll<HTMLButtonElement>('.cz-queue__btn, button[aria-label="停止"], button[aria-label="通话模式"]');
    expect(buttons).toHaveLength(4);
    const click = () => act(() => buttons.forEach(button => button.click()));
    click();
    expect(action).toHaveBeenCalledTimes(4);
    action.mockClear();
    m.pair('both');
    click();
    expect(action).not.toHaveBeenCalled();
    expect([...buttons].every(button => button.disabled)).toBe(true);
  });
});

describe('会话发送保护', () => {
  it.each(['光标', '新匿名框', '切回根节点', '切回文本节点'])('文件选择返回：%s', async mode => {
    const notify = vi.fn();
    const sessionKey = mode.startsWith('切回') ? mode : undefined;
    const m = mount({ draftWrites: new DraftWrites(notify), sessionKey });
    act(() => m.ref.current!.appendText('甲乙'));
    const ed = m.ed();
    if (mode === '切回根节点') {
      ed.replaceChildren('甲', '乙');
      window.getSelection()!.collapse(ed, 1);
    } else {
      setSelectionOffsets(ed, 1, 1);
      expect(window.getSelection()!.anchorNode?.nodeType).toBe(Node.TEXT_NODE);
    }
    document.dispatchEvent(new Event('selectionchange'));
    let finish!: () => void;
    m.pick.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ items: [{ path: '/a', kind: 'file', previewToken: 'a', isImage: false }], supportsMixed: false });
    }));
    act(() => m.plus().click());
    act(() => m.plus().focus());
    window.getSelection()?.removeAllRanges();
    if (sessionKey || mode === '新匿名框') {
      m.switchTo('other');
      m.block({});
      expect(m.ed()).toBe(ed);
      if (!sessionKey) act(() => m.ref.current!.appendText('新稿'));
    }
    await act(async () => finish());
    if (mode === '新匿名框') {
      expect(scanEditor(ed).text).toBe('新稿');
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith('文件没有可写入的会话');
    } else {
      expect(scanEditor(ed).text).toBe(sessionKey ? '甲乙 \ufffc ' : '甲 \ufffc 乙');
      expect(m.chips()).toHaveLength(1);
      expect(notify).not.toHaveBeenCalled();
    }
  });

  it('仅有引用不接受预填', () => {
    const draftWrites = new DraftWrites(vi.fn());
    const m = mount({ draftWrites, sessionKey: 'quoted', quotes: [{ quote: '引用', reply: '' }] });
    act(() => draftWrites.restore('quoted', '预填', 'prefill'));
    expect(m.ed().textContent).toBe('');
  });

  it.each(['录音', '等最终', '取消组字', '选区', '新匿名框', '附件标点'])('听写归属：%s', async mode => {
    const recorder = await import('../../core/speech/recorder');
    const stream = await import('../../core/speech/sttStream');
    const close = vi.fn(), cancel = vi.fn(), notify = vi.fn();
    vi.spyOn(recorder, 'micSupport').mockReturnValue({ ok: true });
    const open = vi.spyOn(recorder, 'openMic').mockResolvedValue({ rate: 16000, close, resume() {}, alive: () => true });
    vi.spyOn(stream, 'isSupported').mockReturnValue(true);
    const start = vi.spyOn(stream, 'startSession').mockReturnValue({ active: true, sendPcm() {}, end() {}, cancel });
    const batch = vi.spyOn(api, 'stt').mockResolvedValue({ text: '整段' });
    const draftWrites = new DraftWrites(notify);
    const m = mount({ draftWrites, sessionKey: mode === '新匿名框' ? undefined : mode });
    act(() => m.ref.current!.appendText('甲乙'));
    if (mode === '附件标点') {
      m.ed().replaceChildren(createChipElement({ path: '/a.txt', kind: 'file', label: '' }), '尾');
      window.getSelection()!.collapse(m.ed(), 1);
    } else setSelectionOffsets(m.ed(), 0, 1);
    document.dispatchEvent(new Event('selectionchange'));
    const click = (label: string) => act(async () => m.host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click());
    await click('语音输入');
    const cb = start.mock.calls[0][0];
    if (mode === '附件标点') {
      act(() => cb.onPartial!('，好', ''));
      expect(readSessionDraft(mode).text).toBe('@"/a.txt"，好尾');
      act(() => cb.onFinal!('最终'));
      expect(readSessionDraft(mode).text).toBe('@"/a.txt" 最终尾');
    } else if (mode === '选区') {
      act(() => cb.onFinal!('新'));
      expect(m.ed().textContent).toBe('新乙');
    } else if (mode === '取消组字') {
      act(() => { m.ed().dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
      act(() => cb.onPartial!('积压', ''));
      m.block({ callActive: true });
      act(() => { m.ed().dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); });
      expect(m.ed().textContent).toBe('甲乙');
    } else if (mode === '新匿名框') {
      await click('正在听写，点击结束');
      m.switchTo('other');
      m.block({});
      act(() => m.ref.current!.appendText('新稿'));
      expect(draftWrites['voices'].size).toBe(1);
      act(() => { cb.onPartial!('一', ''); cb.onPartial!('二', ''); cb.onFinal!('三'); });
      expect(m.ed().textContent).toBe('新稿');
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith('语音识别结果没有可写入的会话');
      expect(draftWrites['voices'].size).toBe(0);
    } else {
      open.mock.calls[0][0](new Float32Array(8000));
      if (mode === '等最终') await click('正在听写，点击结束');
      act(() => draftWrites.purge(mode));
      expect(close).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
      await act(async () => { cb.onFallback!('fallback', '流式识别不可用'); });
      expect(batch).not.toHaveBeenCalled();
    }
  });

  it('卸载时保留外部恢复和本框防抖输入', async () => {
    const m = mount({ sessionKey: 'merge' });
    act(() => m.ref.current!.appendText('本地'));
    writeSessionDraft('merge', { text: '外部', quotes: [] });
    await m.switchTo('other');
    expect(readSessionDraft('merge').text).toBe('外部\n本地');
  });

  it.each(['😀', '@"/a.txt"', '会话「甲」（sessionId: 123）'])('旧框仅 input 不把 %s 的差异写入新稿', original => {
    const writes = new DraftWrites(vi.fn());
    writeSessionDraft('late', { text: original, quotes: [] });
    const m = mount({ sessionKey: 'late', draftWrites: writes });
    m.pair('both');
    act(() => writes.restore('late', '新版', 'replace'));
    act(() => {
      m.ed().replaceChildren(original === '😀' ? '😃' : original.startsWith('@')
        ? createChipElement({ path: '/b.txt', kind: 'file', label: '' }) : createSessionChip('123', '乙'));
      m.ed().dispatchEvent(new InputEvent('input', { bubbles: true }));
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(readSessionDraft('late').text).toBe('新版');
  });

  it('旧框交出编辑权时关闭斜杠菜单，迟到的编辑事件不再触发跟踪和提交', () => {
    const draftWrites = new DraftWrites(vi.fn()), beforeSend = vi.fn(() => true);
    const m = mount({ sessionKey: '菜单', draftWrites, beforeSend, slashCommands: ['compact'] });
    m.pair('first');
    const scroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn();
    try { act(() => m.ref.current!.appendText('/co')); }
    finally { Element.prototype.scrollIntoView = scroll; }
    expect(m.host.querySelector('.cz-slash')).not.toBeNull();
    m.pair('both');
    const old = m.host.querySelector('.cz-composer')!;
    expect(old.querySelector('.cz-slash')).toBeNull();
    const target = vi.spyOn(draftWrites, 'target'), track = vi.spyOn(draftWrites, 'track');
    act(() => {
      for (const type of ['beforeinput', 'input', 'compositionstart', 'compositionend']) {
        m.ed().dispatchEvent(new Event(type, { bubbles: true }));
      }
      m.ref.current!.submit();
    });
    expect(target).not.toHaveBeenCalled();
    expect(track).not.toHaveBeenCalled();
    expect(beforeSend).not.toHaveBeenCalled();
  });

  it('旧框不能从预览或退格删除附件', () => {
    const m = mount({ sessionKey: '预览', draftWrites: new DraftWrites(vi.fn()) });
    m.pair('first');
    act(() => m.ref.current!.appendText('前'));
    const node = createChipElement({ path: '/a.txt', kind: 'file', label: '' });
    m.ed().append(node);
    act(() => node.click());
    expect(document.querySelector('.cz-preview__remove')).not.toBeNull();
    m.pair('both');
    expect(document.querySelector('.cz-preview__remove')).toBeNull();
    window.getSelection()!.collapse(m.ed(), m.ed().childNodes.length);
    act(() => { m.ed().dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true })); });
    expect(m.ed().contains(node)).toBe(true);
  });

  it('旧框不发送旧引用、不接受语音、选文件、粘贴、拖放和引用删除', async () => {
    const draftWrites = new DraftWrites(vi.fn()), u = controlledUpload(), onRemoveQuote = vi.fn(), paste = vi.fn();
    const m = mount({ sessionKey: 'readonly', draftWrites, upload: u.upload, paste, onRemoveQuote, quotes: [{ quote: '旧引', reply: '旧答' }] });
    m.pair('both');
    act(() => draftWrites.restore('readonly', '新版', 'replace'));
    writeSessionDraft('readonly', { text: '新版', quotes: [{ quote: '新引', reply: '新答' }] });
    const old = m.host.querySelector('.cz-composer')!;
    act(() => {
      m.sendBtn()!.click();
      m.plus().click();
      old.querySelector<HTMLButtonElement>('.cz-composer__quotes button')!.click();
      const drop = new Event('drop', { bubbles: true });
      Object.defineProperty(drop, 'dataTransfer', { value: { types: ['Files'], files: [file('a')] } });
      m.ed().dispatchEvent(drop);
    });
    await m.pasteImage();
    await m.choose([file('b')]);
    expect(m.onSend).not.toHaveBeenCalled();
    expect(onRemoveQuote).not.toHaveBeenCalled();
    expect(old.querySelector<HTMLTextAreaElement>('textarea')!.disabled).toBe(true);
    expect(m.pick).not.toHaveBeenCalled();
    expect(paste).not.toHaveBeenCalled();
    expect(u.upload).not.toHaveBeenCalled();
    expect(old.querySelector<HTMLButtonElement>('[aria-label="语音输入"]')!.disabled).toBe(true);
    expect(readSessionDraft('readonly').text).toBe('新版');
  });

  it('已卸载匿名框和已删除编号都不能补登记上传', () => {
    const writes = new DraftWrites(vi.fn());
    writes.purge('已删除');
    writes.begin({ id: null, detached: true }, [], null);
    writes.begin({ id: '已删除' }, [], null);
    expect(writes['uploads'].size).toBe(0);
  });

  it('匿名框只跟踪和重置本框的待显示听写', () => {
    const writes = new DraftWrites(vi.fn()), m = mount({ draftWrites: writes });
    m.pair('first');
    const owner = writes['current'](null)!.owner;
    const range = new DictationRange('', { from: 0, to: 0 });
    const reset = vi.spyOn(range, 'reset'), move = vi.spyOn(range, 'move');
    writes.start({ owner, range, cancel() {} });
    m.pair('both');
    const other = writes['current'](null)!;
    writes.sent(other.owner);
    writes.track(other.owner, other.ed);
    expect(reset).not.toHaveBeenCalled();
    expect(move).not.toHaveBeenCalled();
    act(() => m.ref.current!.appendText('本框'));
    expect(move).toHaveBeenCalled();
    m.enter();
    expect(reset).toHaveBeenCalledOnce();
  });

  it('匿名下层卸载即释放自己的在途登记', async () => {
    const draftWrites = new DraftWrites(vi.fn()), u = controlledUpload();
    const m = mount({ draftWrites, upload: u.upload });
    m.pair('first');
    await m.choose([file('a')]);
    m.pair('both');
    m.pair('second');
    expect(draftWrites['uploads'].size).toBe(0);
    await u.done(0);
    expect(m.chips()).toHaveLength(0);
  });

  it('匿名下层首发认领实际提交者，另一框的在途请求不迁移', async () => {
    const draftWrites = new DraftWrites(vi.fn()), u = controlledUpload();
    const m = mount({ draftWrites, upload: u.upload, onSend: () => draftWrites.adopt('first') });
    m.pair('first');
    act(() => m.ref.current!.appendText('首发'));
    m.pair('both');
    const b = draftWrites['current'](null)!;
    const input = m.host.querySelectorAll<HTMLInputElement>('input[type=file]')[1];
    Object.defineProperty(input, 'files', { value: [file('b')] });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    m.enter();
    expect(draftWrites['current']('first')?.ed).toBe(m.ed());
    expect(draftWrites['current'](null)?.ed).toBe(b.ed);
    act(() => draftWrites.adopt('second'));
    expect(draftWrites.count('second')).toBe(1);
    expect(draftWrites['editors'].has(null)).toBe(false);
    expect(draftWrites['uploads'].has(b.owner)).toBe(false);
    await u.done(0);
    expect(b.ed.querySelectorAll('.cz-chip:not([data-pending])')).toHaveLength(1);
    expect(m.chips()).toHaveLength(0);
  });

  it('匿名首发只认领栈顶，上传和听写留给发起者', async () => {
    const draftWrites = new DraftWrites(vi.fn()), u = controlledUpload();
    const m = mount({ draftWrites, upload: u.upload });
    m.pair('first');
    act(() => m.ref.current!.appendText('原稿'));
    const owner = draftWrites['current'](null)!.owner;
    const voice = { owner, range: new DictationRange('原稿', { from: 2, to: 2 }), cancel() {} };
    draftWrites.start(voice);
    await m.choose([file('a')]);
    m.pair('both');
    const b = draftWrites['current'](null)!;
    act(() => {
      b.ed.textContent = '新版';
      b.ed.dispatchEvent(new InputEvent('input', { bubbles: true }));
      draftWrites.adopt('named');
      draftWrites.restore('named', '编号回执');
    });
    expect(b.ed.textContent).toBe('新版\n编号回执');
    expect(draftWrites['current'](null)?.ed).toBe(m.ed());
    expect(draftWrites.count('named')).toBe(0);
    m.pair('first');
    await u.done(0);
    act(() => {
      draftWrites.write(owner, { kind: 'voice', voice, text: '最终', final: true });
      draftWrites.restore('named', '迟到');
    });
    expect(scanEditor(m.ed()).text).toBe('原稿 \ufffc 最终');
    expect(m.chips()).toHaveLength(1);
    expect(draftWrites['current']('named')).toBeUndefined();
  });

  it.each(['ABC', 'ACB', 'BAC', 'BCA', 'CAB', 'CBA'])('三层同编号按 %s 卸载', async order => {
    const draftWrites = new DraftWrites(vi.fn()), u = controlledUpload();
    const m = mount({ sessionKey: order, draftWrites, upload: u.upload });
    m.layers('A');
    await m.choose([file('层')]);
    act(() => u.calls[0].progress!(0.5));
    m.layers('AB');
    let keys = 'ABC';
    for (const key of order) {
      m.layers(keys);
      const editors = [...m.host.querySelectorAll('.cz-composer__editor')];
      expect(editors.map(e => e.getAttribute('contenteditable'))).toEqual([...keys].map(k => String(k === keys.at(-1))));
      expect(editors.map(e => e.querySelectorAll('[data-pending]').length)).toEqual([...keys].map(k => Number(k === keys.at(-1))));
      expect(editors.at(-1)!.textContent).toContain('50%');
      expect(draftWrites.count(order)).toBe(1);
      keys = keys.replace(key, '');
    }
    await u.done(0);
    expect(m.chips()).toHaveLength(1);
    m.layers('');
    expect(draftWrites['current'](order)).toBeUndefined();
    expect(draftWrites.count(order)).toBe(0);
    expect(draftWrites['uploads'].has(order)).toBe(false);
  });

  it('同编号底稿未变也忽略旧框仅 input 的中间替换', () => {
    const writes = new DraftWrites(vi.fn());
    writeSessionDraft('middle', { text: '甲乙丙', quotes: [] });
    const m = mount({ sessionKey: 'middle', draftWrites: writes });
    m.pair('both');
    const a = m.ed();
    act(() => {
      a.textContent = '甲新丙';
      a.dispatchEvent(new InputEvent('input', { bubbles: true }));
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(a.textContent).toBe('甲新丙');
    expect(readSessionDraft('middle').text).toBe('甲乙丙');
  });

  it('同编号操作接手：上框卸载后恢复的正文立即保存', () => {
    const writes = new DraftWrites(vi.fn());
    const m = mount({ sessionKey: 'resume', draftWrites: writes });
    m.pair('both');
    m.pair('first');
    act(() => writes.restore('resume', '恢复'));
    expect(m.ed().textContent).toBe('恢复');
    expect(readSessionDraft('resume').text).toBe('恢复');
  });

  it('新匿名框挂载不打断另一匿名框正在进行的组字', () => {
    const writes = new DraftWrites(vi.fn());
    const m = mount({ sessionKey: null, draftWrites: writes });
    m.pair('first');
    const a = m.ed();
    act(() => { a.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); });
    m.pair('both');
    const track = vi.spyOn(writes, 'track');
    act(() => { a.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); });
    expect(track).toHaveBeenCalled();
  });

  it('同编号操作交接之后，旧框迟到的组字结束不提交编辑', () => {
    const writes = new DraftWrites(vi.fn());
    const m = mount({ sessionKey: 'late-ime', draftWrites: writes });
    m.pair('first');
    const a = m.ed();
    act(() => {
      a.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      a.textContent = '原n';
      writes.restore('late-ime', '待');
    });
    m.pair('both');
    const b = writes['current']('late-ime')!.ed;
    expect(b.textContent).toBe('原n\n待');
    act(() => {
      a.textContent = '原你';
      a.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true }));
      a.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
      writes.restore('late-ime', '恢复');
    });
    const track = vi.spyOn(writes, 'track');
    const flushWrites = vi.spyOn(writes, 'flush');
    act(() => { a.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })); });
    expect(flushWrites).not.toHaveBeenCalled();
    expect(track).not.toHaveBeenCalled();
    expect(b.textContent).toBe('原n\n待\n恢复');
    expect(readSessionDraft('late-ime').text).toBe(b.textContent);
  });

  it.each(['compositionstart', 'beforeinput', 'focusin'])('旧框不接手：%s', async type => {
    const writes = new DraftWrites(vi.fn());
    const m = mount({ sessionKey: type, draftWrites: writes });
    await m.pair('both');
    const [a, b] = m.host.querySelectorAll<HTMLElement>('.cz-composer__editor');
    act(() => {
      b.textContent = '别处';
      b.dispatchEvent(new InputEvent('input', { bubbles: true }));
      a.dispatchEvent(new Event(type, { bubbles: true }));
    });
    expect(a.textContent).toBe('');
    act(() => writes.restore(type, '恢复'));
    expect(b.textContent).toBe('别处\n恢复');
    expect(writes['current'](type)?.ed).toBe(b);
  });

  it.each(['timer', 'ime', 'clean', 'multi timer', 'multi ime', 'focus'])('同编号操作接手：%s', async mode => {
    const writes = new DraftWrites(vi.fn());
    writeSessionDraft(mode, { text: '原稿', quotes: [] });
    const m = mount({ sessionKey: mode, draftWrites: writes });
    await m.pair('first');
    const a = m.ed();
    const input = (el: HTMLElement, data: string) => act(() => {
      el.append(data);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data }));
    });
    const compose = (type: string) => act(() => { a.dispatchEvent(new CompositionEvent(type, { bubbles: true })); });
    if (mode.endsWith('ime')) await compose('compositionstart');
    if (mode === 'focus') await act(() => a.focus());
    else if (mode !== 'clean') await input(a, '本地');
    await m.pair('both');
    const b = writes['current'](mode)!.ed;
    if (mode.startsWith('multi')) await input(b, '新正文');
    else await act(() => writes.restore(mode, '迟到拒发'));
    if (mode === 'focus') expect(b.textContent).toContain('迟到拒发');
    await m.pair('first');
    if (mode.endsWith('ime')) await compose('compositionend');
    await act(() => { window.dispatchEvent(new Event('pagehide')); });
    const expected = '原稿' + (['clean', 'focus'].includes(mode) ? '' : '本地') + (mode.startsWith('multi') ? '新正文' : '\n迟到拒发');
    expect(a.textContent).toBe(expected);
    expect(readSessionDraft(mode).text).toBe(expected);
    await m.enter();
    expect(m.onSend.mock.calls[0][0]).toBe(expected);
  });
  it.each(['lock', 'disabled'])('文件框打开后阻塞：%s', async mode => {
    const u = controlledUpload();
    const m = mount({ sessionKey: mode, remote: true, upload: u.upload });
    const original = m.input()!;
    act(() => m.plus().click());
    act(() => document.querySelector<HTMLButtonElement>('.cz-menu__row')!.click());
    m.block(mode === 'lock' ? { lock: '锁定' } : { disabled: true });
    Object.defineProperty(original, 'files', { value: [file('a.txt')] });
    await act(async () => { original.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(u.calls).toHaveLength(1);
    await u.done(0);
    expect(m.chips()).toHaveLength(0);
    m.block({});
    expect(m.input()).toBe(original);
    expect(m.chips()).toHaveLength(1);
  });

  for (const image of [true, false]) it.each(['完成', '取消', '失败', '提前完成'])(`组字上传${image ? '图片' : '文件'}：%s`, async mode => {
    const u = controlledUpload();
    const m = mount({ remote: true, upload: u.upload, paste: (blob, progress) => u.upload(blob, 'clip.png', progress) });
    act(() => m.ref.current!.appendText('原稿'));
    const compose = (type: string) => act(() => { m.ed().dispatchEvent(new CompositionEvent(type, { bubbles: true })); });
    compose('compositionstart');
    const before = m.ed().innerHTML;
    if (image) m.pasteImage();
    else await m.choose([file('a.txt')]);
    expect(m.ed().innerHTML).toBe(before);
    expect(u.calls[0].progress).toBeTypeOf('function');
    act(() => u.calls[0].progress!(0.42));
    if (mode === '提前完成') await u.done(0, image);
    expect(m.ed().innerHTML).toBe(before);
    compose('compositionend');
    if (mode !== '提前完成') {
      expect(m.pending()[0].textContent).toContain('42%');
      if (mode === '取消') act(() => m.pending()[0].remove());
      if (mode === '失败') {
        await act(async () => u.calls[0].reject(Error('上传异常')));
        expect(m.host.textContent).toContain('上传异常');
      } else await u.done(0, image);
    }
    expect(m.pending()).toHaveLength(0);
    expect(m.chips()).toHaveLength(mode.endsWith('完成') ? 1 : 0);
  });

  it('粘贴图片显示占位并阻止发送直到上传完成', async () => {
    const u = controlledUpload();
    writeSessionDraft('paste', { text: 'hello' });
    const m = mount({ sessionKey: 'paste', paste: (blob) => u.upload(blob, 'clip.png') });
    m.pasteImage();
    m.enter();
    expect(m.onSend).not.toHaveBeenCalled();
    expect(m.pending()).toHaveLength(1);
    expect(m.sendBtn()?.disabled).toBe(true);
    await u.done(0, true);
    expect(m.chips()).toHaveLength(1);
    expect(m.sendBtn()?.disabled).toBe(false);
  });

  it('切换会话后粘贴图片归原草稿，不写当前编辑区', async () => {
    const u = controlledUpload();
    const m = mount({ sessionKey: 'from', paste: (blob) => u.upload(blob, 'clip.png') });
    m.pasteImage();
    m.switchTo('to');
    await u.done(0, true);
    expect(m.chips()).toHaveLength(0);
    expect(readSessionDraft('from').text).toContain(UP + 'clip.png');
    m.switchTo('from');
    expect(m.chips()).toHaveLength(1);
  });

  it('打开设备文件框后切换会话，选择和上传结果仍归原稿', async () => {
    const u = controlledUpload();
    const m = mount({ sessionKey: 'device', upload: u.upload, remote: true });
    act(() => m.plus().click());
    act(() => document.querySelector<HTMLElement>('.cz-menu__row')!.click());
    m.switchTo('next');
    await m.choose([file('device.txt')]);
    expect(m.pending()).toHaveLength(0);
    await u.done(0);
    expect(m.chips()).toHaveLength(0);
    expect(readSessionDraft('device').text).toContain(UP + 'device.txt');
  });

  it('新实例仅有上传占位时追加正文不算取消附件', async () => {
    const u = controlledUpload();
    const m = mount({ sessionKey: 'pending-only', upload: u.upload });
    await m.choose([file('a.txt')]);
    m.switchTo('elsewhere');
    m.switchTo('pending-only');
    act(() => m.ref.current!.appendText('正文'));
    expect(m.pending()).toHaveLength(1);
    await u.done(0);
    expect(m.chips()).toHaveLength(1);
    expect(m.ed().textContent).toContain('正文');
  });

  it.each(['成功', '失败', '并行', '永久删除'])('删除占位换实例仍等请求结束：%s', async mode => {
    const u = controlledUpload();
    const draftWrites = new DraftWrites(vi.fn());
    const sessionKey = '取消' + mode;
    const m = mount({ sessionKey, upload: u.upload, draftWrites });
    act(() => m.ref.current!.appendText('正文'));
    await m.choose(mode === '并行' ? [file('a.txt'), file('b.txt')] : [file('a.txt')]);
    act(() => {
      m.pending()[0].remove();
      m.ed().dispatchEvent(new Event('input', { bubbles: true }));
    });
    m.switchTo('elsewhere');
    if (mode === '永久删除') {
      draftWrites.purge(sessionKey);
      await u.done(0);
      expect(draftWrites.count(sessionKey)).toBe(0);
      expect(readSessionDraft(sessionKey).text).toBe('');
      return;
    }
    m.switchTo(sessionKey);
    expect(m.pending()).toHaveLength(mode === '并行' ? 1 : 0);
    if (mode === '并行') await u.done(1);
    expect(m.sendBtn()?.disabled).toBe(true);
    m.enter();
    expect(m.onSend).not.toHaveBeenCalled();
    if (mode === '失败') await act(async () => u.calls[0].reject(Error('失败')));
    else await u.done(0);
    expect(m.sendBtn()?.disabled).toBe(false);
    expect(m.pending()).toHaveLength(0);
    expect(m.host.querySelector('.cz-composer__hint')?.textContent ?? '').not.toContain('失败');
    expect(readSessionDraft(sessionKey).text).not.toContain('a.txt');
    if (mode === '并行') expect(readSessionDraft(sessionKey).text).toContain('b.txt');
    m.enter();
    expect(m.onSend).toHaveBeenCalledOnce();
  });

  it.each(['first', 'second', '完成再卸载'] as const)('同编号双实例接回进度和正文：保留 %s', async keep => {
    const u = controlledUpload();
    const draftWrites = new DraftWrites(vi.fn());
    const sessionKey = '双实例' + keep;
    const m = mount({ sessionKey, draftWrites, upload: u.upload });
    m.pair('first');
    act(() => m.ref.current!.appendText('正文'));
    await m.choose([file('a.txt')]);
    act(() => u.calls[0].progress!(0.31));
    const first = m.ed();
    act(() => m.ref.current!.appendText('未存'));
    m.pair('both');
    const second = m.host.querySelectorAll<HTMLElement>('.cz-composer__editor')[1];
    expect.soft(second.textContent).toContain('31%');
    expect(second.textContent).toContain('未存');
    expect.soft(first.querySelector('[data-pending]')).toBeNull();
    act(() => {
      second.append('续写');
      second.dispatchEvent(new Event('input', { bubbles: true }));
      u.calls[0].progress!(0.74);
    });
    if (keep === '完成再卸载') await u.done(0);
    m.pair(keep === 'second' ? 'second' : 'first');
    expect(m.ed()).toBe(keep === 'second' ? second : first);
    if (keep !== '完成再卸载') {
      expect(m.sendBtn()?.disabled).toBe(true);
      expect.soft(m.pending()).toHaveLength(1);
      expect.soft(m.ed().textContent).toContain('74%');
      m.enter();
      expect(m.onSend).not.toHaveBeenCalled();
      await u.done(0);
    }
    expect(m.pending()).toHaveLength(0);
    expect(m.chips()).toHaveLength(1);
    expect(m.sendBtn()?.disabled).toBe(false);
    expect(m.ed().textContent).toContain('正文');
    expect(m.ed().textContent).toContain('未存');
    expect(m.ed().textContent).toContain('续写');
    expect(readSessionDraft(sessionKey).text).toContain('a.txt');
    m.enter();
    expect(m.onSend).toHaveBeenCalledOnce();
    expect(u.upload).toHaveBeenCalledOnce();
  });

  it('同编号双实例先卸载旧实例，不重建已接手的占位', async () => {
    const u = controlledUpload();
    const m = mount({ sessionKey: '先卸载旧实例', draftWrites: new DraftWrites(vi.fn()), upload: u.upload });
    m.pair('first');
    await m.choose([file('a.txt')]);
    const pending = m.pending()[0];
    m.pair('both');
    m.pair('second');
    expect(m.pending()[0]).toBe(pending);
    await u.done(0);
    expect(m.chips()).toHaveLength(1);
  });

  it('普通上传不阻塞其他会话发送', async () => {
    const u = controlledUpload();
    writeSessionDraft('other', { text: 'world' });
    const m = mount({ sessionKey: 'upload', upload: u.upload, remote: true });
    await m.choose([file('a.txt')]);
    m.switchTo('other');
    expect(m.sendBtn()?.disabled).toBe(false);
    m.enter();
    expect(m.onSend).toHaveBeenCalledOnce();
    m.switchTo('upload');
    await u.done(0);
    expect(m.chips()).toHaveLength(1);
    expect(readSessionDraft('upload').text).toContain(UP + 'a.txt');
    expect(readSessionDraft('other').text).toBe('');
  });

  it('beforeSend 拦截时保留输入和草稿', () => {
    writeSessionDraft('offline', { text: 'hello' });
    const m = mount({ sessionKey: 'offline', beforeSend: () => false });
    m.enter();
    expect(m.onSend).not.toHaveBeenCalled();
    expect(m.ed().textContent).toBe('hello');
    expect(readSessionDraft('offline').text).toBe('hello');
  });
});

describe('Composer「+」', () => {
  it('远程连接：弹出两种来源，「从本设备上传」排第一；选宿主机走原来的选择器', async () => {
    const { upload } = controlledUpload();
    const m = mount({ upload, remote: true });
    act(() => m.plus().click());
    expect(menuLabels()).toEqual(['从本设备上传', '选择宿主机上的文件']);
    expect(m.pick).not.toHaveBeenCalled();
    const rows = [...document.querySelectorAll<HTMLElement>('.cz-menu__row')];
    act(() => rows[1]!.click());
    await flush();
    expect(m.pick).toHaveBeenCalled();
    expect(menuLabels()).toEqual([]);
  });

  it('「从本设备上传」点开隐藏的文件框（保持用户手势，同步触发）', () => {
    const { upload } = controlledUpload();
    const m = mount({ upload, remote: true });
    const click = vi.spyOn(m.input()!, 'click').mockImplementation(() => {});
    act(() => m.plus().click());
    act(() => document.querySelector<HTMLElement>('.cz-menu__row')!.click());
    expect(click).toHaveBeenCalledTimes(1);
  });

  it('本机连接：「+」仍直接打开宿主机选择器，不弹菜单', async () => {
    const { upload } = controlledUpload();
    const m = mount({ upload, remote: false });
    act(() => m.plus().click());
    await flush();
    expect(m.pick).toHaveBeenCalled();
    expect(menuLabels()).toEqual([]);
  });

  it('没有 upload 能力时不渲染文件框', () => {
    const m = mount({ remote: true });
    expect(m.input()).toBeNull();
  });
});

describe('Composer 从本设备上传', () => {
  it('选文件 → 先出带进度的占位标签 → 完成后换成正式标签，发送带上路径', async () => {
    const { upload, calls, done } = controlledUpload();
    const m = mount({ upload, remote: true });
    await m.choose([file('报告.pdf'), file('a.txt')]);
    expect(upload).toHaveBeenCalledTimes(2);
    expect(m.pending()).toHaveLength(2);
    expect(m.pending()[0]!.textContent).toContain('报告.pdf');

    act(() => calls[0]!.progress?.(0.42));
    expect(m.pending()[0]!.textContent).toContain('42%');

    // 还有上传没完成：发送按钮置灰，回车不发送并提示
    expect(m.sendBtn()?.disabled).toBe(true);
    m.enter();
    expect(m.onSend).not.toHaveBeenCalled();
    expect(m.host.querySelector('.cz-composer__hint')?.textContent).toBe('文件还在上传');

    await done(0);
    await done(1);
    expect(m.pending()).toHaveLength(0);
    expect([...m.chips()].map((c) => (c as HTMLElement).dataset.path)).toEqual([UP + '报告.pdf', UP + 'a.txt']);
    expect(m.sendBtn()?.disabled).toBe(false);
    m.enter();
    expect(m.onSend).toHaveBeenCalledTimes(1);
    const [text, atts] = m.onSend.mock.calls[0]!;
    expect(text).toContain(`@"${UP}报告.pdf"`);
    expect(atts).toEqual([
      { kind: 'file', label: 'file1', path: UP + '报告.pdf' },
      { kind: 'file', label: 'file2', path: UP + 'a.txt' },
    ]);
  });

  it('上传失败：删掉占位并提示', async () => {
    const { upload, calls } = controlledUpload();
    const m = mount({ upload, remote: true });
    await m.choose([file('x.zip')]);
    await act(async () => { calls[0]!.reject(new Error('网络错误')); await Promise.resolve(); });
    expect(m.pending()).toHaveLength(0);
    expect(m.chips()).toHaveLength(0);
    expect(m.host.querySelector('.cz-composer__hint')?.textContent).toBe('上传失败：网络错误');
  });

  it('超过 100MB 不发请求，直接提示', async () => {
    const { upload } = controlledUpload();
    const m = mount({ upload, remote: true });
    await m.choose([file('big.zip', 100 * 1024 * 1024 + 1)]);
    expect(upload).not.toHaveBeenCalled();
    expect(m.pending()).toHaveLength(0);
    expect(m.host.querySelector('.cz-composer__hint')?.textContent).toBe('「big.zip」超过 100MB');
  });

  it('视频上限 2GB：超过才提示', async () => {
    const { upload } = controlledUpload();
    const m = mount({ upload, remote: true });
    await m.choose([file('big.mov', 2 * 1024 * 1024 * 1024 + 1, 'video/quicktime')]);
    expect(upload).not.toHaveBeenCalled();
    expect(m.host.querySelector('.cz-composer__hint')?.textContent).toBe('「big.mov」超过 2GB');
  });

  it('上传途中占位被删掉：结果丢弃，不再插回标签', async () => {
    const { upload, done } = controlledUpload();
    const m = mount({ upload, remote: true });
    await m.choose([file('a.txt')]);
    act(() => { m.pending()[0]!.remove(); });
    await done(0);
    expect(m.chips()).toHaveLength(0);
  });

  it('拖放文件到输入框：高亮提示，松开后上传', async () => {
    const { upload } = controlledUpload();
    const m = mount({ upload });
    const box = m.host.querySelector<HTMLElement>('.cz-composer__box')!;
    const dt = { types: ['Files'], files: [file('拖进来.log')], dropEffect: 'none' };
    const fire = (type: string) =>
      act(async () => {
        const ev = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'dataTransfer', { value: dt });
        box.dispatchEvent(ev);
        await Promise.resolve();
        await Promise.resolve();
      });
    await fire('dragenter');
    expect(box.classList.contains('is-dragging')).toBe(true);
    expect(m.host.querySelector('.cz-composer__drop')?.textContent).toContain('松开上传');
    await fire('drop');
    expect(box.classList.contains('is-dragging')).toBe(false);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0]![1]).toBe('拖进来.log');
    expect(m.pending()).toHaveLength(1);
  });
});
