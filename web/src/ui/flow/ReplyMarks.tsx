// 会话流中被回复原文的下划线标记（CSS Custom Highlight API）与句尾上标批注气泡。
// - 草稿态用虚线下划线（cz-reply-draft）+ 描边气泡，已发出用实线下划线（cz-reply-sent）+ 实心气泡；
// - 图标悬停 / 键盘聚焦时通过 cz-reply-hover 把对应原文下划线加深到 100% 并叠极淡底色（约 160ms 淡入淡出）；
// - 气泡定在 Range 最后一个 client rect 的右上角（上标位置，不压下一行），同位置多条横向错开 14px；
// - 监听 DOM 变更（MutationObserver）与尺寸变化（ResizeObserver），rAF 合并重算；
// - 通过 imperative handle 提供 jumpAndFlash(source) 供用户气泡引用块反向跳转（cz-reply-flash 底色闪烁约 1.2s）。
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type RefObject } from 'react';
import type { ReplyMap, ReplySource, Turn } from '@cosyee/shared';
import type { QuoteReply } from '../../core/quote';
import { Icon } from '../icons/Icon';
import { motionOK, reducedMotion } from '../motion/reduced';
import { scrollBehavior } from './motion';
import { findAnswerForMsgId, findTurnByMsgId, locateReplyRange } from './replyAnchor';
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

const ICON_SIZE = 16;
const BADGE_SIZE = 11;
/** 11px 视觉气泡居中放在 16px 热区内的单侧内边距 */
const BADGE_INSET = (ICON_SIZE - BADGE_SIZE) / 2;
const STAGGER_X = 14;
const LEAVE_MS = 160;
const FADE_IN_MS = 180;
const HOVER_MS = 160;
const FLASH_MS = 1200;

/** 引文收尾标点（全角/半角）：中文标点字形在左下，右上为空，气泡可直接落入标点字框内 */
const TRAILING_PUNCT = /[。，、；：！？.,;:!?）)\]」』”’〉》】〕〗〙〛｝}]/;

function endsWithTrailingPunct(source: ReplySource, range: Range): boolean {
  const exactTrim = source.exact.trimEnd();
  const ch = exactTrim[exactTrim.length - 1];
  if (!ch || !TRAILING_PUNCT.test(ch)) return false;
  return range.toString().trimEnd().endsWith(ch);
}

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
function buildHighlightRule(name: HighlightName, alpha: number): string {
  const a = Math.max(0, Math.min(1, alpha));
  const light = isLightTheme();
  if (name === HL_SENT) {
    const linePct = (55 * a).toFixed(1);
    return `::highlight(${name}){text-decoration:underline solid;text-decoration-color:color-mix(in srgb,var(--accent) ${linePct}%,transparent);text-decoration-thickness:1.5px;text-underline-offset:3px;}`;
  }
  if (name === HL_DRAFT) {
    const linePct = (70 * a).toFixed(1);
    return `::highlight(${name}){text-decoration:underline dashed;text-decoration-color:color-mix(in srgb,var(--accent) ${linePct}%,transparent);text-decoration-thickness:1.5px;text-underline-offset:3px;}`;
  }
  if (name === HL_HOVER) {
    const linePct = (100 * a).toFixed(1);
    const bgPct = (10 * a).toFixed(1);
    return `::highlight(${name}){text-decoration:underline solid;text-decoration-color:color-mix(in srgb,var(--accent) ${linePct}%,transparent);text-decoration-thickness:1.5px;text-underline-offset:3px;background-color:color-mix(in srgb,var(--accent) ${bgPct}%,transparent);}`;
  }
  const flashPeak = light ? 50 : 58;
  const bgPct = (flashPeak * a).toFixed(1);
  return `:root ::highlight(${name}){text-decoration:underline solid;text-decoration-color:var(--accent);text-decoration-thickness:1.5px;text-underline-offset:3px;background-color:color-mix(in srgb,var(--accent) ${bgPct}%,transparent);}`;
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
  /** 点击草稿态图标：聚焦 Composer 里对应的引用卡片 */
  onFocusDraftQuote?: (index: number) => void;
  /** 点击已发出图标：跳到回复消息所在轮 */
  onJumpReply?: (replyMsgId: string) => void;
}

