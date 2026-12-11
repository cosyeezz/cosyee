// 「已删除」区：默认折叠，在账户栏正上方。展开后有自己的搜索行和一个有最大高度的滚动列表。
// 软删除只是从列表隐藏；这里可以恢复，或「永久删除」（真正删除会话记录文件，不可撤销）。
// 标题行悬停出现两个批量操作：全部恢复 / 全部永久删除。作用于当前显示的那些——搜索时只是匹配的，
// 收起时清空搜索词，所以收起状态下就是全部。
import { Fragment, useMemo, useState } from 'react';
import type { DeletedSession, Workspace } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { ActionButton, ConfirmActionButton, OriginToggle } from './ActionButtons';
import { SearchRow } from './SearchRow';
import { useSessionCard, useSessionCardTarget, type SessionCardTarget } from './SessionCard';
import { displayTitle, filterByTitle, nestOrigins, originChains, relatedCount, relatedDeleteText, workspaceName } from './sidebarUtil';

export interface DeletedSectionProps {
  deleted: DeletedSession[];
  workspaces: Workspace[];
  onRestore: (id: string) => void;
  onPurge: (id: string) => void;
  onRestoreMany: (ids: string[]) => void;
  onPurgeMany: (ids: string[]) => void;
}

export function DeletedSection({ deleted, workspaces, onRestore, onPurge, onRestoreMany, onPurgeMany }: DeletedSectionProps) {
  // 展开状态只在内存里，刷新后回到折叠
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const shown = filterByTitle(deleted, query);
  const ids = shown.map((d) => d.id);
  const filtered = query.trim() !== '';
  const [expanded, setExpanded] = useState<string[]>([]);
  const chain = useMemo(() => originChains(deleted, { ignoreRunning: true }), [deleted]);
  const rows = filtered ? shown.map((session) => ({ session, origins: [] })) : nestOrigins(deleted, { ignoreRunning: true });
  const related = filtered ? relatedCount(shown, chain) : 0;

  const toggle = () => {
    if (open) setQuery('');
    setOpen(!open);
  };

  return (
    <div className="cz-sidebar__deleted">
      <div className={`cz-sidebar__deleted-bar${ids.length > 0 ? ' has-actions' : ''}`}>
        <button type="button" className="cz-sidebar__deleted-head" onClick={toggle} aria-expanded={open}>
          <Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} />
          <span>已删除 ({deleted.length})</span>
        </button>
        {ids.length > 0 && (
          <div className="cz-sidebar__actions">
            <ConfirmActionButton
              icon="restore"
              label={filtered ? '恢复匹配的会话' : '全部恢复'}
              confirmText={filtered ? `恢复匹配的 ${ids.length} 个会话？` : `恢复全部 ${ids.length} 个会话？`}
              note="会回到各自工作空间的列表里"
              confirmLabel="全部恢复"
              safe
              requireConfirm
              onConfirm={() => onRestoreMany(ids)}
            />
            <ConfirmActionButton
              icon="trash"
              label={filtered ? '永久删除匹配的会话' : '全部永久删除'}
              confirmText={filtered ? `永久删除匹配的 ${ids.length} 个会话？` : `永久删除全部 ${ids.length} 个会话？`}
              note={purgeNote(related)}
              confirmLabel={`永久删除 ${ids.length} 个会话`}
              requireConfirm
              card
              onConfirm={() => onPurgeMany(ids)}
            />
          </div>
        )}
      </div>

      {open && (
        <div className="cz-sidebar__deleted-body">
          <SearchRow value={query} onChange={setQuery} ariaLabel="搜索已删除的会话" />
          <div className="cz-sidebar__deleted-list" role="list">
            {deleted.length === 0 ? (
              <div className="cz-sidebar__empty">没有已删除的会话</div>
            ) : shown.length === 0 ? (
              <div className="cz-sidebar__empty">没有匹配的会话</div>
            ) : (
              rows.map(({ session, origins }) => {
                const expandedHere = expanded.includes(session.id);
                const row = (item: DeletedSession, nested = false) => (
                  <DeletedRow
                    key={item.id}
                    item={item}
                    ws={workspaceName(item.cwd, workspaces)}
                    onRestore={onRestore}
                    onPurge={onPurge}
                    nested={nested}
                    related={chain(item).length}
                    originCount={nested ? 0 : origins.length}
                    expanded={expandedHere}
                    onToggle={() => setExpanded((ids) => expandedHere ? ids.filter((id) => id !== session.id) : [...ids, session.id])}
                  />
                );
                return (
                  <Fragment key={session.id}>
                    {row(session)}
                    {expandedHere && origins.length > 0 && (
                      <div className="cz-sidebar__origins" role="list" aria-label={`${displayTitle(session.title)} 的原会话`}>
                        {origins.map((item) => row(item, true))}
                      </div>
                    )}
                  </Fragment>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function purgeNote(related: number) {
  return (related ? relatedDeleteText(related) + '。' : '') + '会话记录将被彻底删除，无法恢复。';
}

function DeletedRow({
  item: d,
  ws,
  onRestore,
  onPurge,
  nested,
  related,
  originCount,
  expanded,
  onToggle,
}: {
  item: DeletedSession;
  ws: string;
  onRestore: (id: string) => void;
  onPurge: (id: string) => void;
  nested: boolean;
  related: number;
  originCount: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  const card = useSessionCard();
  const target = useMemo<SessionCardTarget>(() => ({
    kind: 'deleted',
    id: d.id,
    cwd: d.cwd,
    title: d.title,
    lastActiveAt: d.deletedAt,
    dot: null,
    pinned: null,
    workspaceLabel: ws,
  }), [d.id, d.cwd, d.title, d.deletedAt, ws]);
  const cardProps = useSessionCardTarget(target);

  return (
    <div role="listitem" className={`cz-sidebar__row has-sub is-deleted${originCount ? ' has-origins' : ''}${nested ? ' is-nested' : ''}`}>
      <div className="cz-sidebar__row-main cz-sidebar__row-main--static" tabIndex={0} {...cardProps}>
        <span className="cz-sidebar__row-body">
          <span className="cz-sidebar__row-head">
            <span className="cz-sidebar__row-title">{displayTitle(d.title)}</span>
          </span>
          <span className="cz-sidebar__row-sub">{ws}</span>
        </span>
      </div>
      {/* 移过操作按钮是去卡片的必经之路，只在按下时关卡片 */}
      <div className="cz-sidebar__actions" onPointerDown={() => card?.closeNow()}>
        {originCount > 0 && <OriginToggle count={originCount} open={expanded} onToggle={onToggle} />}
        <ActionButton icon="restore" label="恢复" onClick={() => onRestore(d.id)} />
        <ConfirmActionButton
          icon="trash"
          label="永久删除"
          confirmText="永久删除此会话？"
          note={purgeNote(related)}
          requireConfirm
          confirmLabel="永久删除"
          onConfirm={() => onPurge(d.id)}
        />
      </div>
    </div>
  );
}
