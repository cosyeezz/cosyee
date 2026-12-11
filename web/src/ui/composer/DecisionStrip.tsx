// 输入框上方的「纪要」横条：每条纪要做成一个胶囊（序号 + 第一句），点开用 Markdown 看全文与时间，
// 底部提供「纠正」按钮，把该条作为引用放进输入框。
// 数据来自 core/decisions 的按会话缓存；换会话自动切换，列表缩减时关掉浮层。
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Decision } from '@cosyee/shared';
import { useDecisions, decisionTitle } from '../../core/decisions';
import { startVisibleInterval } from '../../core/visibility';
import { viewportBounds } from '../layout/viewport';
import { Markdown } from '../flow/Markdown';
import { usePresence } from '../motion/usePresence';
import './DecisionStrip.css';
import '../flow/flow.css';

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

const DecisionCard = memo(function DecisionCard({ index, d, pos, leaving, onClose, onCorrect, cardRef }: {
  index: number;
  d: Decision;
  pos: Place;
  leaving: boolean;
  onClose: () => void;
  onCorrect?: () => void;
  cardRef: React.RefObject<HTMLDivElement>;
}) {
  const num = index + 1;
  return createPortal(
    <div
      ref={cardRef}
      className={`cz-dstrip__card${leaving ? ' is-leaving' : ''}`}
      role="dialog"
      aria-modal="false"
      aria-label={`第 ${num} 条纪要`}
      style={{ left: pos.left, top: pos.top, bottom: pos.bottom, maxHeight: pos.maxHeight, width: pos.width }}
    >
      <div className="cz-dstrip__card-head">
        <span className="cz-dstrip__card-n">#{num}</span>
        <span className="cz-dstrip__card-time">{timeText(d.at)}</span>
        <button type="button" className="cz-dstrip__card-x" title="关闭" aria-label="关闭" onClick={onClose}>
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </button>
      </div>
      <div className="cz-dstrip__card-body">
        <Markdown text={d.text} className="cz-flow__md--small" />
      </div>
      {onCorrect && (
        <div className="cz-dstrip__card-foot">
          <button type="button" className="cz-dstrip__correct" onClick={onCorrect}>
            纠正
          </button>
        </div>
      )}
    </div>,
    document.body,
  );
});

export const DecisionStrip = memo(function DecisionStrip({ sessionId, onCorrect }: {
  sessionId: string | null;
  onCorrect?: (text: string) => void;
}) {
  const items = useDecisions(sessionId);
  const list = items ?? [];
  const [openIdx, setOpenIdx] = useState<number | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [moreCount, setMoreCount] = useState(0);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [pos, setPos] = useState<Place | null>(null);
  const listRef = useRef<HTMLOListElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  const current = openIdx !== null && openIdx >= 0 && openIdx < list.length ? list[openIdx]! : null;
  const cardOpen = !!current && !!anchor && !!pos;
  const { mounted, leaving } = usePresence(cardOpen, cardRef);
  const close = useCallback(() => { setOpenIdx(null); setAnchor(null); }, []);

  // 换会话：收起浮层与展开状态
  useEffect(() => {
    setOpenIdx(null);
    setAnchor(null);
    setExpanded(false);
  }, [sessionId]);

  // 列表缩减导致当前打开项越界：关掉浮层
  useEffect(() => {
    if (openIdx !== null && (openIdx < 0 || openIdx >= list.length)) {
      setOpenIdx(null);
      setAnchor(null);
    }
  }, [list.length, openIdx]);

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
  }, [items, expanded]);

  // 跟随胶囊位置（滚动 / 缩放 / 行高变化）
  useLayoutEffect(() => {
    if (!anchor || openIdx === null) return;
    const update = () => {
      if (!anchor.isConnected) { setOpenIdx(null); setAnchor(null); return; }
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
  }, [anchor, openIdx]);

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

  const toggle = useCallback((el: HTMLElement, idx: number) => {
    if (openIdx === idx) {
      close();
      return;
    }
    setOpenIdx(idx);
    setAnchor(el);
    setPos(place(el));
  }, [openIdx, close]);

  if (list.length === 0) return null;

  const showMore = moreCount > 0;

  return (
    <div className="cz-dstrip">
      <span className="cz-dstrip__lead" aria-hidden="true">
        <span className="cz-dstrip__lead-dot" />
        纪要
      </span>
      <ol ref={listRef} className={`cz-dstrip__list${expanded ? ' is-expanded' : ''}`}>
        {list.map((d, idx) => {
          const title = decisionTitle(d.text);
          const num = idx + 1;
          return (
            <li key={`${idx}-${d.at}`} className="cz-dstrip__item">
              <button
                type="button"
                className={`cz-dstrip__chip${openIdx === idx ? ' is-open' : ''}`}
                title={`#${num} ${title}`}
                aria-label={`第 ${num} 条纪要：${title}`}
                aria-haspopup="dialog"
                aria-expanded={openIdx === idx}
                onClick={(e) => toggle(e.currentTarget, idx)}
              >
                <span className="cz-dstrip__n">#{num}</span>
                <span className="cz-dstrip__text">{title || '（空）'}</span>
              </button>
            </li>
          );
        })}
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
      {mounted && current && pos && openIdx !== null && (
        <DecisionCard
          index={openIdx}
          d={current}
          pos={pos}
          leaving={leaving}
          cardRef={cardRef}
          onClose={() => { close(); anchor?.focus(); }}
          onCorrect={onCorrect ? () => { close(); onCorrect(current.text); } : undefined}
        />
      )}
    </div>
  );
});
