// 任务抽屉：任务列表 ↔ 任务详情。多会话任务（item.task）用 TaskDetailPanel，面板加宽。Esc / 点遮罩关闭，窄屏（<600）占满宽。
// 详情由程序按事项 ID 读表字段化渲染（不进模型上下文）；过程明细默认收起。
import { useEffect, useState } from 'react';
import { Icon } from '../icons/Icon';
import { Badge, Button, GhostButton, IconButton, MeterBar, StatusDot } from '../kit';
import { ReplyBox } from './ReplyBox';
import { TaskDetailPanel } from './TaskDetailPanel';
import { STATE_LABEL, dotProps, itemCounts, sortItems, type HubItem, type ItemState, type TaskTab } from './types';

function ItemRow({ it, onOpen, onPickReply }: { it: HubItem; onOpen: (id: number) => void; onPickReply?: (id: number) => void }) {
  return (
    <div className={`cz-hub-row is-${it.state}`}>
      <button type="button" className="cz-hub-row__main" onClick={() => onOpen(it.id)}>
        <StatusDot {...dotProps(it.state)} className={it.state === 'attention' ? 'cz-hub-breath' : ''} />
        <span className="cz-hub-row__text">
          <span className="cz-hub-row__title">
            <span className="cz-hub-row__id">#{it.id}</span>
            {it.title}
          </span>
          <span className="cz-hub-row__meta">{it.project ?? it.machine} · {it.meta}</span>
        </span>
      </button>
      {onPickReply && (
        <IconButton aria-label={`回复 #${it.id}`} size="sm" onClick={() => onPickReply(it.id)}>
          <Icon name="reply" size={13} />
        </IconButton>
      )}
    </div>
  );
}

function ItemsList({ items, onOpen, onPickReply }: { items: readonly HubItem[]; onOpen: (id: number) => void; onPickReply?: (id: number) => void }) {
  if (!items.length) {
    return (
      <div className="cz-hub-items">
        <div className="cz-hub-empty">
          <p className="cz-hub-empty__title">还没有任务</p>
          <p className="cz-hub-empty__text">交代给管家的事会在这里列出进度和结果。</p>
        </div>
      </div>
    );
  }
  const c = itemCounts(items);
  const total = items.length;
  const projects = new Set(items.map((i) => i.project).filter(Boolean)).size;
  const machines = new Set(items.map((i) => i.machine)).size;
  const sorted = sortItems(items);
  const groups: { label: string; states: ItemState[] }[] = [
    { label: '等你回复', states: ['attention', 'failed'] },
    { label: '进行中', states: ['running'] },
    { label: '最近完成', states: ['done'] },
  ];
  return (
    <div className="cz-hub-items">
      <div className="cz-hub-items__hero">
        <div className="cz-hub-items__num">
          <b>{c.attention + c.failed}</b>
          <span>件等你</span>
        </div>
        <div className="cz-hub-items__sub">进行中 {c.running} · 已完成 {c.done} · {projects ? `${projects} 个项目` : `${machines} 台机器`}</div>
        <MeterBar
          className="cz-hub-items__meter"
          ariaLabel="任务占比"
          segments={[
            { key: 'a', pct: ((c.attention + c.failed) / total) * 100, color: 'var(--dot-attention)', title: '等你回复' },
            { key: 'r', pct: (c.running / total) * 100, color: 'var(--dot-running)', title: '进行中' },
            { key: 'd', pct: (c.done / total) * 100, color: 'var(--text-3)', title: '完成' },
          ]}
        />
      </div>
      {groups.map((g) => {
        const list = sorted.filter((i) => g.states.includes(i.state));
        if (!list.length) return null;
        return (
          <section key={g.label} className="cz-hub-group">
            <div className="cz-hub-group__label">
              {g.label}
              <span>{list.length}</span>
            </div>
            {list.map((it) => (
              <ItemRow key={it.id} it={it} onOpen={onOpen} onPickReply={onPickReply} />
            ))}
          </section>
        );
      })}
    </div>
  );
}

