// 会话流中被回复原文的标记（CSS Custom Highlight API：下划线 + 淡底色，无可见图标）。
// - 草稿态用虚线下划线 + 8% 淡底色（cz-reply-draft），已发出用实线下划线 + 10% 淡底色（cz-reply-sent）；
// - 在滚动容器上委托指针命中检测（caretPositionFromPoint / caretRangeFromPoint + isPointInRange + getClientRects 矩形校验）：
//   悬停时切换 cursor: pointer、临时设置 title，并以 160ms 淡入淡出应用 cz-reply-hover；
//   点击（非拖选、非交互子元素内）触发跳转：已发跳至回复轮并闪烁，草稿聚焦对应引用卡片；
// - 键盘可达：每条标记保留视觉隐藏的 sr-only button，focus 时应用 2px 加粗下划线的 cz-reply-hover，Enter/Space 触发跳转；
// - 通过 imperative handle 提供 jumpAndFlash(source) 供用户气泡引用块反向跳转（cz-reply-flash 约 1.2s）。
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type RefObject } from 'react';
import type { ReplyMap, ReplySource, Turn } from '@cosyee/shared';
import type { QuoteReply } from '../../core/quote';
import { motionOK, reducedMotion } from '../motion/reduced';
import { scrollBehavior } from './motion';
import { type AnswerCache, ANSWER_SELECTOR, REVEAL_PROMPT, findPromptBlock, findTurnItem, findAnswerForMsgId, findTurnByMsgId, locateReplyRange } from './replyAnchor';
import './replyMarks.css';

const HL_SENT = 'cz-reply-sent';
const HL_DRAFT = 'cz-reply-draft';
const HL_HOVER = 'cz-reply-hover';
const HL_FLASH = 'cz-reply-flash';

const HL_PRIORITY = {
  [HL_SENT]: 0,
  [HL_DRAFT]: 1,
  [HL_HOVER]: 2,
  [HL_FLASH]: 3,
} as const;

type HighlightName = keyof typeof HL_PRIORITY;

const ANSWER_HIT_CLASS = 'cz-flow__answer--reply-hit';
const INTERACTIVE_SKIP = 'a, button, code, pre, [data-cz-translation]';
const LABEL_SENT = '已回复，点击查看回复';
const LABEL_DRAFT = '回复草稿，点击编辑';

const FADE_IN_MS = 180;
const HOVER_MS = 160;
const FLASH_MS = 1200;
const DRAG_THRESHOLD_PX = 5;

interface HighlightInstance {
  priority?: number;
}

interface HighlightApi {
  reg: Map<string, unknown>;
  Ctor: new (...ranges: AbstractRange[]) => HighlightInstance;
}

function getHighlightApi(): HighlightApi | null {
  const g = globalThis as unknown as {
    CSS?: { highlights?: Map<string, unknown> };
    Highlight?: new (...ranges: AbstractRange[]) => HighlightInstance;
  };
  if (!g.CSS?.highlights || typeof g.Highlight !== 'function') return null;
  return { reg: g.CSS.highlights, Ctor: g.Highlight };
}

function makeHighlight(hl: HighlightApi, name: HighlightName, ranges: Range[]): HighlightInstance {
  const inst = new hl.Ctor(...ranges);
  inst.priority = HL_PRIORITY[name];
  return inst;
}

function isLightTheme(): boolean {
  return typeof document !== 'undefined' && document.documentElement.dataset.theme === 'light';
}

