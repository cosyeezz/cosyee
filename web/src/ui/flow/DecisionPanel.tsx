// 会话纪要列表（供 SessionDock 使用）：按时间先后展示本会话通过 record_decision 记录的纪要，最新一条在最下面；
// 点行在下方展开全文 Markdown 与「纠正」按钮（将纪要作为引用带入输入框）。
import { memo, useCallback, useState } from 'react';
import type { Decision, Turn } from '@cosyee/shared';
import { decisionTitle } from '../../core/decisions';
import { Icon } from '../icons/Icon';
import { formatStamp, isTurnActive } from './format';
import { Markdown } from './Markdown';
import './DecisionPanel.css';

const TITLE_ROW_MAX = 120;

export function isDecisionStep(name: string): boolean {
  return name === 'mcp__cosyee__record_decision' || name === 'record_decision';
}

/** 当前活动轮中是否有纪要记录活动（live 决定面板默认展开，busy 决定标题流光与图标书写动效） */
export function decisionActivity(turns: readonly Turn[]): { live: boolean; busy: boolean } {
  let live = false;
  let busy = false;
  for (const t of turns) {
    if (!isTurnActive(t)) continue;
    for (const s of t.steps) {
      if (s.kind !== 'tool' || !isDecisionStep(s.name)) continue;
      live = true;
      if (s.streaming || s.result === undefined) busy = true;
    }
  }
  return { live, busy };
}

const DecisionRow = memo(function DecisionRow({ index, item, onCorrect }: {
  index: number;
  item: Decision;
  onCorrect?: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((v) => !v), []);
  const close = useCallback(() => setOpen(false), []);
  const num = index + 1;
  const title = decisionTitle(item.text, TITLE_ROW_MAX) || '（空）';
  const stamp = item.at ? formatStamp(item.at) : '';
  const tip = `#${num} ${title}${stamp ? ` · ${stamp}` : ''}`;

  return (
    <li className="cz-flow__pitem cz-decision__item">
      <button
        type="button"
        className={`cz-flow__agent-row cz-flow__pitem-row cz-decision__row${open ? ' is-open' : ''}`}
        aria-expanded={open}
        aria-label={`第 ${num} 条纪要：${title}`}
        title={tip}
        onClick={toggle}
      >
        <span className="cz-decision__no">#{num}</span>
        <span className="cz-flow__agent-title">{title}</span>
        {stamp && <span className="cz-decision__time">{stamp}</span>}
        <Icon name="chevron" size={14} open={open} />
      </button>
      {open && (
        <div className="cz-flow__pdetail cz-decision__detail" role="region" aria-label={`第 ${num} 条纪要`}>
          {stamp && <div className="cz-flow__pdetail-note cz-decision__detail-time">#{num} · {stamp}</div>}
          <div className="cz-flow__pdetail-scroll">
            <Markdown text={item.text} className="cz-flow__md--small" />
          </div>
          <div className="cz-decision__foot">
            {onCorrect && (
              <button
                type="button"
                className="cz-flow__pdetail-close cz-decision__correct"
                onClick={() => { close(); onCorrect(item.text); }}
              >
                纠正
              </button>
            )}
            <button type="button" className="cz-flow__pdetail-close" onClick={close}>
              收起
            </button>
          </div>
        </div>
      )}
    </li>
  );
});

export const DecisionList = memo(function DecisionList({ items, onCorrect }: {
  items: readonly Decision[];
  onCorrect?: (text: string) => void;
}) {
  const digitsCls = items.length >= 100 ? ' is-3d' : items.length >= 10 ? ' is-2d' : '';
  return (
    <ul className={`cz-flow__agents-list cz-decision__list${digitsCls}`}>
      {items.map((d, idx) => (
        <DecisionRow key={`${idx}-${d.at}`} index={idx} item={d} onCorrect={onCorrect} />
      ))}
    </ul>
  );
});
