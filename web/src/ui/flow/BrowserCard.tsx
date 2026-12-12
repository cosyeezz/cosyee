// 会话流里的浏览器卡片：主会话某一回合操作某个页签时出现（见 shared BrowserCard）。
// ai：AI 操作中，可「接管」；user：任务已暂停，等你处理完点「继续」；done：已结束，只留一行。
// 点卡片主体调出该页签窗口。数据与动作由调用方传入，本组件只管外观与本地 busy 状态。
import { memo, useState } from 'react';
import type { BrowserCard } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { Button } from '../kit';
import './BrowserCard.css';

export interface BrowserCardProps {
  card: BrowserCard;
  /** 暂停卡上的一行任务摘要（会话标题；没有就用页签标题） */
  summary?: string;
  onOpen: (card: BrowserCard) => void;
  onTakeOver: (card: BrowserCard) => Promise<unknown> | void;
  onResume: (card: BrowserCard) => Promise<unknown> | void;
}

/** 网址只显示主机名；解析不了原样返回 */
export function hostOf(url: string): string {
  try {
    const u = new URL(url);
    return u.host || url;
  } catch {
    return url;
  }
}

function useBusy(): [boolean, (fn: () => Promise<unknown> | void) => void] {
  const [busy, setBusy] = useState(false);
  const run = (fn: () => Promise<unknown> | void) => {
    if (busy) return;
    const r = fn();
    if (!r || typeof (r as Promise<unknown>).then !== 'function') return;
    setBusy(true);
    void (r as Promise<unknown>).finally(() => setBusy(false));
  };
  return [busy, run];
}

export const BrowserCardView = memo(function BrowserCardView({ card, summary, onOpen, onTakeOver, onResume }: BrowserCardProps) {
  const [busy, run] = useBusy();
  const [stepsOpen, setStepsOpen] = useState(true);
  const title = card.title.trim() || hostOf(card.url) || '新标签页';
  const host = hostOf(card.url);

  if (card.state === 'done') {
    return (
      <button type="button" className="cz-brcard-done" onClick={() => onOpen(card)} title={`${title}\n${card.url}`}>
        <Icon name="globe" size={13} />
        <span className="cz-brcard-done__label">浏览器</span>
        <span className="cz-brcard-done__title">{title}</span>
        {host && host !== title && <span className="cz-brcard-done__host">{host}</span>}
      </button>
    );
  }

  if (card.state === 'ai') {
    return (
      <div className="cz-brcard is-ai">
        <button type="button" className="cz-brcard__main" onClick={() => onOpen(card)} title="调出这个页签">
          <span className="cz-brcard__icon"><Icon name="globe" size={16} /></span>
          <span className="cz-brcard__text">
            <span className="cz-brcard__title">{title}</span>
            <span className="cz-brcard__sub">
              <span className="cz-brcard__dot" aria-hidden="true" />
              AI 操作中{host ? ` · ${host}` : ''}
            </span>
          </span>
        </button>
        <Button
          size="sm"
          variant="neutral"
          className="cz-brcard__act"
          loading={busy}
          title="接管这个页签：AI 立即停下，你操作完点「继续」"
          onClick={() => run(() => onTakeOver(card))}
        >
          <Icon name="pause" size={12} />
          接管
        </Button>
      </div>
    );
  }

  // user：任务已暂停（参考样式：上方「正在等待你处理」+ 步骤，下方暂停卡 + 继续）
  const steps = card.by === 'ai' ? (card.steps ?? []).filter((s) => s.trim()) : [];
  return (
    <div className="cz-brcard-wait">
      {steps.length > 0 && (
        <div className="cz-brcard-wait__todo">
          <button
            type="button"
            className="cz-brcard-wait__head"
            aria-expanded={stepsOpen}
            onClick={() => setStepsOpen((v) => !v)}
          >
            正在等待你处理
            <Icon name={stepsOpen ? 'chevron-up' : 'chevron-down'} size={14} />
          </button>
          {stepsOpen && (
            <ul className="cz-brcard-wait__steps">
              {steps.map((s, i) => <li key={i}>{s}</li>)}
            </ul>
          )}
        </div>
      )}
      <div className="cz-brcard is-user">
        <button type="button" className="cz-brcard__main" onClick={() => onOpen(card)} title={`调出这个页签\n${card.url}`}>
          <span className="cz-brcard__text">
            <span className="cz-brcard__title cz-brcard__title--lg">任务已暂停</span>
            <span className="cz-brcard__sub cz-brcard__sub--summary">{summary?.trim() || title}</span>
          </span>
        </button>
        <Button
          variant="primary"
          className="cz-brcard__act"
          loading={busy}
          title="把页签交还给 AI，并发消息让它继续"
          onClick={() => run(() => onResume(card))}
        >
          继续
        </Button>
      </div>
    </div>
  );
});