interface MarkItem {
  key: string;
  kind: 'draft' | 'sent';
  /** 是否收尾标点结尾（气泡放进标点右上留白区，无外环） */
  punct: boolean;
  top: number;
  left: number;
  /** 草稿态对应 draftQuotes 下标 */
  quoteIndex?: number;
  /** 已发出态对应回复消息 id */
  replyMsgId?: string;
  leaving?: boolean;
}

export const ReplyMarks = forwardRef<ReplyMarksHandle, ReplyMarksProps>(function ReplyMarks(
  { scrollRef, contentRef, turns, replies, draftQuotes, onFocusDraftQuote, onJumpReply },
  handleRef,
) {
  const [marks, setMarks] = useState<MarkItem[]>([]);
  const latest = useRef({ turns, replies, draftQuotes, onFocusDraftQuote, onJumpReply });
  latest.current = { turns, replies, draftQuotes, onFocusDraftQuote, onJumpReply };

  const leaveTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const prevCounts = useRef({ sent: 0, draft: 0 });
  const rangesByKey = useRef(new Map<string, Range>());
  const hoverKeyRef = useRef<string | null>(null);
  const focusKeyRef = useRef<string | null>(null);
  const hoverAlphaRef = useRef(0);
  const fadeRafs = useRef<{ sent?: number; draft?: number; hover?: number; flash?: number }>({});
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 动态 ::highlight() 规则容器：确保 Chromium 每帧立即重绘下划线 / 底色透明度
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

  const setHighlightAlpha = useCallback((name: HighlightName, alpha: number | null) => {
    if (alpha === null) {
      delete animRulesRef.current[name];
    } else {
      animRulesRef.current[name] = buildHighlightRule(name, alpha);
    }
    flushAnimStyle();
  }, [flushAnimStyle]);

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

  /** 同步图标 hover / focus 对应的 cz-reply-hover（100% 实线下划线 + 极淡底色，约 160ms 淡入淡出） */
  const syncHoverHighlight = useCallback(() => {
    const hl = getHighlightApi();
    if (!hl) return;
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
      setHighlightAlpha(HL_HOVER, from);
      const step = (now: number) => {
        const u = Math.min(1, (now - t0) / dur);
        const eased = 1 - (1 - u) * (1 - u);
        const a = from + (1 - from) * eased;
        hoverAlphaRef.current = a;
        if (u < 1) {
          setHighlightAlpha(HL_HOVER, a);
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
        setHighlightAlpha(HL_HOVER, a);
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

  useImperativeHandle(handleRef, () => ({
    jumpAndFlash(source: ReplySource) {
      const col = contentRef.current;
      if (!col) return;
      const answer = findAnswerForMsgId(col, latest.current.turns, source.msgId);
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
    },
  }), [contentRef, flashRange]);

  /** 重新定位所有高亮 Range 与句尾上标批注气泡 */
  const recompute = useCallback(() => {
    const col = contentRef.current;
    const scroller = scrollRef.current;
    if (!col) return;

    const { turns: curTurns, replies: curReplies, draftQuotes: curQuotes } = latest.current;
    const colRect = col.getBoundingClientRect();
    const scrollRect = scroller?.getBoundingClientRect() ?? colRect;

    const answerCache = new Map<string, HTMLElement | null>();
    const getAnswer = (msgId: string): HTMLElement | null => {
      if (answerCache.has(msgId)) return answerCache.get(msgId)!;
      const el = findAnswerForMsgId(col, curTurns, msgId);
      answerCache.set(msgId, el);
      return el;
    };

    const sentRanges: Range[] = [];
    const draftRanges: Range[] = [];
    const nextRanges = new Map<string, Range>();
    const nextRaw: MarkItem[] = [];

    const placeMark = (
      range: Range,
      source: ReplySource,
      meta: Omit<MarkItem, 'top' | 'left' | 'punct'>,
    ) => {
      nextRanges.set(meta.key, range);
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 || r.height > 0);
      const last = rects[rects.length - 1] ?? range.getBoundingClientRect();
      const punct = endsWithTrailingPunct(source, range);
      let top: number;
      let left: number;
      if (punct) {
        // 标点结尾：视觉气泡落进标点字框右上留白区，右边缘对齐 last.right - 0.5px，顶部对齐行盒文字顶部
        top = Math.round(last.top - colRect.top - BADGE_INSET);
        left = Math.floor(last.right - colRect.left - BADGE_INSET - BADGE_SIZE - 0.5);
      } else {
        // 非标点结尾：视觉气泡左缘在 last.right + 2px，下沿不超过文字顶部 + 3px
        top = Math.floor(last.top - colRect.top + 3 - BADGE_INSET - BADGE_SIZE);
        left = Math.round(last.right - colRect.left + 2 - BADGE_INSET);
      }
      nextRaw.push({ ...meta, punct, top, left });
    };

    // 1. 已发出的回复
    if (curReplies) {
      for (const [replyMsgId, sources] of Object.entries(curReplies)) {
        if (!Array.isArray(sources)) continue;
        sources.forEach((src, i) => {
          const answer = getAnswer(src.msgId);
          if (!answer) return;
          const range = locateReplyRange(answer, src);
          if (!range) return;
          sentRanges.push(range);
          placeMark(range, src, {
            key: `sent:${replyMsgId}:${i}:${src.msgId}:${src.exact}`,
            kind: 'sent',
            replyMsgId,
          });
        });
      }
    }

    // 2. 当前草稿里带 source 的引用
    if (curQuotes) {
      curQuotes.forEach((q, idx) => {
        if (!q.source || !q.quote.trim()) return;
        const answer = getAnswer(q.source.msgId);
        if (!answer) return;
        const range = locateReplyRange(answer, q.source);
        if (!range) return;
        draftRanges.push(range);
        placeMark(range, q.source, {
          key: `draft:${idx}:${q.source.msgId}:${q.source.exact}`,
          kind: 'draft',
          quoteIndex: idx,
        });
      });
    }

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
          if (hoverKeyRef.current === activeKey) hoverKeyRef.current = null;
          if (focusKeyRef.current === activeKey) focusKeyRef.current = null;
          syncHoverHighlight();
        }
      }
    }
    prevCounts.current = { sent: sentRanges.length, draft: draftRanges.length };

    // 4. 同一位置（结尾重合或相距 < 14px）向左依次错开 14px（往引文里面走，不压后面的字）；右边界内防裁切
    nextRaw.sort((a, b) => (Math.abs(a.top - b.top) < 8 ? b.left - a.left : a.top - b.top));
    const hasScrollWidth = scrollRect.width > 0;
    const maxLeft = hasScrollWidth ? Math.max(0, Math.round(scrollRect.right - colRect.left - ICON_SIZE - 2)) : Infinity;
    const placed: MarkItem[] = [];
    for (const m of nextRaw) {
      let left = Math.min(m.left, maxLeft);
      let shifted = true;
      while (shifted) {
        shifted = false;
        for (const p of placed) {
          if (Math.abs(p.top - m.top) < ICON_SIZE && Math.abs(p.left - left) < STAGGER_X) {
            left = p.left - STAGGER_X;
            shifted = true;
          }
        }
      }
      // 仅在左移触及左边界（< 0）时兜底向右找空位
      if (left < 0) {
        left = 0;
        let fwd = true;
        while (fwd) {
          fwd = false;
          for (const p of placed) {
            if (Math.abs(p.top - m.top) < ICON_SIZE && Math.abs(p.left - left) < STAGGER_X) {
              left = Math.min(maxLeft, p.left + STAGGER_X);
              fwd = true;
            }
          }
        }
      }
      m.left = left;
      placed.push(m);
    }

    // 5. 合并现存状态（支持退场延迟卸载）
    setMarks((prev) => {
      const nextByKey = new Map(nextRaw.map((m) => [m.key, m]));
      const out: MarkItem[] = [];
      let changed = false;

      for (const m of nextRaw) {
        const timer = leaveTimers.current.get(m.key);
        if (timer) {
          clearTimeout(timer);
          leaveTimers.current.delete(m.key);
        }
        out.push(m);
      }

      const allowLeave = motionOK();
      for (const old of prev) {
        if (nextByKey.has(old.key)) continue;
        if (!allowLeave) {
          changed = true;
          continue;
        }
        if (!old.leaving) {
          changed = true;
          const timer = setTimeout(() => {
            leaveTimers.current.delete(old.key);
            setMarks((cur) => cur.filter((x) => x.key !== old.key || !x.leaving));
          }, LEAVE_MS);
          leaveTimers.current.set(old.key, timer);
          out.push({ ...old, leaving: true });
        } else {
          out.push(old);
        }
      }

      if (!changed && out.length === prev.length) {
        let same = true;
        for (let i = 0; i < out.length; i++) {
          const a = out[i]!;
          const b = prev[i]!;
          if (
            a.key !== b.key ||
            a.top !== b.top ||
            a.left !== b.left ||
            a.kind !== b.kind ||
            a.punct !== b.punct ||
            a.leaving !== b.leaving ||
            a.quoteIndex !== b.quoteIndex ||
            a.replyMsgId !== b.replyMsgId
          ) {
            same = false;
            break;
          }
        }
        if (same) return prev;
      }
      return out;
    });
  }, [contentRef, scrollRef, animateHighlightIn, syncHoverHighlight]);

  // rAF 合并调度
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

  // 监听 DOM 变化与尺寸变化；卸载时清理 observer、定时器和 highlights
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
    window.addEventListener('resize', schedule);

    return () => {
      mo?.disconnect();
      ro?.disconnect();
      window.removeEventListener('resize', schedule);
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [contentRef, scrollRef, schedule]);

  // 卸载清理 highlights、动态样式表、动画帧和退场定时器
  useEffect(() => {
    const timers = leaveTimers.current;
    const rafs = fadeRafs.current;
    return () => {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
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
      document.documentElement.style.removeProperty('--cz-reply-flash-a');
    };
  }, []);

  if (marks.length === 0) return null;

  return (
    <div className="cz-reply-marks" aria-hidden={false}>
      {marks.map((m) => {
        const isDraft = m.kind === 'draft';
        const label = isDraft ? '回复中（草稿）' : '已回复，点击查看';
        return (
          <button
            key={m.key}
            type="button"
            className={`cz-reply-mark cz-reply-mark--${m.kind} cz-reply-mark--${m.punct ? 'punct' : 'plain'}${m.leaving ? ' is-leaving' : ''}`}
            style={{ top: `${m.top}px`, left: `${m.left}px` }}
            title={label}
            aria-label={label}
            tabIndex={m.leaving ? -1 : 0}
            onMouseEnter={() => {
              if (m.leaving) return;
              hoverKeyRef.current = m.key;
              syncHoverHighlight();
            }}
            onMouseLeave={() => {
              if (hoverKeyRef.current === m.key) {
                hoverKeyRef.current = null;
                syncHoverHighlight();
              }
            }}
            onFocus={() => {
              if (m.leaving) return;
              focusKeyRef.current = m.key;
              syncHoverHighlight();
            }}
            onBlur={() => {
              if (focusKeyRef.current === m.key) {
                focusKeyRef.current = null;
                syncHoverHighlight();
              }
            }}
            onClick={() => {
              if (m.leaving) return;
              if (isDraft && m.quoteIndex !== undefined) {
                latest.current.onFocusDraftQuote?.(m.quoteIndex);
              } else if (!isDraft && m.replyMsgId) {
                if (latest.current.onJumpReply) {
                  latest.current.onJumpReply(m.replyMsgId);
                } else {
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
              }
            }}
          >
            <span className="cz-reply-mark__badge">
              <Icon name="comment" size={BADGE_SIZE} />
            </span>
          </button>
        );
      })}
    </div>
  );
});