/** 生成动态 ::highlight() 规则体，使 rAF 每帧平滑驱动下划线与底色透明度 */
function buildHighlightRule(name: HighlightName, alpha: number, focusThick = false): string {
  const a = Math.max(0, Math.min(1, alpha));
  const light = isLightTheme();
  if (name === HL_SENT) {
    const linePct = (50 * a).toFixed(1);
    const bgPct = (10 * a).toFixed(1);
    return `::highlight(${name}){text-decoration:underline solid;text-decoration-color:color-mix(in srgb,var(--accent) ${linePct}%,transparent);text-decoration-thickness:1.5px;text-underline-offset:3px;background-color:color-mix(in srgb,var(--accent) ${bgPct}%,transparent);}`;
  }
  if (name === HL_DRAFT) {
    const linePct = (60 * a).toFixed(1);
    const bgPct = (8 * a).toFixed(1);
    return `::highlight(${name}){text-decoration:underline dashed;text-decoration-color:color-mix(in srgb,var(--accent) ${linePct}%,transparent);text-decoration-thickness:1.5px;text-underline-offset:3px;background-color:color-mix(in srgb,var(--accent) ${bgPct}%,transparent);}`;
  }
  if (name === HL_HOVER) {
    const linePct = (100 * a).toFixed(1);
    const bgPct = (18 * a).toFixed(1);
    const thick = focusThick ? '2px' : '1.5px';
    return `::highlight(${name}){text-decoration:underline solid;text-decoration-color:color-mix(in srgb,var(--accent) ${linePct}%,transparent);text-decoration-thickness:${thick};text-underline-offset:3px;background-color:color-mix(in srgb,var(--accent) ${bgPct}%,transparent);}`;
  }
  const flashPeak = light ? 14 : 16;
  const bgPct = (flashPeak * a).toFixed(1);
  return `:root ::highlight(${name}){text-decoration:underline solid;text-decoration-color:var(--accent);text-decoration-thickness:1.5px;text-underline-offset:3px;background-color:color-mix(in srgb,var(--text) ${bgPct}%,transparent);}`;
}

/** 读视口坐标对应的文本节点与偏移（标准 caretPositionFromPoint，回退 caretRangeFromPoint） */
function caretPointFromPoint(doc: Document, x: number, y: number): { node: Node; offset: number; supported: boolean } {
  const d = doc as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node | null; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  if (typeof d.caretPositionFromPoint === 'function') {
    const pos = d.caretPositionFromPoint(x, y);
    if (pos?.offsetNode) return { node: pos.offsetNode, offset: pos.offset, supported: true };
    return { node: doc, offset: 0, supported: true };
  }
  if (typeof d.caretRangeFromPoint === 'function') {
    const r = d.caretRangeFromPoint(x, y);
    if (r) return { node: r.startContainer, offset: r.startOffset, supported: true };
    return { node: doc, offset: 0, supported: true };
  }
  return { node: doc, offset: 0, supported: false };
}

function pointInRangeRects(range: Range, x: number, y: number): boolean {
  const rects = range.getClientRects();
  for (let i = 0; i < rects.length; i++) {
    const r = rects[i]!;
    if (r.width <= 0 || r.height <= 0) continue;
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return true;
  }
  return false;
}

export interface ReplyMarksHandle {
  /** 滚到被回复原文所在位置并让该段高亮短暂闪烁 */
  jumpAndFlash: (source: ReplySource) => void;
}

export interface ReplyMarksProps {
  scrollRef: RefObject<HTMLElement>;
  contentRef: RefObject<HTMLElement>;
  turns: readonly Turn[];
  replies?: ReplyMap;
  draftQuotes?: readonly QuoteReply[];
  /** 点击草稿态标记：聚焦 Composer 里对应的引用卡片 */
  onFocusDraftQuote?: (index: number) => void;
  /** 点击已发出标记：跳到回复消息所在轮 */
  onJumpReply?: (replyMsgId: string) => void;
}

interface ResolvedMark {
  key: string;
  kind: 'draft' | 'sent';
  answer: HTMLElement;
  range: Range;
  length: number;
  quoteIndex?: number;
  replyMsgId?: string;
}

interface SrMark {
  key: string;
  kind: 'draft' | 'sent';
  quoteIndex?: number;
  replyMsgId?: string;
}