function ItemDetail({ it, onBack, onReply, onOpenSession }: {
  it: HubItem;
  onBack: () => void;
  onReply?: (itemId: number, text: string) => void;
  onOpenSession?: (itemId: number) => void;
}) {
  const [more, setMore] = useState(false);
  const [replying, setReplying] = useState(false);
  const r = it.report ?? {};
  const files = r.files ?? [];
  const hasMore = files.length > 0 || !!r.process;
  const send = (text: string) => {
    if (!onReply) return;
    onReply(it.id, text);
    setReplying(false);
  };
  const rows: { label: string; cls?: string; value?: string; mono?: boolean }[] = [
    { label: '结论', value: r.conclusion },
    { label: '需要你决定', cls: 'is-accent', value: r.decision?.q },
    { label: '和要求不一致', cls: 'is-warn', value: r.deviation },
    { label: '风险', cls: 'is-warn', value: r.risk },
    { label: '已执行的外部动作', value: r.actions },
    { label: '验证', value: r.verify, mono: true },
    { label: '注入的历史', value: r.history },
  ];
  const shown = rows.filter((x) => x.value);
  return (
    <div className="cz-hub-detail">
      <div className="cz-hub-detail__head">
        <IconButton aria-label="返回任务列表" size="sm" onClick={onBack}>
          <Icon name="chevron-left" size={15} />
        </IconButton>
        <div className="cz-hub-detail__titles">
          <span className="cz-hub-detail__id">#{it.id}{it.parent ? ` · 属于「${it.parent}」` : ''}</span>
          <span className="cz-hub-detail__title">{it.title}</span>
        </div>
      </div>
      <div className="cz-hub-detail__chips">
        <Badge><StatusDot {...dotProps(it.state)} />{STATE_LABEL[it.state]}</Badge>
        <Badge><Icon name="collab-pc" size={12} />{it.machine}</Badge>
        {it.agent && <Badge>{it.agent}</Badge>}
        {it.elapsed && <Badge>{it.elapsed}</Badge>}
      </div>

      {shown.length > 0 ? (
        <dl className="cz-hub-report">
          {shown.map((x) => (
            <div key={x.label} className="cz-hub-report__row">
              <dt className={x.cls}>{x.label}</dt>
              <dd className={x.mono ? 'cz-hub-mono' : undefined}>{x.value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="cz-hub-empty__text">{it.meta}</p>
      )}

      {hasMore && (
        <>
          <button type="button" className="cz-hub-more" onClick={() => setMore((v) => !v)} aria-expanded={more}>
            <Icon name={more ? 'chevron-down' : 'chevron-right'} size={13} />
            过程与改动明细
            <span>{[files.length ? `${files.length} 个文件` : '', r.process ?? ''].filter(Boolean).join(' · ')}</span>
          </button>
          {more && files.length > 0 && (
            <ul className="cz-hub-files">
              {files.map((f) => (
                <li key={f.path}>{f.path}{f.diff && <span>{f.diff}</span>}</li>
              ))}
            </ul>
          )}
        </>
      )}

      {replying && <ReplyBox id={it.id} label={`回复 #${it.id}`} placeholder="重做、补充要求或提问，直接发给这件事的执行方" onSend={send} />}

      <div className="cz-hub-detail__foot">
        <GhostButton disabled={!onOpenSession} onClick={() => onOpenSession?.(it.id)}><Icon name="open" size={13} /> 在工作台打开会话</GhostButton>
        <span className="cz-hub-grow" />
        <Button size="sm" disabled={!onReply} onClick={() => setReplying((v) => !v)}>回复这件事</Button>
      </div>
    </div>
  );
}

export interface ItemsDrawerProps {
  items: readonly HubItem[];
  onReply?: (itemId: number, text: string) => void;
  onOpenSession?: (itemId: number) => void;
  /** 'list' 显示列表，数字显示该事项详情 */
  view: 'list' | number;
  onView: (v: 'list' | number) => void;
  onClose: () => void;
  /** 选中「回复」：关抽屉，把输入框的发送目标切到这个任务 */
  onPickReply?: (itemId: number) => void;
  tabRequest?: { tab?: TaskTab; seq: number };
}

export function ItemsDrawer({ items, view, onView, onClose, onReply, onOpenSession, onPickReply, tabRequest }: ItemsDrawerProps) {
  const detail = typeof view === 'number' ? items.find((i) => i.id === view) : undefined;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  return (
    <>
      <div className="cz-hub-scrim" onClick={onClose} aria-hidden="true" />
      <aside className={`cz-hub-drawer${detail?.task ? ' is-wide' : ''}`} role="dialog" aria-label="任务">
        {detail?.task ? (
          <TaskDetailPanel
            key={detail.id}
            item={{ ...detail, task: detail.task }}
            tabRequest={tabRequest}
            onBack={() => onView('list')}
            onReply={onPickReply && (() => onPickReply(detail.id))}
            onOpenSession={onOpenSession}
          />
        ) : detail ? (
          <ItemDetail key={detail.id} it={detail} onBack={() => onView('list')} onReply={onReply} onOpenSession={onOpenSession} />
        ) : (
          <ItemsList items={items} onOpen={(id) => onView(id)} onPickReply={onPickReply} />
        )}
      </aside>
    </>
  );
}
