// 管家会话流：你的话、前台回复（含派活回执）、歧义候选、结果卡片。只按 props 渲染。
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Receipt } from './Receipt';
import { ResultCard } from './ResultCard';
import type { FlowEntry, HubItem } from './types';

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
}

export function HubFlow({ flow, items, onOpen, onReply, onPick }: HubFlowProps) {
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