export const ReplyMarks = forwardRef<ReplyMarksHandle, ReplyMarksProps>(function ReplyMarks(
  { scrollRef, contentRef, turns, replies, draftQuotes, onFocusDraftQuote, onJumpReply },
  handleRef,
) {
  const [srMarks, setSrMarks] = useState<SrMark[]>([]);
  const latest = useRef({ turns, replies, draftQuotes, onFocusDraftQuote, onJumpReply });
  latest.current = { turns, replies, draftQuotes, onFocusDraftQuote, onJumpReply };

  const resolvedRef = useRef<ResolvedMark[]>([]);
  const rangesByKey = useRef(new Map<string, Range>());
  const prevCounts = useRef({ sent: 0, draft: 0 });
  const hoverKeyRef = useRef<string | null>(null);
  const focusKeyRef = useRef<string | null>(null);
  const hoverAlphaRef = useRef(0);
  const fadeRafs = useRef<{ sent?: number; draft?: number; hover?: number; flash?: number }>({});
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** 当前挂着 cursor:pointer / 临时 title 的答案元素（离开或切换时还原） */
  const hoveredAnswerRef = useRef<{ el: HTMLElement; origTitle: string | null } | null>(null);

  // 动态 ::highlight() 规则容器：确保 Chromium 每帧立即重绘下划线与底色透明度
  const animStyleRef = useRef<HTMLStyleElement | null>(null);
  const animRulesRef = useRef<Partial<Record<HighlightName, string>>>({});

  const flushAnimStyle = useCallback(() => {
    const rules = Object.values(animRulesRef.current);
    if (rules.length === 0) {
      if (animStyleRef.current) animStyleRef.current.textContent = '';
      return;
    }
    if (!animStyleRef.current && typeof document !== 'undefined' && document.head) {
      const st = document.createElement('style');
      st.setAttribute('data-cz-reply-hl', '');
      document.head.appendChild(st);
      animStyleRef.current = st;
    }
    if (animStyleRef.current) {
      animStyleRef.current.textContent = rules.join('');
    }
  }, []);

  const setHighlightAlpha = useCallback((name: HighlightName, alpha: number | null, focusThick = false) => {
    if (alpha === null) {
      delete animRulesRef.current[name];
    } else {
      animRulesRef.current[name] = buildHighlightRule(name, alpha, focusThick);
    }
    flushAnimStyle();
  }, [flushAnimStyle]);

  /** 还原答案元素的临时 class 与 title */
  const restoreHoveredAnswer = useCallback(() => {
    const prev = hoveredAnswerRef.current;
    if (!prev) return;
    hoveredAnswerRef.current = null;
    prev.el.classList.remove(ANSWER_HIT_CLASS);
    if (prev.origTitle === null) prev.el.removeAttribute('title');
    else prev.el.setAttribute('title', prev.origTitle);
  }, []);

  /** 设置悬停命中的答案元素样式与提示文案 */
  const applyHoveredAnswer = useCallback((hit: ResolvedMark | null) => {
    const prev = hoveredAnswerRef.current;
    if (!hit) {
      restoreHoveredAnswer();
      return;
    }
    const label = hit.kind === 'draft' ? LABEL_DRAFT : LABEL_SENT;
    if (prev && prev.el === hit.answer) {
      if (prev.el.getAttribute('title') !== label) prev.el.setAttribute('title', label);
      return;
    }
    restoreHoveredAnswer();
    const origTitle = hit.answer.getAttribute('title');
    hoveredAnswerRef.current = { el: hit.answer, origTitle };
    hit.answer.classList.add(ANSWER_HIT_CLASS);
    hit.answer.setAttribute('title', label);
  }, [restoreHoveredAnswer]);

  /** 高亮淡入动画 */
  const animateHighlightIn = useCallback((kind: 'sent' | 'draft') => {
    const name = kind === 'sent' ? HL_SENT : HL_DRAFT;
    if (fadeRafs.current[kind] !== undefined) {
      cancelAnimationFrame(fadeRafs.current[kind]!);
      fadeRafs.current[kind] = undefined;
    }
    if (!motionOK()) {
      setHighlightAlpha(name, null);
      return;
    }
    const start = performance.now();
    setHighlightAlpha(name, 0);
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / FADE_IN_MS);
      const eased = 1 - (1 - t) * (1 - t) * (1 - t);
      if (t < 1) {
        setHighlightAlpha(name, eased);
        fadeRafs.current[kind] = requestAnimationFrame(step);
      } else {
        setHighlightAlpha(name, null);
        fadeRafs.current[kind] = undefined;
      }
    };
    fadeRafs.current[kind] = requestAnimationFrame(step);
  }, [setHighlightAlpha]);

  /** 同步悬停 / 键盘聚焦对应的 cz-reply-hover（100% 实线下划线 + 18% 底色，约 160ms 淡入淡出） */
  const syncHoverHighlight = useCallback(() => {
    const hl = getHighlightApi();
    if (!hl) return;
    const isFocused = focusKeyRef.current !== null;
    const activeKey = hoverKeyRef.current ?? focusKeyRef.current;
    const range = activeKey ? rangesByKey.current.get(activeKey) ?? null : null;

    if (fadeRafs.current.hover !== undefined) {
      cancelAnimationFrame(fadeRafs.current.hover);
      fadeRafs.current.hover = undefined;
    }

    if (range) {
      hl.reg.set(HL_HOVER, makeHighlight(hl, HL_HOVER, [range]));
      if (!motionOK() || reducedMotion()) {
        hoverAlphaRef.current = 1;
        setHighlightAlpha(HL_HOVER, null);
        return;
      }
      const from = hoverAlphaRef.current;
      if (from >= 0.99) {
        hoverAlphaRef.current = 1;
        setHighlightAlpha(HL_HOVER, null);
        return;
      }
      const dur = Math.max(16, HOVER_MS * (1 - from));
      const t0 = performance.now();
      setHighlightAlpha(HL_HOVER, from, isFocused);
      const step = (now: number) => {
        const u = Math.min(1, (now - t0) / dur);
        const eased = 1 - (1 - u) * (1 - u);
        const a = from + (1 - from) * eased;
        hoverAlphaRef.current = a;
        if (u < 1) {
          setHighlightAlpha(HL_HOVER, a, focusKeyRef.current !== null);
          fadeRafs.current.hover = requestAnimationFrame(step);
        } else {
          hoverAlphaRef.current = 1;
          setHighlightAlpha(HL_HOVER, null);
          fadeRafs.current.hover = undefined;
        }
      };
      fadeRafs.current.hover = requestAnimationFrame(step);
      return;
    }

    if (!hl.reg.has(HL_HOVER)) {
      hoverAlphaRef.current = 0;
      setHighlightAlpha(HL_HOVER, null);
      return;
    }
    if (!motionOK() || reducedMotion() || hoverAlphaRef.current <= 0.01) {
      hoverAlphaRef.current = 0;
      hl.reg.delete(HL_HOVER);
      setHighlightAlpha(HL_HOVER, null);
      return;
    }
    const from = hoverAlphaRef.current;
    const dur = Math.max(16, HOVER_MS * from);
    const t0 = performance.now();
    const step = (now: number) => {
      const u = Math.min(1, (now - t0) / dur);
      const a = from * (1 - u) * (1 - u);
      hoverAlphaRef.current = a;
      if (u < 1) {
        setHighlightAlpha(HL_HOVER, a, false);
        fadeRafs.current.hover = requestAnimationFrame(step);
      } else {
        hoverAlphaRef.current = 0;
        hl.reg.delete(HL_HOVER);
        setHighlightAlpha(HL_HOVER, null);
        fadeRafs.current.hover = undefined;
      }
    };
    fadeRafs.current.hover = requestAnimationFrame(step);
  }, [setHighlightAlpha]);

  /** 临时闪烁指定 Range 约 1.2s（底色加深 → 峰值停留 → 平滑回落） */
  const flashRange = useCallback((range: Range) => {
    const hl = getHighlightApi();
    if (!hl) return;
    if (fadeRafs.current.flash !== undefined) {
      cancelAnimationFrame(fadeRafs.current.flash);
      fadeRafs.current.flash = undefined;
    }
    if (flashTimer.current) {
      clearTimeout(flashTimer.current);
      flashTimer.current = null;
    }
    const root = document.documentElement;
    hl.reg.set(HL_FLASH, makeHighlight(hl, HL_FLASH, [range]));
    if (reducedMotion() || !motionOK()) {
      root.style.setProperty('--cz-reply-flash-a', '1');
      setHighlightAlpha(HL_FLASH, null);
      flashTimer.current = setTimeout(() => {
        flashTimer.current = null;
        hl.reg.delete(HL_FLASH);
        root.style.removeProperty('--cz-reply-flash-a');
        setHighlightAlpha(HL_FLASH, null);
      }, FLASH_MS);
      return;
    }
    const t0 = performance.now();
    const step = (now: number) => {
      const dt = now - t0;
      if (dt >= FLASH_MS) {
        fadeRafs.current.flash = undefined;
        hl.reg.delete(HL_FLASH);
        root.style.removeProperty('--cz-reply-flash-a');
        setHighlightAlpha(HL_FLASH, null);
        return;
      }
      let a: number;
      if (dt < 120) {
        const u = dt / 120;
        a = 1 - (1 - u) * (1 - u);
      } else if (dt < 560) {
        a = 1;
      } else {
        const u = (dt - 560) / (FLASH_MS - 560);
        a = (1 - u) * (1 - u) * (1 - u);
      }
      root.style.setProperty('--cz-reply-flash-a', a.toFixed(3));
      setHighlightAlpha(HL_FLASH, a);
      fadeRafs.current.flash = requestAnimationFrame(step);
    };
    fadeRafs.current.flash = requestAnimationFrame(step);
  }, [setHighlightAlpha]);

  /** 触发一条标记的跳转动作（草稿聚焦卡片 / 已发跳至回复轮并闪） */
  const activateMark = useCallback((m: { kind: 'draft' | 'sent'; quoteIndex?: number; replyMsgId?: string }) => {
    if (m.kind === 'draft' && m.quoteIndex !== undefined) {
      latest.current.onFocusDraftQuote?.(m.quoteIndex);
      return;
    }
    if (m.kind === 'sent' && m.replyMsgId) {
      if (latest.current.onJumpReply) {
        latest.current.onJumpReply(m.replyMsgId);
        return;
      }
      const col = contentRef.current;
      const turn = findTurnByMsgId(latest.current.turns, m.replyMsgId);
      if (col && turn) {
        const esc = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(turn.id) : turn.id;
        const el = col.querySelector<HTMLElement>(`.cz-flow__item[data-turn-id~="${esc}"]`);
        if (el) {
          el.scrollIntoView({ block: 'start', behavior: scrollBehavior() });
          el.classList.remove('is-flash');
          void el.offsetWidth;
          el.classList.add('is-flash');
          window.setTimeout(() => el.classList.remove('is-flash'), 1400);
        }
      }
    }
  }, [contentRef]);

  /** 命中检测：在正文内按指针位置匹配最短的标记 Range */
  const hitTestMark = useCallback((x: number, y: number, target: EventTarget | null): ResolvedMark | null => {
    const col = contentRef.current;
    if (!col || !target) return null;
    const node = target as Node;
    const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    if (!el || el.closest(INTERACTIVE_SKIP)) return null;
    const answer = el.closest<HTMLElement>(ANSWER_SELECTOR);
    if (!answer || !col.contains(answer)) return null;

    const candidates = resolvedRef.current.filter((m) => m.answer === answer);
    if (candidates.length === 0) return null;

    const caret = caretPointFromPoint(answer.ownerDocument, x, y);
    let best: ResolvedMark | null = null;
    for (const m of candidates) {
      if (!pointInRangeRects(m.range, x, y)) continue;
      if (caret.supported) {
        let inRange = false;
        try {
          inRange = m.range.isPointInRange(caret.node, caret.offset);
        } catch {
          inRange = false;
        }
        if (!inRange) continue;
      }
      if (!best || m.length < best.length) best = m;
    }
    return best;
  }, [contentRef]);

  const jump = useCallback((source: ReplySource) => {
    const col = contentRef.current;
    if (!col) return;
    const answer = findAnswerForMsgId(col, latest.current.turns, source.msgId, source);
    if (!answer) return;
    const range = locateReplyRange(answer, source);
    if (!range) {
      answer.scrollIntoView?.({ block: 'center', behavior: scrollBehavior() });
      return;
    }
    const node = range.startContainer;
    const targetEl = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement ?? answer;
    targetEl.scrollIntoView?.({ block: 'center', behavior: scrollBehavior() });
    flashRange(range);
  }, [contentRef, flashRange]);

  useImperativeHandle(handleRef, () => ({
    jumpAndFlash(source: ReplySource) {
      const col = contentRef.current;
      if (!col) return;
      const block = source.toolUseId && findPromptBlock(col, source.toolUseId);
      const target = block || (source.toolUseId && findTurnItem(col, latest.current.turns, source.msgId)?.querySelector('.cz-flow__turn'));
      if (target && (!block || block.classList.contains('is-folded') || !block.closest('.cz-flow__steps'))) {
        target.dispatchEvent(new CustomEvent(REVEAL_PROMPT, { bubbles: true, detail: source.toolUseId }));
        requestAnimationFrame(() => {
          if (contentRef.current === col) jump(source);
        });
      } else {
        jump(source);
      }
    },
  }), [contentRef, jump]);

  /** 重新定位所有标记 Range 并同步 CSS.highlights 与 sr-only 按钮列表 */
  const recompute = useCallback(() => {
    const col = contentRef.current;
    if (!col) return;

    const { turns: curTurns, replies: curReplies, draftQuotes: curQuotes } = latest.current;
    const cache: AnswerCache = new Map();
    const getAnswer = (source: ReplySource) => findAnswerForMsgId(col, curTurns, source.msgId, source, cache);

    const sentRanges: Range[] = [];
    const draftRanges: Range[] = [];
    const nextResolved: ResolvedMark[] = [];
    const nextRanges = new Map<string, Range>();

    // 1. 已发出的回复
    if (curReplies) {
      for (const [replyMsgId, sources] of Object.entries(curReplies)) {
        if (!Array.isArray(sources)) continue;
        sources.forEach((src, i) => {
          const answer = getAnswer(src);
          if (!answer) return;
          const range = locateReplyRange(answer, src);
          if (!range) return;
          const key = `sent:${replyMsgId}:${i}:${src.msgId}:${src.toolUseId ?? ''}:${src.exact}`;
          sentRanges.push(range);
          nextRanges.set(key, range);
          nextResolved.push({
            key,
            kind: 'sent',
            answer,
            range,
            length: range.toString().length,
            replyMsgId,
          });
        });
      }
    }

    // 2. 当前草稿里带 source 的引用
    if (curQuotes) {
      curQuotes.forEach((q, idx) => {
        if (!q.source || !q.quote.trim()) return;
        const answer = getAnswer(q.source);
        if (!answer) return;
        const range = locateReplyRange(answer, q.source);
        if (!range) return;
        const key = `draft:${idx}:${q.source.msgId}:${q.source.toolUseId ?? ''}:${q.source.exact}`;
        draftRanges.push(range);
        nextRanges.set(key, range);
        nextResolved.push({
          key,
          kind: 'draft',
          answer,
          range,
          length: range.toString().length,
          quoteIndex: idx,
        });
      });
    }

    resolvedRef.current = nextResolved;
    rangesByKey.current = nextRanges;

    // 3. 更新 CSS Custom Highlights（不支持时静默跳过）
    const hl = getHighlightApi();
    if (hl) {
      if (sentRanges.length > 0) {
        hl.reg.set(HL_SENT, makeHighlight(hl, HL_SENT, sentRanges));
        if (prevCounts.current.sent === 0) animateHighlightIn('sent');
      } else {
        hl.reg.delete(HL_SENT);
      }
      if (draftRanges.length > 0) {
        hl.reg.set(HL_DRAFT, makeHighlight(hl, HL_DRAFT, draftRanges));
        if (prevCounts.current.draft === 0) animateHighlightIn('draft');
      } else {
        hl.reg.delete(HL_DRAFT);
      }
      const activeKey = hoverKeyRef.current ?? focusKeyRef.current;
      if (activeKey) {
        const r = nextRanges.get(activeKey);
        if (r) hl.reg.set(HL_HOVER, makeHighlight(hl, HL_HOVER, [r]));
        else {
          if (hoverKeyRef.current === activeKey) {
            hoverKeyRef.current = null;
            restoreHoveredAnswer();
          }
          if (focusKeyRef.current === activeKey) {
            focusKeyRef.current = null;
            delete document.documentElement.dataset.replyFocus;
          }
          syncHoverHighlight();
        }
      }
    }
    prevCounts.current = { sent: sentRanges.length, draft: draftRanges.length };

    // 4. 仅在列表变化时更新 sr-only 按钮
    setSrMarks((prev) => {
      if (prev.length === nextResolved.length) {
        let same = true;
        for (let i = 0; i < prev.length; i++) {
          const a = prev[i]!;
          const b = nextResolved[i]!;
          if (a.key !== b.key || a.kind !== b.kind || a.quoteIndex !== b.quoteIndex || a.replyMsgId !== b.replyMsgId) {
            same = false;
            break;
          }
        }
        if (same) return prev;
      }
      return nextResolved.map(({ key, kind, quoteIndex, replyMsgId }) => ({ key, kind, quoteIndex, replyMsgId }));
    });
  }, [contentRef, animateHighlightIn, restoreHoveredAnswer, syncHoverHighlight]);

  // rAF 合并调度 recompute
  const rafRef = useRef<number | null>(null);
  const schedule = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      recompute();
    });
  }, [recompute]);

  // 数据变化立即重算
  useEffect(() => {
    recompute();
  }, [turns, replies, draftQuotes, recompute]);

  // 监听 DOM 变化与尺寸变化
  useEffect(() => {
    const col = contentRef.current;
    const scroller = scrollRef.current;
    if (!col) return;

    const mo = typeof MutationObserver !== 'undefined'
      ? new MutationObserver((records) => {
          for (const r of records) {
            const target = r.target as Element;
            if (target.nodeType === Node.ELEMENT_NODE && target.closest?.('.cz-reply-marks')) continue;
            schedule();
            return;
          }
        })
      : null;
    mo?.observe(col, { childList: true, subtree: true, characterData: true });

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(schedule) : null;
    ro?.observe(col);
    if (scroller && scroller !== col) ro?.observe(scroller);

    return () => {
      mo?.disconnect();
      ro?.disconnect();
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [contentRef, scrollRef, schedule]);

  // 委托在滚动容器上的悬停与点击命中检测
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;

    let moveRaf: number | null = null;
    let moveScheduled = false;
    let pendingMove: { x: number; y: number; target: EventTarget | null } | null = null;
    let downPos: { x: number; y: number } | null = null;
    let lastTouchAt = 0;

    const clearHover = () => {
      if (moveRaf !== null) {
        cancelAnimationFrame(moveRaf);
        moveRaf = null;
      }
      moveScheduled = false;
      pendingMove = null;
      applyHoveredAnswer(null);
      if (hoverKeyRef.current !== null) {
        hoverKeyRef.current = null;
        syncHoverHighlight();
      }
    };

    const runMove = () => {
      moveScheduled = false;
      moveRaf = null;
      const pt = pendingMove;
      pendingMove = null;
      if (!pt) return;
      const hit = hitTestMark(pt.x, pt.y, pt.target);
      applyHoveredAnswer(hit);
      const nextKey = hit?.key ?? null;
      if (hoverKeyRef.current !== nextKey) {
        hoverKeyRef.current = nextKey;
        syncHoverHighlight();
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      downPos = { x: e.clientX, y: e.clientY };
      if (e.pointerType === 'touch') {
        lastTouchAt = Date.now();
        clearHover();
      }
    };

    const onMouseDown = (e: MouseEvent) => {
      downPos = { x: e.clientX, y: e.clientY };
    };

    const onMove = (e: MouseEvent) => {
      if ('pointerType' in e && (e as PointerEvent).pointerType === 'touch') return;
      if (Date.now() - lastTouchAt < 500) return;
      pendingMove = { x: e.clientX, y: e.clientY, target: e.target };
      if (!moveScheduled) {
        moveScheduled = true;
        moveRaf = requestAnimationFrame(runMove);
      }
    };

    const onClick = (e: MouseEvent) => {
      const start = downPos;
      downPos = null;
      // 拖选文字时不触发跳转（兼容鼠标拖选释放后仍触发 click）
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;
      if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > DRAG_THRESHOLD_PX) return;
      const hit = hitTestMark(e.clientX, e.clientY, e.target);
      if (!hit) return;
      activateMark(hit);
    };

    const onScroll = () => clearHover();

    scroller.addEventListener('pointerdown', onPointerDown);
    scroller.addEventListener('mousedown', onMouseDown);
    scroller.addEventListener('pointermove', onMove as EventListener);
    scroller.addEventListener('mousemove', onMove);
    scroller.addEventListener('pointerleave', clearHover);
    scroller.addEventListener('mouseleave', clearHover);
    scroller.addEventListener('click', onClick);
    scroller.addEventListener('scroll', onScroll, { passive: true });

    return () => {
      clearHover();
      scroller.removeEventListener('pointerdown', onPointerDown);
      scroller.removeEventListener('mousedown', onMouseDown);
      scroller.removeEventListener('pointermove', onMove as EventListener);
      scroller.removeEventListener('mousemove', onMove);
      scroller.removeEventListener('pointerleave', clearHover);
      scroller.removeEventListener('mouseleave', clearHover);
      scroller.removeEventListener('click', onClick);
      scroller.removeEventListener('scroll', onScroll);
    };
  }, [scrollRef, hitTestMark, applyHoveredAnswer, syncHoverHighlight, activateMark]);

  // 卸载清理 highlights、动态样式表、动画帧、焦点标记与答案元素临时状态
  useEffect(() => {
    const rafs = fadeRafs.current;
    return () => {
      if (rafs.sent !== undefined) cancelAnimationFrame(rafs.sent);
      if (rafs.draft !== undefined) cancelAnimationFrame(rafs.draft);
      if (rafs.hover !== undefined) cancelAnimationFrame(rafs.hover);
      if (rafs.flash !== undefined) cancelAnimationFrame(rafs.flash);
      if (flashTimer.current) clearTimeout(flashTimer.current);
      const hl = getHighlightApi();
      if (hl) {
        hl.reg.delete(HL_SENT);
        hl.reg.delete(HL_DRAFT);
        hl.reg.delete(HL_HOVER);
        hl.reg.delete(HL_FLASH);
      }
      animRulesRef.current = {};
      animStyleRef.current?.remove();
      animStyleRef.current = null;
      prevCounts.current = { sent: 0, draft: 0 };
      hoverAlphaRef.current = 0;
      hoverKeyRef.current = null;
      focusKeyRef.current = null;
      restoreHoveredAnswer();
      delete document.documentElement.dataset.replyFocus;
      document.documentElement.style.removeProperty('--cz-reply-flash-a');
    };
  }, [restoreHoveredAnswer]);

  if (srMarks.length === 0) return null;

  return (
    <div className="cz-reply-marks">
      {srMarks.map((m) => {
        const label = m.kind === 'draft' ? LABEL_DRAFT : LABEL_SENT;
        return (
          <button
            key={m.key}
            type="button"
            className="cz-reply-sr"
            aria-label={label}
            onFocus={() => {
              focusKeyRef.current = m.key;
              document.documentElement.dataset.replyFocus = '1';
              syncHoverHighlight();
              const range = rangesByKey.current.get(m.key);
              if (range) {
                const node = range.startContainer;
                const el = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement;
                el?.scrollIntoView?.({ block: 'nearest', behavior: scrollBehavior() });
              }
            }}
            onBlur={() => {
              if (focusKeyRef.current === m.key) {
                focusKeyRef.current = null;
                delete document.documentElement.dataset.replyFocus;
                syncHoverHighlight();
              }
            }}
            onClick={() => activateMark(m)}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
});
