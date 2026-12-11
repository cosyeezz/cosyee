// 输入框上方的「讨论定稿」横条：本会话仍然有效的定稿各做成一个胶囊，点开用 Markdown 看这一条的结论与理由。
// 只读——修改 / 删除在右侧上下文面板「讨论定稿」；被 replaces 取代的条目不在横条出现。
// 数据与右侧面板共用 core/decisions 的按会话缓存；换会话自动切换，条目被删时关掉浮层。
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Decision, DecisionSource } from '@cosyee/shared';
import { useDecisions, liveDecisions, decisionTitle } from '../../core/decisions';
import { startVisibleInterval } from '../../core/visibility';
import { viewportBounds } from '../layout/viewport';
import { Markdown } from '../flow/Markdown';
import { usePresence } from '../motion/usePresence';
import './DecisionStrip.css';
import '../flow/flow.css';

const SOURCE_LABEL: Record<DecisionSource, string> = { model: '模型', correction: '纠正', user: '手动' };
const SOURCE_TITLE: Record<DecisionSource, string> = {
  model: '模型在讨论中用 record_decision 记下',
  correction: '你在意图确认卡纠正理解时自动记下',
  user: '在右侧面板手动添加',
};
/** 折叠时最多显示的行数（其余收进「还有 N 条」） */
const MAX_ROWS = 2;

interface Place { left: number; top?: number; bottom?: number; maxHeight: number; width: number }

function place(anchor: HTMLElement): Place {
  const b = viewportBounds();
  const r = anchor.getBoundingClientRect();
  const gap = 8;
  const width = Math.max(200, Math.min(360, b.right - b.left - 16));
  const spaceAbove = r.top - b.top - gap - 8;
  const spaceBelow = b.bottom - r.bottom - gap - 8;
  const left = Math.max(b.left + 8, Math.min(r.left, b.right - width - 8));
  if (spaceAbove >= 120 || spaceAbove >= spaceBelow) {
    return { left, bottom: window.innerHeight - r.top + gap, maxHeight: Math.max(spaceAbove, 80), width };
  }
  return { left, top: r.bottom + gap, maxHeight: Math.max(spaceBelow, 80), width };
}

