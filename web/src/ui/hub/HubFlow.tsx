// 管家会话流：你的话、前台回复（含派活回执）、歧义候选、结果卡片，以及匹配 / 意图 / 决定 / 交付卡。只按 props 渲染。
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Icon } from '../icons/Icon';
import { DecidePanel } from './DecidePanel';
import { DeliverPanel } from './DeliverPanel';
import { IntentPanel } from './IntentPanel';
import { MatchPanel } from './MatchPanel';
import { Receipt } from './Receipt';
import { ResultCard } from './ResultCard';
import type { FlowEntry, HubAction, HubItem, Workspace } from './types';

function UserMsg({ children }: { children: ReactNode }) {
  return (
    <div className="cz-hub-user">
      <div className="cz-hub-user__bubble">{children}</div>
    </div>
  );
}

function FrontMsg({ children }: { children: ReactNode }) {
  return <div className="cz-hub-front">{children}</div>;
}

export interface HubFlowProps {
  flow: readonly FlowEntry[];
  items: readonly HubItem[];
  onOpen: (id: number) => void;
  onReply?: (itemId: number, text: string) => void;
  onPick?: (entryKey: string, itemId: number | null) => void;
  workspaces?: readonly Workspace[];
  onAction?: (a: HubAction) => void;
  /** 倒计时倍速，0 为停住 */
  countdownRate?: number;
}

const NO_WORKSPACES: Workspace[] = [];
const NOTICE_ICON = { info: 'info', ok: 'check', warn: 'alert' } as const;

export function HubFlow({ flow, items, onOpen, onReply, onPick, workspaces = NO_WORKSPACES, onAction, countdownRate }: HubFlowProps) {
  const end = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [flow.length]);

  if (!flow.length) {
    return (
      <div className="cz-hub-flow cz-hub-flow--empty">
        <div className="cz-hub-empty">
          <p className="cz-hub-empty__title">交代一件事</p>
          <p className="cz-hub-empty__text">管家会把它交给合适的会话和机器，结果回到这里。</p>
        </div>
      </div>
    );
  }

  return (
    <div className="cz-hub-flow">
      {flow.map((e) => {
        switch (e.kind) {
          case 'user':
            return <UserMsg key={e.key}>{e.text}</UserMsg>;
          case 'front':
            return (
              <FrontMsg key={e.key}>
                {e.text && <p>{e.text}</p>}
                {e.receipts?.map((r, i) => <Receipt key={r.id ?? i} {...r} onOpen={onOpen} />)}
              </FrontMsg>
            );
          case 'choose':
            return (
              <FrontMsg key={e.key}>
                <p>{e.question}</p>
                <div className="cz-hub-opts">
                  {e.candidates.map((c) => (
                    <button key={c.id} type="button" className="cz-hub-opt" disabled={!onPick} onClick={() => onPick?.(e.key, c.id)}>
                      <span className="cz-hub-opt__id">#{c.id}</span> {c.title}
                    </button>
                  ))}
                  <button type="button" className="cz-hub-opt cz-hub-opt--ghost" disabled={!onPick} onClick={() => onPick?.(e.key, null)}>
                    都不是，新开一件
                  </button>
                </div>
              </FrontMsg>
            );
          case 'match':
            return <MatchPanel key={e.key} entry={e} items={items} workspaces={workspaces} rate={countdownRate} onAction={onAction} />;
          case 'intent':
            return <IntentPanel key={e.key} entry={e} item={items.find((i) => i.id === e.itemId)} rate={countdownRate} onAction={onAction} />;
          case 'decide':
            return <DecidePanel key={e.key} entry={e} item={items.find((i) => i.id === e.itemId)} onAction={onAction} />;
          case 'deliver':
            return <DeliverPanel key={e.key} entry={e} item={items.find((i) => i.id === e.itemId)} onOpen={onOpen} onAction={onAction} />;
          case 'notice': {
            const body = <><Icon name={NOTICE_ICON[e.tone]} size={13} /><span>{e.text}</span></>;
            const id = e.itemId;
            return id == null
              ? <div key={e.key} className={`cz-hub-notice is-${e.tone}`}>{body}</div>
              : <button key={e.key} type="button" className={`cz-hub-notice is-${e.tone}`} onClick={() => onOpen(id)}>{body}<Icon name="chevron-right" size={13} /></button>;
          }
          case 'result': {
            const it = items.find((i) => i.id === e.itemId);
            return it ? <ResultCard key={e.key} item={it} onOpen={onOpen} onReply={onReply} /> : null;
          }
        }
      })}
      <div ref={end} />
    </div>
  );
}
