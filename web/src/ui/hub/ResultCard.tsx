// 结果卡片：结论常显；需要你决定 / 偏差 / 外部动作有才显示；回复在卡内展开，带事项 ID 直投 Worker
import { useState } from 'react';
import { Icon } from '../icons/Icon';
import { GhostButton, IconButton, StatusDot } from '../kit';
import { dotProps } from './demoData';

export interface ResultCardProps {
  id: number;
  title: string;
  machine: string;
  elapsed: string;
  state: 'done' | 'attention';
  conclusion: string;
  verify: string;
  decision?: { q: string; options: string[] };
  deviation?: string;
  actions?: string;
  onOpen: (id: number) => void;
}

export function ResultCard(p: ResultCardProps) {
  const [replying, setReplying] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const attention = p.state === 'attention';
  return (
    <article className={`cz-hub-result${attention ? ' is-attention' : ''}`}>
      <header className="cz-hub-result__head">
        <StatusDot {...(attention ? dotProps('attention') : { tone: 'ok' as const })} className={attention ? 'cz-hub-breath' : ''} />
        <span className="cz-hub-result__id">#{p.id}</span>
        <span className="cz-hub-result__title">{p.title}</span>
        <span className="cz-hub-result__meta">{p.machine} · {p.elapsed}</span>
      </header>
      <p className="cz-hub-result__concl">{p.conclusion}</p>

      {p.decision && (
        <div className="cz-hub-field cz-hub-field--decide">
          <span className="cz-hub-field__label">需要你决定</span>
          <p className="cz-hub-field__text">{p.decision.q}</p>
          <div className="cz-hub-opts">
            {p.decision.options.map((o) => (
              <button key={o} type="button" className={`cz-hub-opt${picked === o ? ' is-on' : ''}`} onClick={() => setPicked(o)}>
                {picked === o && <Icon name="check" size={12} />}
                {o}
              </button>
            ))}
          </div>
        </div>
      )}
      {p.deviation && (
        <div className="cz-hub-field">
          <span className="cz-hub-field__label cz-hub-field__label--warn">和要求不一致</span>
          <p className="cz-hub-field__text">{p.deviation}</p>
        </div>
      )}
      {p.actions && (
        <div className="cz-hub-field">
          <span className="cz-hub-field__label">已执行的外部动作</span>
          <p className="cz-hub-field__text">{p.actions}</p>
        </div>
      )}

      <footer className="cz-hub-result__foot">
        <span className="cz-hub-verify">
          <Icon name="check" size={12} />
          {p.verify}
        </span>
        <span className="cz-hub-grow" />
        <GhostButton onClick={() => setReplying((v) => !v)} aria-expanded={replying}>
          <Icon name="reply" size={13} /> 回复
        </GhostButton>
        <GhostButton onClick={() => p.onOpen(p.id)}>
          详情 <Icon name="chevron-right" size={13} />
        </GhostButton>
      </footer>

      {replying && (
        <div className="cz-hub-reply">
          <span className="cz-hub-reply__id">#{p.id}</span>
          <input
            className="cz-hub-reply__input"
            placeholder="重做、补充要求或提问，直接发给这件事的执行方"
            aria-label={`回复 #${p.id}`}
            autoFocus
          />
          <IconButton aria-label="发送" size="sm" variant="neutral" onClick={() => setReplying(false)}>
            <Icon name="send" size={13} />
          </IconButton>
        </div>
      )}
    </article>
  );
}
