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
if (typeof Range !== 'undefined' && !Range.prototype.getClientRects) {
  Range.prototype.getClientRects = (() => []) as unknown as typeof Range.prototype.getClientRects;
}
if (typeof Range !== 'undefined' && !Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = (() => ({ top: 0, bottom: 20, left: 0, right: 100, width: 100, height: 20, x: 0, y: 0, toJSON: () => ({}) })) as unknown as typeof Range.prototype.getBoundingClientRect;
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

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

describe('ReplyMarks 高亮、页边图标与反向跳转', () => {
  it('同时渲染已发出与草稿态标记，点击分别触发跳转和聚焦引用卡片，卸载清理 highlights', () => {
    const hl = setupMockHighlights();
    const onFocusDraftQuote = vi.fn();
    const onJumpReply = vi.fn();
    const turns: Turn[] = [
      makeTurn('t1', 'u1', '问题1', '第一句被已发回复引用，第二句正在草稿回复中。'),
      makeTurn('t2', 'u2', '> 第一句被已发回复引用\n\n我的回复', '好的'),
    ];
    const replies: ReplyMap = {
      u2: [{ msgId: 'u1', exact: '第一句被已发回复引用' }],
    };
    const draftQuotes: QuoteReply[] = [
      { quote: '第二句正在草稿回复中', reply: '草稿', source: { msgId: 'u1', exact: '第二句正在草稿回复中' } },
    ];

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

    expect(hl.map.has('cz-reply-sent')).toBe(true);
    expect(hl.map.has('cz-reply-draft')).toBe(true);

    const sentBtn = host.querySelector<HTMLButtonElement>('.cz-reply-mark--sent')!;
    const draftBtn = host.querySelector<HTMLButtonElement>('.cz-reply-mark--draft')!;
    expect(sentBtn).not.toBeNull();
    expect(draftBtn).not.toBeNull();
    expect(sentBtn.title).toBe('已回复，点击查看');
    expect(draftBtn.title).toBe('回复中（草稿）');

    // 同一回答两个图标纵向重叠时应错开至少 24px
    const top1 = parseInt(sentBtn.style.top, 10);
    const top2 = parseInt(draftBtn.style.top, 10);
    expect(Math.abs(top2 - top1)).toBeGreaterThanOrEqual(24);

    act(() => sentBtn.click());
    expect(onJumpReply).toHaveBeenCalledWith('u2');

    act(() => draftBtn.click());
    expect(onFocusDraftQuote).toHaveBeenCalledWith(0);

    // hover / focus 图标时临时加深对应原文（cz-reply-hover），离开恢复，不影响其它图标
    act(() => {
      draftBtn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(hl.map.has('cz-reply-hover')).toBe(true);
    expect(hl.map.get('cz-reply-hover')!.ranges).toHaveLength(1);
    expect(hl.map.get('cz-reply-hover')!.ranges[0]!.toString()).toBe('第二句正在草稿回复中');
    expect(hl.map.get('cz-reply-hover')!.priority!).toBeGreaterThan(hl.map.get('cz-reply-draft')!.priority!);
    act(() => {
      draftBtn.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    expect(hl.map.has('cz-reply-hover')).toBe(false);

    act(() => {
      sentBtn.focus();
    });
    expect(hl.map.has('cz-reply-hover')).toBe(true);
    expect(hl.map.get('cz-reply-hover')!.ranges[0]!.toString()).toBe('第一句被已发回复引用');
    act(() => {
      sentBtn.blur();
    });
    expect(hl.map.has('cz-reply-hover')).toBe(false);

    // 反向跳转：点击 UserMessage 的 .cz-flow__qpart 滚动并触发 cz-reply-flash（最高优先级）
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    const qpart = host.querySelector<HTMLElement>('.cz-flow__qpart.is-link')!;
    expect(qpart).not.toBeNull();
    expect(qpart.getAttribute('role')).toBe('button');
    act(() => qpart.click());
    expect(scrollSpy).toHaveBeenCalledWith(expect.objectContaining({ block: 'center' }));
    expect(hl.map.has('cz-reply-flash')).toBe(true);
    expect(hl.map.get('cz-reply-flash')!.priority!).toBeGreaterThan(hl.map.get('cz-reply-sent')!.priority!);

    // 卸载清理 highlights
    act(() => root!.unmount());
    root = null;
    expect(hl.map.has('cz-reply-sent')).toBe(false);
    expect(hl.map.has('cz-reply-draft')).toBe(false);
    expect(hl.map.has('cz-reply-hover')).toBe(false);
    expect(hl.map.has('cz-reply-flash')).toBe(false);
    hl.restore();
  });

  it('浏览器不支持 CSS.highlights 时静默跳过高亮但图标照常显示', () => {
    const turns: Turn[] = [
      makeTurn('t1', 'u1', '问题', '这里有一段答复'),
      makeTurn('t2', 'u2', '> 一段答复\n\n回复', '收到'),
    ];
    const replies: ReplyMap = { u2: [{ msgId: 'u1', exact: '一段答复' }] };
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root!.render(<ConversationView turns={turns} replies={replies} />);
    });
    expect(host.querySelector('.cz-reply-mark--sent')).not.toBeNull();
  });
});
