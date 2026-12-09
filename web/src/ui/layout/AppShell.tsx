// 三栏外壳：左侧栏 / 中间（顶部标题 + 主区）/ 右侧上下文。纯布局，不含业务。
// 窄屏（narrow）时两侧栏不占位置，改为盖在会话上的浮层抽屉，点遮罩关闭。
import { useRef, type ReactNode } from 'react';
import { Icon } from '../icons/Icon';
import { useCssHeight } from './useCssHeight';
import './AppShell.css';

export interface AppShellProps {
  sidebar: ReactNode;
  header: ReactNode;
  main: ReactNode;
  context: ReactNode;
  sidebarCollapsed: boolean;
  /** 左侧标题栏整个不渲染（阶段对话：主界面隐藏左侧栏） */
  hideSidebar?: boolean;
  onToggleSidebar: () => void;
  /** 侧栏收起时顶部左侧的新建会话按钮（在展开按钮右边）；不传就不显示 */
  onNewSession?: () => void;
  /** 新建会话按钮置灰（自我优化阶段会话里不能新建） */
  newSessionDisabled?: boolean;
  /** 右侧上下文栏收起（收起按钮在面板里，展开按钮在顶部右侧） */
  contextCollapsed?: boolean;
  onToggleContext?: () => void;
  /** 顶栏右侧额外按钮（例如无客户端标题栏时的两步验证入口） */
  topActions?: ReactNode;
  /** 窄屏：两侧栏改为浮层抽屉（collapsed=false 表示抽屉打开） */
  narrow?: boolean;
  /** 窄屏下点遮罩：关掉打开的抽屉 */
  onDismiss?: () => void;
  /** 中间区底部停靠面板（如内置终端），不遮挡左右侧栏 */
  bottom?: ReactNode;
  /** 顶栏里 header 之前的槽（无客户端标题栏时放「工作台 | 管家」切换） */
  lead?: ReactNode;
}

export function AppShell({
  sidebar, header, main, context, sidebarCollapsed, hideSidebar = false, onToggleSidebar, onNewSession, newSessionDisabled = false, contextCollapsed = false, onToggleContext,
  topActions, narrow = false, onDismiss, bottom, lead,
}: AppShellProps) {
  const centerRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLDivElement>(null);
  // 顶栏浮在主区上面（磨砂玻璃），主区按 --top-h 让出位置
  useCssHeight(centerRef, topRef, '--top-h');
  // 整个可见高度（Android 壳里键盘弹起会跟着缩）：写在根上，抽屉和输入框里的弹层都按它限高，不钻出屏幕
  const shellRef = useRef<HTMLDivElement>(null);
  useCssHeight(shellRef, centerRef, '--center-h');
  const drawerOpen = narrow && (!sidebarCollapsed || !contextCollapsed);
  const cls = `cz-shell${narrow ? ' cz-shell--narrow' : ''}${sidebarCollapsed ? ' cz-shell--collapsed' : ''}${contextCollapsed ? ' cz-shell--ctx-collapsed' : ''}${lead ? ' cz-shell--lead' : ''}`;
  return (
    <div className={cls} ref={shellRef}>
      {/* 收起时宽度变 0 并隐藏内容（visibility 使其不可聚焦），内层保持固定宽度避免重排；hideSidebar 时整个不渲染 */}
      {!hideSidebar && (
        <aside className="cz-shell__sidebar" aria-hidden={sidebarCollapsed}>
          <div className="cz-shell__sidebar-inner">{sidebar}</div>
        </aside>
      )}

      <div className="cz-shell__center" ref={centerRef}>
        <div className="cz-shell__top" ref={topRef}>
          {sidebarCollapsed && !hideSidebar && (
            <div className="cz-shell__lead">
              <button
                type="button"
                className="cz-shell__expand"
                onClick={onToggleSidebar}
                title="展开侧栏"
                aria-label="展开侧栏"
              >
                <Icon name="sidebar-expand" size={18} />
              </button>
              {onNewSession && (
                <button
                  type="button"
                  className="cz-shell__expand"
                  onClick={onNewSession}
                  disabled={newSessionDisabled}
                  title={newSessionDisabled ? '自我优化会话里不能新建会话' : '新建会话'}
                  aria-label="新建会话"
                >
                  <Icon name="new-chat" size={18} />
                </button>
              )}
            </div>
          )}
          {lead && <div className="cz-shell__modesw">{lead}</div>}
          <div className="cz-shell__header">{header}</div>
          {(topActions || (contextCollapsed && onToggleContext)) && (
            <div className="cz-shell__trail">
              {topActions}
              {contextCollapsed && onToggleContext && (
                <button
                  type="button"
                  className="cz-shell__expand cz-shell__expand--right"
                  onClick={onToggleContext}
                  title="展开上下文栏"
                  aria-label="展开上下文栏"
                >
                  <Icon name="panel-expand" size={18} />
                </button>
              )}
            </div>
          )}
        </div>
        <div className="cz-shell__main">{main}</div>
        {bottom}
      </div>

      {narrow && (
        <div className={`cz-shell__scrim${drawerOpen ? ' is-on' : ''}`} onClick={onDismiss} aria-hidden="true" />
      )}

      {/* 同左侧栏：收起时宽度变 0 并隐藏，内层固定宽度 */}
      <aside className="cz-shell__context" aria-hidden={contextCollapsed}>
        <div className="cz-shell__context-inner">{context}</div>
      </aside>
    </div>
  );
}

