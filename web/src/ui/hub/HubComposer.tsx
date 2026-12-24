// 管家输入框：磨砂胶囊。左下角选「发给谁」：自动匹配 / 回复某个任务 / 在某个工作空间新建。
// onSend 不传时（前台未接入）不可发送，也不显示发送目标。
import { useEffect, useRef, useState } from 'react';
import { Icon } from '../icons/Icon';
import { IconButton, Popover, PopoverContent, PopoverTrigger, StatusDot } from '../kit';
import { dotProps, sortItems, type HubItem, type SendTarget, type Workspace } from './types';

const AUTO: SendTarget = { kind: 'auto' };

export interface HubComposerProps {
  onSend?: (text: string, target: SendTarget) => void;
  target?: SendTarget;
  onTarget?: (t: SendTarget) => void;
  items?: readonly HubItem[];
  workspaces?: readonly Workspace[];
  onManageWorkspaces?: () => void;
}

function TargetPicker({ target, items, workspaces, onTarget, onManageWorkspaces }: Required<Pick<HubComposerProps, 'target' | 'items' | 'workspaces' | 'onTarget'>> & Pick<HubComposerProps, 'onManageWorkspaces'>) {
  const [open, setOpen] = useState(false);
  const pick = (t: SendTarget) => { onTarget(t); setOpen(false); };
  const task = target.kind === 'task' ? items.find((i) => i.id === target.itemId) : undefined;
  const ws = target.kind === 'new' ? workspaces.find((w) => w.id === target.workspaceId) : undefined;
  const usable = workspaces.filter((w) => !w.disabled);
  return (
    <div className="cz-hub-target">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button type="button" className={`cz-hub-target__pick${target.kind === 'auto' ? '' : ' is-set'}`} aria-label="发给谁">
            <Icon name={task ? 'reply' : ws ? 'plus' : 'funnel'} size={13} />
            <span>{task ? `回复 #${task.id} ${task.title}` : ws ? `新建任务 · ${ws.name}` : '自动匹配'}</span>
            <Icon name="chevron-down" size={12} />
          </button>
        </PopoverTrigger>
        <PopoverContent className="cz-hub-pick" side="top" align="start" sideOffset={8}>
          <button type="button" className="cz-hub-pick__row" aria-pressed={target.kind === 'auto'} onClick={() => pick(AUTO)}>
            <Icon name="funnel" size={13} />
            <span className="cz-hub-pick__name">自动匹配</span>
            <span className="cz-hub-pick__meta">判断该交给哪个任务</span>
          </button>
          {items.length > 0 && <div className="cz-hub-group__label">回复任务</div>}
          {sortItems(items).slice(0, 6).map((i) => (
            <button key={i.id} type="button" className="cz-hub-pick__row" aria-pressed={i.id === task?.id} onClick={() => pick({ kind: 'task', itemId: i.id })}>
              <StatusDot {...dotProps(i.state)} />
              <span className="cz-hub-pick__name">#{i.id} {i.title}</span>
              <span className="cz-hub-pick__meta">{i.project ?? i.machine}</span>
            </button>
          ))}
          {usable.length > 0 && <div className="cz-hub-group__label">新建任务</div>}
          {usable.map((w) => (
            <button key={w.id} type="button" className="cz-hub-pick__row" aria-pressed={w.id === ws?.id} onClick={() => pick({ kind: 'new', workspaceId: w.id })}>
              <Icon name="folder" size={13} />
              <span className="cz-hub-pick__name">{w.name}</span>
              <span className="cz-hub-pick__meta">{w.description}</span>
            </button>
          ))}
          {onManageWorkspaces && (
            <button type="button" className="cz-hub-pick__row is-manage" onClick={() => { setOpen(false); onManageWorkspaces(); }}>
              <Icon name="settings" size={13} />
              <span className="cz-hub-pick__name">管理工作空间</span>
            </button>
          )}
        </PopoverContent>
      </Popover>
      {target.kind !== 'auto' && (
        <IconButton aria-label="改回自动匹配" size="sm" onClick={() => onTarget(AUTO)}><Icon name="close" size={12} /></IconButton>
      )}
    </div>
  );
}

export function HubComposer({ onSend, target = AUTO, onTarget, items = [], workspaces = [], onManageWorkspaces }: HubComposerProps) {
  const [text, setText] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const ready = !!onSend;
  const send = () => {
    const t = text.trim();
    if (!t || !onSend) return;
    onSend(t, target);
    setText('');
  };
  // 从列表点「回复」、从弹层选好目标后，直接可以打字
  const auto = target.kind === 'auto';
  useEffect(() => {
    if (!auto) input.current?.focus({ preventScroll: true });
  }, [auto, target]);
  const placeholder = !ready ? '管家尚未接入' : target.kind === 'task' ? '直接回复这个任务…' : target.kind === 'new' ? '要做什么…' : '交代一件事，或者接着说…';
  return (
    <div className="cz-hub-composer">
      <textarea
        ref={input}
        className="cz-hub-composer__input"
        rows={1}
        value={text}
        placeholder={placeholder}
        aria-label="交代一件事"
        disabled={!ready}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            send();
          }
        }}
      />
      <div className="cz-hub-composer__bar">
        {ready && onTarget && (
          <TargetPicker target={target} items={items} workspaces={workspaces} onTarget={onTarget} onManageWorkspaces={onManageWorkspaces} />
        )}
        <span className="cz-hub-grow" />
        <IconButton aria-label="发送" size="md" variant="neutral" className="cz-hub-send" onClick={send} disabled={!ready || !text.trim()}>
          <Icon name="arrow-up" size={15} />
        </IconButton>
      </div>
    </div>
  );
}
