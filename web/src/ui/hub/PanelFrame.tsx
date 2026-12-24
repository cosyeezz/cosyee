// 会话流里各种确认卡的外框：标题行 + 内容 + 底部按钮；处理完收成一行。
import type { ReactNode } from 'react';
import { Icon } from '../icons/Icon';
import { StatusDot } from '../kit';

export interface PanelFrameProps {
  label: string;
  title?: string;
  itemId?: number;
  /** 等用户处理：左侧亮条 + 呼吸点 */
  waiting?: boolean;
  settled?: string;
  aside?: ReactNode;
  footer?: ReactNode;
  children?: ReactNode;
}

export function PanelFrame({ label, title, itemId, waiting, settled, aside, footer, children }: PanelFrameProps) {
  if (settled) {
    return (
      <div className="cz-hub-settled">
        <Icon name="check" size={13} />
        <span className="cz-hub-settled__label">{label}</span>
        <span className="cz-hub-settled__text">{settled}</span>
      </div>
    );
  }
  return (
    <article className={`cz-hub-result${waiting ? ' is-attention' : ''}`} aria-label={label}>
      <header className="cz-hub-result__head">
        <StatusDot {...(waiting ? { color: 'var(--dot-attention)' } : { tone: 'ok' as const })} className={waiting ? 'cz-hub-breath' : ''} />
        <span className="cz-hub-panel__label">{label}</span>
        {itemId != null && <span className="cz-hub-result__id">#{itemId}</span>}
        {title && <span className="cz-hub-result__title">{title}</span>}
        {aside && <span className="cz-hub-result__meta">{aside}</span>}
      </header>
      {children}
      {footer && <footer className="cz-hub-panel__foot">{footer}</footer>}
    </article>
  );
}

/** 倒计时大数字 */
export function CountNumber({ left, paused }: { left: number; paused: boolean }) {
  return (
    <span className={`cz-hub-count${paused ? ' is-paused' : ''}`} role="timer" aria-label={`剩余 ${left} 秒`}>
      <b>{left}</b>
      <span>{paused ? '已暂停' : '秒'}</span>
    </span>
  );
}