function timeText(at: number): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  const today = new Date();
  const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  return sameDay ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const DecisionCard = memo(function DecisionCard({ d, pos, leaving, onClose, cardRef }: {
  d: Decision;
  pos: Place;
  leaving: boolean;
  onClose: () => void;
  cardRef: React.RefObject<HTMLDivElement>;
}) {
  return createPortal(
    <div
      ref={cardRef}
      className={`cz-dstrip__card${leaving ? ' is-leaving' : ''}`}
      role="dialog"
      aria-modal="false"
      aria-label={`第 ${d.n} 条定稿`}
      style={{ left: pos.left, top: pos.top, bottom: pos.bottom, maxHeight: pos.maxHeight, width: pos.width }}
    >
      <div className="cz-dstrip__card-head">
        <span className="cz-dstrip__card-n">#{d.n}</span>
        <span className={`cz-dstrip__src is-${d.source}`} title={SOURCE_TITLE[d.source]}>{SOURCE_LABEL[d.source]}</span>
        {d.replaces !== undefined && <span className="cz-dstrip__card-meta">取代 #{d.replaces}</span>}
        {d.edited && <span className="cz-dstrip__card-meta">已改</span>}
        <span className="cz-dstrip__card-time">{timeText(d.at)}</span>
        <button type="button" className="cz-dstrip__card-x" title="关闭" aria-label="关闭" onClick={onClose}>
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </button>
      </div>
      <div className="cz-dstrip__card-body">
        <Markdown text={d.decision} className="cz-flow__md--small" />
        {d.reason && (
          <div className="cz-dstrip__card-reason">
            <Markdown text={d.reason} className="cz-flow__md--small" />
          </div>
        )}
      </div>
      <div className="cz-dstrip__card-foot">修改、删除在右侧面板 · 讨论定稿</div>
    </div>,
    document.body,
  );
});

export const DecisionStrip = memo(function DecisionStrip({ sessionId }: { sessionId: string | null }) {
  const items = useDecisions(sessionId);
  const live = useMemo(() => (items ? liveDecisions(items) : []), [items]);
  const [openN, setOpenN] = useState<number | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [moreCount, setMoreCount] = useState(0);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [pos, setPos] = useState<Place | null>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  const current = openN === null ? null : live.find((d) => d.n === openN) ?? null;
  const cardOpen = !!current && !!anchor && !!pos;
  const { mounted, leaving } = usePresence(cardOpen, cardRef);
  const close = useCallback(() => { setOpenN(null); setAnchor(null); }, []);

  // 换会话：收起浮层与展开状态
  useEffect(() => {
    setOpenN(null);
    setAnchor(null);
    setExpanded(false);
  }, [sessionId]);

  // 条目被删 / 被取代：关掉浮层
  useEffect(() => {
    if (openN !== null && !live.some((d) => d.n === openN)) {
      setOpenN(null);
      setAnchor(null);
    }
  }, [live, openN]);

  // 超出两行时数出藏起来的颗数（展开时不量，保留收起前的数）
  useLayoutEffect(() => {
    if (expanded) return;
    const el = listRef.current;
    if (!el) return;
    const check = () => {
      const rows = new Map<number, number>();
      for (const c of Array.from(el.children) as HTMLElement[]) {
        rows.set(c.offsetTop, (rows.get(c.offsetTop) ?? 0) + 1);
      }
      const tops = [...rows.keys()].sort((a, b) => a - b);
      setMoreCount(tops.slice(MAX_ROWS).reduce((s, t) => s + (rows.get(t) ?? 0), 0));
    };
    check();
    window.addEventListener('resize', check);
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(check) : null;
    ro?.observe(el);
    return () => {
      window.removeEventListener('resize', check);
      ro?.disconnect();
    };
  }, [live, expanded]);

  // 跟随胶囊位置（滚动 / 缩放 / 行高变化）
  useLayoutEffect(() => {
    if (!anchor || !openN) return;
    const update = () => {
      if (!anchor.isConnected) { setOpenN(null); setAnchor(null); return; }
      const n = place(anchor);
      setPos((p) => (p && p.left === n.left && p.top === n.top && p.bottom === n.bottom && p.maxHeight === n.maxHeight && p.width === n.width ? p : n));
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    const stop = startVisibleInterval(update, 300);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
      stop();
    };
  }, [anchor, openN]);

  // 点外部 / Esc 关闭
  useEffect(() => {
    if (!cardOpen) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (anchor?.contains(t)) return;
      if ((t as Element).closest?.('.cz-dstrip__card')) return;
      close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing) {
        e.preventDefault();
        close();
        anchor?.focus();
      }
    };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [cardOpen, anchor, close]);

  const toggle = useCallback((el: HTMLElement, n: number) => {
    if (openN === n) {
      close();
      return;
    }
    setOpenN(n);
    setAnchor(el);
    setPos(place(el));
  }, [openN, close]);

  if (live.length === 0) return null;

  const showMore = moreCount > 0;

  return (
    <div className="cz-dstrip">
      <span className="cz-dstrip__lead" aria-hidden="true">
        <span className="cz-dstrip__lead-dot" />
        定稿
      </span>
      <ol ref={listRef} className={`cz-dstrip__list${expanded ? ' is-expanded' : ''}`}>
        {live.map((d) => (
          <li key={d.n} className="cz-dstrip__item">
            <button
              type="button"
              className={`cz-dstrip__chip is-${d.source}${openN === d.n ? ' is-open' : ''}`}
              title={`${SOURCE_TITLE[d.source]}：#${d.n} ${decisionTitle(d.decision)}`}
              aria-label={`第 ${d.n} 条定稿（${SOURCE_LABEL[d.source]}）：${decisionTitle(d.decision)}`}
              aria-haspopup="dialog"
              aria-expanded={openN === d.n}
              onClick={(e) => toggle(e.currentTarget, d.n)}
            >
              <span className="cz-dstrip__dot" aria-hidden="true" />
              <span className="cz-dstrip__n">#{d.n}</span>
              <span className="cz-dstrip__text">{decisionTitle(d.decision) || '（空）'}</span>
            </button>
          </li>
        ))}
      </ol>
      {/* 折叠提示在列表外：列表只留两行，按钮贴着最后一行右下，不占被裁掉的行 */}
      {!expanded && showMore && (
        <button type="button" className="cz-dstrip__more" onClick={() => setExpanded(true)}>
          还有 {moreCount} 条
        </button>
      )}
      {expanded && (
        <button type="button" className="cz-dstrip__more" onClick={() => setExpanded(false)}>
          收起
        </button>
      )}
      {mounted && current && pos && (
        <DecisionCard
          d={current}
          pos={pos}
          leaving={leaving}
          cardRef={cardRef}
          onClose={() => { close(); anchor?.focus(); }}
        />
      )}
    </div>
  );
});
