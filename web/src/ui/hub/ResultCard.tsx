// 结果卡片：结论常显；需要你决定 / 偏差 / 外部动作有才显示；回复在卡内展开，带事项 ID 直投执行方
import { useState } from 'react';
import { Icon } from '../icons/Icon';
import { GhostButton, IconButton, StatusDot } from '../kit';
import { dotProps, type HubItem } from './types';

export interface ResultCardProps {
  item: HubItem;
  onOpen: (id: number) => void;
  onReply?: (itemId: number, text: string) => void;
}

export function ResultCard({ item, onOpen, onReply }: ResultCardProps) {
  const [replying, setReplying] = useState(false);
  const [draft, setDraft] = useState('');
  const r = item.report ?? {};
  const attention = item.state === 'attention' || item.state === 'failed';
  const send = (text: string) => {
    const t = text.trim();
    if (!t || !onReply) return;
    onReply(item.id, t);
    setDraft('');
    setReplying(false);
  };
  return (
    <article className={`cz-hub-result${attention ? ' is-attention' : ''}`}>
      <header className="cz-hub-result__head">
        <StatusDot {...(item.state === 'done' ? { tone: 'ok' as const } : dotProps(item.state))} className={item.state === 'attention' ? 'cz-hub-breath' : ''} />
        <span className="cz-hub-result__id">#{item.id}</span>
        <span className="cz-hub-result__title">{item.title}</span>
        <span className="cz-hub-result__meta">{item.elapsed ? `${item.machine} · ${item.elapsed}` : item.machine}</span>
      </header>
      {r.conclusion && <p className="cz-hub-result__concl">{r.conclusion}</p>}

      {r.decision && (
        <div className="cz-hub-field cz-hub-field--decide">
          <span className="cz-hub-field__label">需要你决定</span>
          <p className="cz-hub-field__text">{r.decision.q}</p>
          <div className="cz-hub-opts">
            {r.decision.options.map((o) => (
              <button key={o} type="button" className="cz-hub-opt" disabled={!onReply} onClick={() => send(o)}>
                {o}
              </button>
            ))}
          </div>
        </div>
      )}
      {r.deviation && (
        <div className="cz-hub-field">
          <span className="cz-hub-field__label cz-hub-field__label--warn">和要求不一致</span>
          <p className="cz-hub-field__text">{r.deviation}</p>
        </div>
      )}
      {r.risk && (
        <div className="cz-hub-field">
          <span className="cz-hub-field__label cz-hub-field__label--warn">风险</span>
          <p className="cz-hub-field__text">{r.risk}</p>
        </div>
      )}
      {r.actions && (
        <div className="cz-hub-field">
          <span className="cz-hub-field__label">已执行的外部动作</span>
          <p className="cz-hub-field__text">{r.actions}</p>
        </div>
      )}

      <footer className="cz-hub-result__foot">
        {r.verify && (
          <span className="cz-hub-verify">
            <Icon name="check" size={12} />
            {r.verify}
          </span>
        )}
        <span className="cz-hub-grow" />
        <GhostButton onClick={() => setReplying((v) => !v)} aria-expanded={replying} disabled={!onReply}>
          <Icon name="reply" size={13} /> 回复
        </GhostButton>
        <GhostButton onClick={() => onOpen(item.id)}>
          详情 <Icon name="chevron-right" size={13} />
        </GhostButton>
      </footer>

      {replying && (
        <div className="cz-hub-reply">
          <span className="cz-hub-reply__id">#{item.id}</span>
          <input
            className="cz-hub-reply__input"
            placeholder="重做、补充要求或提问，直接发给这件事的执行方"
            aria-label={`回复 #${item.id}`}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); send(draft); }
            }}
            autoFocus
          />
          <IconButton aria-label="发送" size="sm" variant="neutral" onClick={() => send(draft)} disabled={!draft.trim()}>
            <Icon name="send" size={13} />
          </IconButton>
        </div>
      )}
    </article>
  );
}
