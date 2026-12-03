// 会话行：主按钮（状态点 + 标题 + 时间）+ 悬停时出现的「⋯」操作菜单（置顶、切换账号、删除），右键整行也能打开。
import { memo, useMemo, useRef, useState, type MouseEvent } from 'react';
import type { SessionSummary } from '@cosyee/shared';
import { ACTION_ICON_SIZE } from './ActionButtons';
import { Menu } from '../menus/Menu';
import { rowAccountText, sessionRowMenu, type RowAccountMenu } from './SessionRowMenu';
import { Icon } from '../icons/Icon';
import { formatLastActive } from './formatTime';
import { useSessionCard, useSessionCardTarget, type SessionCardTarget } from './SessionCard';
import { displayTitle } from './sidebarUtil';

export interface SessionRowProps {
  session: SessionSummary;
  active: boolean;
  now: number;
  /** 置顶区里显示所属工作空间名（小字、弱化）；列表里不传 */
  workspaceLabel?: string;
  onSelect: (id: string) => void;
  onTogglePin: (s: SessionSummary) => void;
  onDelete: (s: SessionSummary) => void;
  /** 「切换账号」子菜单与行上账号名；不传则没有 */
  account?: RowAccountMenu;
}

export const SessionRow = memo(function SessionRow({ session: s, active, now, workspaceLabel, onSelect, onTogglePin, onDelete, account }: SessionRowProps) {
  const running = s.dot === 'running';
  // 标题下方的小字：工作空间（置顶区）· 账号名（并行模式，或会话单独指定了账号 / 正在切换时）
  const sub = [workspaceLabel, rowAccountText(s, account)].filter(Boolean).join(' · ');
  const [menu, setMenu] = useState<{ at?: { x: number; y: number } } | null>(null);
  const [armDelete, setArmDelete] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const openMenu = (at?: { x: number; y: number }) => {
    card?.closeNow();
    setArmDelete(false);
    account?.onOpen?.();
    setMenu({ at });
  };
  const card = useSessionCard();
  const target = useMemo<SessionCardTarget>(() => ({
    kind: 'session',
    id: s.id,
    cwd: s.cwd,
    title: s.title,
    lastActiveAt: s.lastActiveAt,
    dot: s.dot,
    pinned: s.pinned,
    // 卡片上的账号行同样只在并行模式或单独指定时显示，用显示名
    account: s.account && account && (account.parallel || s.accountPin) ? account.labelOf(s.account) : null,
    accountPin: account?.parallel ? null : s.accountPin ?? null,
    config: s.config,
    lastModel: s.lastModel,
    workspaceLabel,
  }), [s.id, s.cwd, s.title, s.lastActiveAt, s.dot, s.pinned, s.account, s.accountPin, account, s.config, s.lastModel, workspaceLabel]);
  // 菜单开着时不弹悬浮卡，免得盖住菜单
  const cardProps = useSessionCardTarget(menu ? null : target);

  return (
    <div
      role="listitem"
      className={`cz-sidebar__row${active ? ' is-active' : ''}${sub ? ' has-sub' : ''}${menu ? ' is-menu-open' : ''}`}
      onContextMenu={(e: MouseEvent) => {
        e.preventDefault();
        openMenu({ x: e.clientX, y: e.clientY });
      }}
    >
      <button
        type="button"
        className="cz-sidebar__row-main"
        {...cardProps}
        onClick={() => {
          cardProps.onClick?.();
          onSelect(s.id);
        }}
        aria-current={active ? 'true' : undefined}
      >
        {/* 状态点位置始终保留，保证标题对齐 */}
        <span className="cz-sidebar__dot-slot">
          {s.dot && <span className={`cz-sidebar__dot cz-sidebar__dot--${s.dot}`} />}
        </span>
        <span className="cz-sidebar__row-body">
          <span className="cz-sidebar__row-title">{displayTitle(s.title)}</span>
          {sub && <span className="cz-sidebar__row-sub">{sub}</span>}
        </span>
        <span className="cz-sidebar__row-time">{formatLastActive(s.lastActiveAt, now)}</span>
      </button>
      {/* 移过操作按钮是去卡片的必经之路，只在按下时关卡片 */}
      <div className="cz-sidebar__actions" onPointerDown={() => card?.closeNow()}>
        <button
          ref={moreRef}
          type="button"
          className={`cz-sidebar__act${menu ? ' is-on' : ''}`}
          title="更多操作"
          aria-label="更多操作"
          aria-haspopup="menu"
          aria-expanded={!!menu}
          onClick={(e) => {
            e.stopPropagation();
            if (menu) setMenu(null);
            else openMenu();
          }}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          <Icon name="more" size={ACTION_ICON_SIZE} />
        </button>
      </div>
      {menu && (
        <Menu
          anchor={moreRef.current}
          at={menu.at}
          placement="bottom"
          align="end"
          minWidth={196}
          onClose={() => setMenu(null)}
          items={sessionRowMenu({
            s,
            running,
            account,
            armDelete,
            onArmDelete: () => setArmDelete(true),
            onTogglePin: () => onTogglePin(s),
            onDelete: () => onDelete(s),
          })}
        />
      )}
    </div>
  );
});
