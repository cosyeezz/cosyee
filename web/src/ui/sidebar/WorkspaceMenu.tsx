// 工作空间选择器：显示在新会话输入框的左下角，向上展开。每行一个文件夹图标，当前行高亮；
// 悬停出现 复制路径 / 打开文件夹 / 置于顶部 / 从列表移除。
// 「从列表移除」只改 Cosyee 自己的最近列表，不会动磁盘上的文件。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Workspace } from '@cosyee/shared';
import { copyText } from '../../core/browser';
import { Icon } from '../icons/Icon';
import { ActionButton, ConfirmActionButton } from './ActionButtons';
import { samePath } from './sidebarUtil';
import { useDismiss } from './useDismiss';
import './Sidebar.css'; // 菜单行 / 操作按钮的样式与侧栏共用

export interface WorkspaceMenuProps {
  workspaces: Workspace[];
  currentWorkspace: string | null;
  onSelectWorkspace: (path: string) => void;
  onOpenFolder: () => void;
  onMoveToTop: (path: string) => void;
  onRemove: (path: string) => void;
  /** 打开工作空间文件夹；远程连接时不传，菜单里不显示这一项 */
  onReveal?: (path: string) => void;
}


export function WorkspaceMenu(props: WorkspaceMenuProps) {
  const { workspaces, currentWorkspace } = props;
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, wrapRef, close);

  const current = workspaces.find((w) => samePath(w.path, currentWorkspace)) ?? null;

  return (
    <div className="cz-sidebar__ws" ref={wrapRef}>
      <button
        type="button"
        className={`cz-sidebar__ws-btn${open ? ' is-open' : ''}`}
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="true"
        aria-expanded={open}
        title={current?.path}
      >
        <Icon name="folder" size={16} />
        <span className="cz-sidebar__ws-name">{current?.name ?? '选择工作空间'}</span>
        <Icon name={open ? 'chevron-up' : 'chevron-down'} size={14} />
      </button>

      {open && (
        <div className="cz-sidebar__menu cz-sidebar__menu--above" role="group" aria-label="工作空间">
          <WorkspaceMenuBody {...props} onDone={close} />
        </div>
      )}
    </div>
  );
}

/** 工作空间列表 + 「打开文件夹…」：WorkspaceMenu 和手机端合并选择器（DraftSetupPicker）共用；选中或打开文件夹后调 onDone */
export function WorkspaceMenuBody({
  workspaces,
  currentWorkspace,
  onSelectWorkspace,
  onOpenFolder,
  onMoveToTop,
  onRemove,
  onReveal,
  onDone,
  openFolderRow = true,
}: WorkspaceMenuProps & { onDone: () => void; /** false：不渲染底部「打开文件夹…」行（调用方自己放入口） */ openFolderRow?: boolean }) {
  /** 刚复制过路径的那一行（图标短暂变成对勾） */
  const [copied, setCopied] = useState<string | null>(null);
  const copyTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copyTimer.current), []);

  const copy = (path: string) => {
    void copyText(path).then((ok) => {
      if (!ok) return;
      setCopied(path);
      window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(null), 1200);
    });
  };

  return (
    <>
      <div className="cz-sidebar__menu-list">
        {workspaces.map((w) => {
          const active = samePath(w.path, currentWorkspace);
          return (
            <div key={w.path} className={`cz-sidebar__menu-item${active ? ' is-active' : ''}`}>
              <button
                type="button"
                className="cz-sidebar__menu-main"
                title={w.path}
                aria-current={active ? 'true' : undefined}
                onClick={() => {
                  onDone();
                  if (!active) onSelectWorkspace(w.path);
                }}
              >
                <span className="cz-sidebar__menu-icon">
                  <Icon name="folder" size={16} />
                </span>
                <span className="cz-sidebar__menu-text">
                  <span className="cz-sidebar__menu-name">{w.name}</span>
                  <span className="cz-sidebar__menu-path">{w.path}</span>
                </span>
              </button>
              <div className="cz-sidebar__actions">
                <ActionButton
                  icon={copied === w.path ? 'check' : 'copy'}
                  label={copied === w.path ? '已复制' : '复制路径'}
                  onClick={() => copy(w.path)}
                />
                {onReveal && <ActionButton icon="folder-reveal" label="打开工作空间文件夹" onClick={() => onReveal(w.path)} />}
                <ActionButton icon="bookmark" label="置于顶部" onClick={() => onMoveToTop(w.path)} />
                <ConfirmActionButton
                  icon="trash"
                  label="从列表中移除"
                  confirmText="从列表中移除此工作空间？"
                  note="只是不再显示在这里，不会删除磁盘上的任何文件"
                  confirmLabel="移除"
                  onConfirm={() => onRemove(w.path)}
                />
              </div>
            </div>
          );
        })}
      </div>
      {openFolderRow && (
        <>
          <div className="cz-sidebar__menu-sep" />
          <div className="cz-sidebar__menu-item">
            <button
              type="button"
              className="cz-sidebar__menu-main"
              onClick={() => {
                onDone();
                onOpenFolder();
              }}
            >
              <span className="cz-sidebar__menu-icon">
                <Icon name="folder-open" size={16} />
              </span>
              <span className="cz-sidebar__menu-text">
                <span className="cz-sidebar__menu-name">打开文件夹…</span>
              </span>
            </button>
          </div>
        </>
      )}
    </>
  );
}
