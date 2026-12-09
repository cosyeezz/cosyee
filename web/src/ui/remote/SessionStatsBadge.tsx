import { useRef, useState } from 'react';
import type { RemoteOutgoingSession } from '@cosyee/shared';
import { Popover, PopoverAnchor, PopoverContent } from '../kit/Popover';
import { StatusDot } from '../kit/StatusDot';
import { QUALITY_LABEL, QUALITY_TONE, statsRows, statsSummary } from './sessionStats';
import './SessionStats.css';

/** 服务器下拉行内：本机正连着这台机器的远程桌面时显示的指标徽标；鼠标悬停 / 聚焦 / 点按展开详情 */
export function SessionStatsBadge({ session, touch }: { session: RemoteOutgoingSession; touch?: boolean }) {
  const [open, setOpen] = useState(false);
  const pinned = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const s = session.stats;
  const tone = s ? QUALITY_TONE[s.quality] : 'muted';
  const summary = s ? statsSummary(s) : '远程中';
  const label = s ? `远程桌面 ${session.name}：连接质量${QUALITY_LABEL[s.quality]}，${summary}` : `远程桌面 ${session.name}：没有指标`;
  const hover = (on: boolean) => {
    window.clearTimeout(timer.current);
    if (pinned.current) return;
    timer.current = window.setTimeout(() => setOpen(on), on ? 200 : 120);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        if (!o) pinned.current = false;
        setOpen(o);
      }}
    >
      <PopoverAnchor asChild>
        <button
          type="button"
          className={`rss-meter${touch ? ' is-touch' : ''}`}
          aria-label={label}
          aria-expanded={open}
          onPointerEnter={(e) => e.pointerType === 'mouse' && hover(true)}
          onPointerLeave={(e) => e.pointerType === 'mouse' && hover(false)}
          onFocus={(e) => e.target.matches(':focus-visible') && setOpen(true)}
          onBlur={() => !pinned.current && setOpen(false)}
          onClick={() => {
            window.clearTimeout(timer.current);
            pinned.current = !open || !pinned.current;
            setOpen(pinned.current);
          }}
        >
          <StatusDot tone={tone} className="rss-dot" />
          <span className="rss-meter__txt">{summary}</span>
        </button>
      </PopoverAnchor>
      <PopoverContent
        side="bottom"
        align="end"
        className="rss-pop"
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        onPointerEnter={(e) => e.pointerType === 'mouse' && hover(true)}
        onPointerLeave={(e) => e.pointerType === 'mouse' && hover(false)}
      >
        <div className="rss-pop__head">
          <span className="rss-pop__title">远程桌面 · {session.name}</span>
          {s && (
            <span className={`rss-grade is-${s.quality}`}>
              <StatusDot tone={tone} className="rss-dot" />
              {s.quality === 'idle' ? QUALITY_LABEL.idle : `质量${QUALITY_LABEL[s.quality]}`}
            </span>
          )}
        </div>
        {s ? (
          <dl className="rss-grid">
            {statsRows(s).map(([k, v, wide]) => (
              <div key={k} className={`rss-grid__cell${wide ? ' is-wide' : ''}`}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="rss-pop__none">{session.reason || '对方没有回报指标'}</p>
        )}
      </PopoverContent>
    </Popover>
  );
}
