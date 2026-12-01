// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ReplyMap, Turn } from '@cosyee/shared';
import type { QuoteReply } from '../../core/quote';
import { ConversationView } from './ConversationView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

let root: Root | null = null;
let host: HTMLElement | null = null;

const makeTurn = (id: string, userId: string, userText: string, answer: string): Turn => ({
  id,
  userId,
  userText,
  attachments: [],
  steps: [],
  statusText: '',
  answer,
  subagents: [],
  status: 'done',
  startedAt: 1,
  endedAt: 2,
});

function setupMockHighlights() {
  const map = new Map<string, { ranges: AbstractRange[]; priority?: number }>();
  class FakeHighlight {
    ranges: AbstractRange[];
    priority = 0;
    constructor(...ranges: AbstractRange[]) {
      this.ranges = ranges;
    }
  }
  const origCSS = (globalThis as { CSS?: unknown }).CSS;
  const origHighlight = (globalThis as { Highlight?: unknown }).Highlight;
  (globalThis as { CSS?: unknown }).CSS = {
    ...(typeof origCSS === 'object' && origCSS ? origCSS : {}),
    escape: (s: string) => s,
    highlights: map,
  };
  (globalThis as { Highlight?: unknown }).Highlight = FakeHighlight;
  return {
    map,
    restore: () => {
      (globalThis as { CSS?: unknown }).CSS = origCSS;
      (globalThis as { Highlight?: unknown }).Highlight = origHighlight;
    },
  };
}

function makeRect(left: number, top: number, right: number, bottom: number): DOMRect {
  return {
    left, top, right, bottom,
    width: right - left, height: bottom - top,
    x: left, y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
});

