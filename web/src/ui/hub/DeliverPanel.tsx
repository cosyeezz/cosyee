// 交付卡：合并 / 合并并提交（推送到远程）/ 继续修改 / 放弃；不倒计时，放弃要再确认一次。
import { useState } from 'react';
import { Button, GhostButton } from '../kit';
import { PanelFrame } from './PanelFrame';
import { ReplyBox } from './ReplyBox';
import type { DeliverEntry, DeliverOp, HubAction, HubItem, HubSubmission } from './types';

export interface DeliverPanelProps {
  entry: DeliverEntry;
  item?: HubItem;
  onOpen: (id: number) => void;
  allowPush?: boolean;
  onAction?: (a: HubAction) => HubSubmission;
}

function Lines({ label, warn, items }: { label: string; warn?: boolean; items: string[] }) {
  if (!items.length) return null;
  return (
    <div className="cz-hub-field">
      <span className={`cz-hub-field__label${warn ? ' cz-hub-field__label--warn' : ''}`}>{label}</span>
      <ul className="cz-hub-points">{items.map((t) => <li key={t}>{t}</li>)}</ul>
    </div>
  );
}

export function DeliverPanel({ allowPush, entry, item, onOpen, onAction }: DeliverPanelProps) {
  const [mode, setMode] = useState<'none' | 'revise' | 'abandon'>('none');
  if (entry.settled) return <PanelFrame label="交付" settled={entry.settled} />;
  const mergeBlocked = entry.mergeAvailable === false;
  const act = (op: DeliverOp, text?: string) => onAction?.({ type: 'deliver', key: entry.key, op, text });
  return (
    <PanelFrame
      label="可以交付了"
      waiting
      itemId={entry.itemId}
      title={item?.title}
      aside={item?.project}
      footer={
        mode === 'abandon' ? (
          <>
            <span className="cz-hub-panel__hint">放弃后不再合并，代码留在分支上。</span>
            <span className="cz-hub-grow" />
            <GhostButton onClick={() => setMode('none')}>不放弃</GhostButton>
            <Button size="sm" variant="danger" disabled={!onAction} onClick={() => act('abandon')}>确认放弃</Button>
          </>
        ) : (
          <>
            <GhostButton onClick={() => setMode('abandon')} disabled={!onAction}>放弃</GhostButton>
            <GhostButton onClick={() => setMode(mode === 'revise' ? 'none' : 'revise')} aria-expanded={mode === 'revise'} disabled={!onAction}>继续修改</GhostButton>
            <span className="cz-hub-grow" />
            <Button size="sm" variant={allowPush ? undefined : 'primary'} onClick={() => act('merge')} disabled={mergeBlocked || !onAction || mode === 'revise'}>合并</Button>
            {allowPush && <Button size="sm" variant="primary" onClick={() => act('merge-push')} disabled={mergeBlocked || !onAction}>合并并提交</Button>}
          </>
        )
      }
    >
      <p className="cz-hub-result__concl">{entry.summary}</p>
      <Lines label="没有验证的" warn items={entry.unverified} />
      <Lines label="替你做的选择" items={entry.choices} />
      {mergeBlocked && <p className="cz-hub-panel__hint">未接入合并器，暂不能合并。</p>}
      {allowPush && !mergeBlocked && <Lines label="选「合并并提交」会一起推送" items={entry.alsoPushed} />}
      <button type="button" className="cz-hub-textlink" onClick={() => onOpen(entry.itemId)}>看改了什么</button>
      {mode === 'revise' && <ReplyBox id={entry.itemId} label="继续修改" placeholder="还要改什么" onSend={onAction && ((t) => act('revise', t))} />}
    </PanelFrame>
  );
}
