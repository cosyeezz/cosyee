// 任务抽屉：任务列表 ↔ 任务详情。多会话任务（item.task）用 TaskDetailPanel，面板加宽。Esc / 点遮罩关闭，窄屏（<600）占满宽。
// 详情由程序按事项 ID 读表字段化渲染（不进模型上下文）；过程明细默认收起。
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { Icon } from '../icons/Icon';
import { Badge, Button, IconButton, MeterBar, StatusDot } from '../kit';
import { ReplyBox } from './ReplyBox';
import { TaskDetailPanel } from './TaskDetailPanel';
import { afterAccepted, canSupplement, STATE_LABEL, dotProps, itemCounts, sortItems, type HubItem, type HubSubmission, type ItemState, type TaskTab } from './types';

// 常驻于按身份分隔的 HubShell，关闭抽屉、切换详情或刷新快照不销毁草稿。
function useDrafts() {
  const [values, setValues] = useState(() => new Map<number, string>());
  const update = (id: number, text: string, accepted?: string) => setValues(prev => {
    if (accepted !== undefined && prev.get(id) !== accepted) return prev;
    const next = new Map(prev);
    if (text) next.set(id, text);
    else next.delete(id);
    return next;
  });
  return { values, update };
}
const DraftContext = createContext<ReturnType<typeof useDrafts> | null>(null);

export function DrawerDrafts({ children }: { children: ReactNode }) {
  const drafts = useDrafts();
  return <DraftContext.Provider value={drafts}>{children}</DraftContext.Provider>;
}

function DrawerReply({ id, onReply, migrated, error }: {
  id: number;
  onReply?: ItemsDrawerProps['onReply'];
  migrated?: boolean;
  error?: string;
}) {
  const drafts = useContext(DraftContext);
  const value = drafts?.values.get(id);
  // 空串不入草稿表；仅在当前 task 编辑会话内区分手动清空和受理清空。
  const [editingEmpty, setEditingEmpty] = useState(false);
  if (migrated && !value && !editingEmpty) return null;
  const box = <ReplyBox id={id} label={`回复 #${id}`} placeholder="重做、补充要求或提问，直接发给这件事的执行方"
    value={value} onDraft={drafts ? (text, accepted) => {
      if (migrated) setEditingEmpty(text === '' && accepted === undefined);
      drafts.update(id, text, accepted);
    } : undefined}
    onSend={onReply && (text => onReply(id, text))} />;
  if (!migrated) return box;
  return <div>
    {error && <div role="alert" className="cz-hub-notice is-warn">{error}</div>}
    {box}
  </div>;
}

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

function ItemsList({ live, items, onOpen, onPickReply }: { live?: boolean; items: readonly HubItem[]; onOpen: (id: number) => void; onPickReply?: (id: number) => void }) {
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
              <ItemRow key={it.id} it={it} onOpen={onOpen} onPickReply={!live || canSupplement(it) ? onPickReply : undefined} />
            ))}
          </section>
        );
      })}
    </div>
  );
}

function ItemDetail({ it, onBack, onReply, error }: {
  error?: string;
  it: HubItem;
  onBack: () => void;
  onReply?: (itemId: number, text: string) => HubSubmission;
}) {
  const [more, setMore] = useState(false);
  const drafts = useContext(DraftContext);
  const [replying, setReplying] = useState(() => !!drafts?.values.has(it.id));
  const r = it.report ?? {};
  const files = r.files ?? [];
  const hasMore = files.length > 0 || !!r.process;
  const send = (id: number, text: string) => {
    if (!onReply) return Promise.resolve(false);
    return afterAccepted(onReply(id, text), () => setReplying(false));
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

      {replying && error && <div role="alert" className="cz-hub-notice is-warn">{error}</div>}
      {replying && <DrawerReply id={it.id} onReply={onReply && send} />}

      <div className="cz-hub-detail__foot">
        <span className="cz-hub-grow" />
        <Button size="sm" disabled={!onReply} onClick={() => setReplying((v) => !v)}>回复这件事</Button>
      </div>
    </div>
  );
}

export interface ItemsDrawerProps {
  suspended?: boolean;
  live?: boolean;
  items: readonly HubItem[];
  error?: string;
  onReply?: (itemId: number, text: string) => HubSubmission;
  /** 'list' 显示列表，数字显示该事项详情 */
  view: 'list' | number;
  onView: (v: 'list' | number) => void;
  onClose: () => void;
  /** 选中「回复」：关抽屉，把输入框的发送目标切到这个任务 */
  onPickReply?: (itemId: number) => void;
  tabRequest?: { tab?: TaskTab; seq: number };
}

export function ItemsDrawer({ suspended, live, items, error, view, onView, onClose, onReply, onPickReply, tabRequest }: ItemsDrawerProps) {
  const detail = typeof view === 'number' ? items.find((i) => i.id === view) : undefined;
  const replyable = detail && (!live || canSupplement(detail));
  const drafts = useContext(DraftContext);
  const draft = typeof view === 'number' && drafts?.values.get(view);
  useEffect(() => {
    if (suspended) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose, suspended]);
  return (
    <>
      <div className="cz-hub-scrim" onClick={onClose} aria-hidden="true" />
      <aside className={`cz-hub-drawer${detail?.task ? ' is-wide' : ''}`} role="dialog" aria-label="任务">
        {live && typeof view === 'number' && !detail ? (
          <div className="cz-hub-detail">
            <Button size="sm" onClick={() => onView('list')}>返回任务列表</Button>
            <div role="alert" className="cz-hub-notice is-warn">任务 #{view} 暂不可用，无法回复。</div>
            {draft && <DrawerReply id={view} />}
          </div>
        ) : detail?.task ? (
          <>
          <DrawerReply key={`reply-${detail.id}`} id={detail.id} migrated error={error} onReply={replyable ? onReply : undefined} />
          <TaskDetailPanel
            key={detail.id}
            item={{ ...detail, task: detail.task }}
            tabRequest={tabRequest}
            onBack={() => onView('list')}
            onReply={replyable && onPickReply ? () => onPickReply(detail.id) : undefined}
          />
          </>
        ) : detail ? (
          <ItemDetail error={error} key={detail.id} it={detail} onBack={() => onView('list')} onReply={replyable ? onReply : undefined} />
        ) : (
          <ItemsList live={live} items={items} onOpen={(id) => onView(id)} onPickReply={onPickReply} />
        )}
      </aside>
    </>
  );
}