describe('ReplyMarks 无图标下划线高亮、命中交互与键盘可达', () => {
  it('渲染高亮与 sr-only 按钮，悬停/点击命中并区分拖选与交互子元素，卸载清理状态', () => {
    const hl = setupMockHighlights();
    const onFocusDraftQuote = vi.fn();
    const onJumpReply = vi.fn();
    const turns: Turn[] = [
      makeTurn('t1', 'u1', '问题1', '第一句被已发回复引用，第二句正在草稿回复中，含 `code`。'),
      makeTurn('t2', 'u2', '> 第一句被已发回复引用\n\n我的回复', '好的'),
    ];
    const replies: ReplyMap = {
      u2: [{ msgId: 'u1', exact: '第一句被已发回复引用' }],
    };
    const draftQuotes: QuoteReply[] = [
      { quote: '第二句正在草稿回复中', reply: '草稿', source: { msgId: 'u1', exact: '第二句正在草稿回复中' } },
    ];

    // 按 Range 内容返回不同矩形，方便精确测试命中与行尾空白防误判
    const origGetRects = Range.prototype.getClientRects;
    Range.prototype.getClientRects = function () {
      const txt = this.toString();
      if (txt === '第一句被已发回复引用') return [makeRect(10, 20, 110, 40)] as unknown as DOMRectList;
      if (txt === '第二句正在草稿回复中') return [makeRect(130, 20, 240, 40)] as unknown as DOMRectList;
      return [] as unknown as DOMRectList;
    };
    const origRaf = window.requestAnimationFrame;
    window.requestAnimationFrame = (cb: FrameRequestCallback) => { cb(performance.now()); return 1; };

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        <ConversationView
          turns={turns}
          replies={replies}
          draftQuotes={draftQuotes}
          onFocusDraftQuote={onFocusDraftQuote}
          onJumpReply={onJumpReply}
        />,
      );
    });

    // 无可见气泡按钮，仅保留视觉隐藏的 sr-only 按钮
    expect(host.querySelector('.cz-reply-mark')).toBeNull();
    const srBtns = [...host.querySelectorAll<HTMLButtonElement>('.cz-reply-sr')];
    expect(srBtns).toHaveLength(2);
    expect(srBtns.map((b) => b.getAttribute('aria-label'))).toEqual([
      '已回复，点击查看回复',
      '回复草稿，点击编辑',
    ]);
    expect(hl.map.has('cz-reply-sent')).toBe(true);
    expect(hl.map.has('cz-reply-draft')).toBe(true);

    const answer = host.querySelector<HTMLElement>('.cz-flow__answer')!;
    const p = answer.querySelector('p')!;
    const textNode = p.firstChild as Text;
    answer.setAttribute('title', '原提示');

    // 模拟 caretPositionFromPoint（行尾空白 x=300 也故意返回 endOffset，验证 rect 校验拦截误判）
    const origCaret = document.caretPositionFromPoint;
    document.caretPositionFromPoint = ((x: number) => {
      if (x <= 110) return { offsetNode: textNode, offset: 3, getClientRect: () => null };
      if (x <= 240) return { offsetNode: textNode, offset: 14, getClientRect: () => null };
      return { offsetNode: textNode, offset: 19, getClientRect: () => null };
    }) as typeof document.caretPositionFromPoint;

    try {
      // 悬停命中已发标记
      act(() => {
        p.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 50, clientY: 30 }));
      });
      expect(answer.classList.contains('cz-flow__answer--reply-hit')).toBe(true);
      expect(answer.getAttribute('title')).toBe('已回复，点击查看回复');
      expect(hl.map.has('cz-reply-hover')).toBe(true);
      expect(hl.map.get('cz-reply-hover')!.ranges[0]!.toString()).toBe('第一句被已发回复引用');

      // 移到行尾空白（caretPosition 仍在末尾，但超出 rect）→ 清除悬停并还原原 title
      act(() => {
        p.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 300, clientY: 30 }));
      });
      expect(answer.classList.contains('cz-flow__answer--reply-hit')).toBe(false);
      expect(answer.getAttribute('title')).toBe('原提示');
      expect(hl.map.has('cz-reply-hover')).toBe(false);

      // 点击已发标记 → 跳到回复消息；点击草稿标记 → 聚焦引用卡片
      act(() => {
        p.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 50, clientY: 30 }));
      });
      expect(onJumpReply).toHaveBeenCalledWith('u2');

      act(() => {
        p.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 180, clientY: 30 }));
      });
      expect(onFocusDraftQuote).toHaveBeenCalledWith(0);

      // 点击落在 <code> 内不触发跳转
      const codeEl = answer.querySelector('code')!;
      act(() => {
        codeEl.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 50, clientY: 30 }));
      });
      expect(onJumpReply).toHaveBeenCalledTimes(1);

      // 非折叠选区（用户刚拖选完文字）点击不触发跳转
      const selRange = document.createRange();
      selRange.setStart(textNode, 0);
      selRange.setEnd(textNode, 4);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(selRange);
      act(() => {
        p.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 50, clientY: 30 }));
      });
      expect(onJumpReply).toHaveBeenCalledTimes(1);
      sel.removeAllRanges();

      // 键盘 Tab 聚焦 sr-only 按钮 → 触发 hover 高亮与 data-reply-focus；激活触发跳转
      act(() => srBtns[1]!.focus());
      expect(hl.map.has('cz-reply-hover')).toBe(true);
      expect(hl.map.get('cz-reply-hover')!.ranges[0]!.toString()).toBe('第二句正在草稿回复中');
      expect(document.documentElement.dataset.replyFocus).toBe('1');
      act(() => srBtns[1]!.click());
      expect(onFocusDraftQuote).toHaveBeenCalledTimes(2);
      act(() => srBtns[1]!.blur());
      expect(document.documentElement.dataset.replyFocus).toBeUndefined();
      expect(hl.map.has('cz-reply-hover')).toBe(false);

      // 反向跳转：点击 UserMessage 的 .cz-flow__qpart 滚动并触发 cz-reply-flash
      const scrollSpy = vi.fn();
      Element.prototype.scrollIntoView = scrollSpy;
      const qpart = host.querySelector<HTMLElement>('.cz-flow__qpart.is-link')!;
      act(() => qpart.click());
      expect(scrollSpy).toHaveBeenCalledWith(expect.objectContaining({ block: 'center' }));
      expect(hl.map.has('cz-reply-flash')).toBe(true);
      expect(hl.map.get('cz-reply-flash')!.priority!).toBeGreaterThan(hl.map.get('cz-reply-sent')!.priority!);

      // 卸载清理 highlights 与焦点标记
      act(() => root!.unmount());
      root = null;
      expect(hl.map.has('cz-reply-sent')).toBe(false);
      expect(hl.map.has('cz-reply-draft')).toBe(false);
      expect(hl.map.has('cz-reply-hover')).toBe(false);
      expect(hl.map.has('cz-reply-flash')).toBe(false);
    } finally {
      document.caretPositionFromPoint = origCaret;
      Range.prototype.getClientRects = origGetRects;
      window.requestAnimationFrame = origRaf;
      hl.restore();
    }
  });

  it('多个标记重叠命中时取范围最短的那个', () => {
    const onFocusDraftQuote = vi.fn();
    const onJumpReply = vi.fn();
    const turns: Turn[] = [
      makeTurn('t1', 'u1', '问', '一整句很长的引文里嵌着短语。'),
      makeTurn('t2', 'u2', '> 一整句很长的引文里嵌着短语。\n\n已发', '收到'),
    ];
    const replies: ReplyMap = { u2: [{ msgId: 'u1', exact: '一整句很长的引文里嵌着短语。' }] };
    const draftQuotes: QuoteReply[] = [
      { quote: '嵌着短语', reply: '草稿', source: { msgId: 'u1', exact: '嵌着短语' } },
    ];

    const origGetRects = Range.prototype.getClientRects;
    Range.prototype.getClientRects = () => [makeRect(0, 0, 200, 20)] as unknown as DOMRectList;

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(
        <ConversationView
          turns={turns}
          replies={replies}
          draftQuotes={draftQuotes}
          onFocusDraftQuote={onFocusDraftQuote}
          onJumpReply={onJumpReply}
        />,
      );
    });

    const p = host.querySelector<HTMLElement>('.cz-flow__answer p')!;
    act(() => {
      p.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 50, clientY: 10 }));
    });
    expect(onFocusDraftQuote).toHaveBeenCalledWith(0);
    expect(onJumpReply).not.toHaveBeenCalled();

    Range.prototype.getClientRects = origGetRects;
  });

  it('不支持 CSS.highlights 时静默跳过高亮，sr-only 按钮与点击仍正常工作', () => {
    const onJumpReply = vi.fn();
    const turns: Turn[] = [
      makeTurn('t1', 'u1', '问题', '这里有一段答复'),
      makeTurn('t2', 'u2', '> 一段答复\n\n回复', '收到'),
    ];
    const replies: ReplyMap = { u2: [{ msgId: 'u1', exact: '一段答复' }] };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(<ConversationView turns={turns} replies={replies} onJumpReply={onJumpReply} />);
    });
    const sr = host.querySelector<HTMLButtonElement>('.cz-reply-sr')!;
    expect(sr).not.toBeNull();
    act(() => sr.click());
    expect(onJumpReply).toHaveBeenCalledWith('u2');
  });
});
