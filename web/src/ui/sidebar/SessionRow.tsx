// 会话行：主按钮（状态点 + 标题 + 时间）+ 悬停时出现的「⋯」操作菜单（置顶、切换账号、删除），右键整行也能打开。
// 接续会话（计划新会话执行 / 交给新会话）在「⋯」左边多一个展开按钮，展开后原会话缩进列在本行下面。
import { memo, useMemo, useRef, useState, type MouseEvent } from 'react';
import type { SessionSummary } from '@cosyee/shared';
import { ACTION_ICON_SIZE, OriginToggle, useDeletePreview } from './ActionButtons';
import { Menu } from '../menus/Menu';
import { rowAccountText, sessionRowMenu, type RowAccountMenu } from './SessionRowMenu';
import { Icon } from '../icons/Icon';
import { formatLastActive } from './formatTime';
import { PlanMark } from './PlanMark';
import { ENGINE_LABEL, useSessionCard, useSessionCardTarget, type SessionCardTarget } from './SessionCard';
import { displayTitle, type DeletePreview } from './sidebarUtil';
import { machineLabel, useLocalMachine } from '../../core/localMachine';

/** 行内标记图标尺寸（跨机、互动、计划、常驻后台任务） */
const MARK_SIZE = 13;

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
  /** 菜单里「定位执行会话 / 定位计划来源」：跳到会话并高亮计划工具行；不传则没有 */
  onLocate?: (sessionId: string, toolUseId?: string) => void;
  /** 收在本行下面的原会话个数（接续会话折叠）；大于 0 且传了 onToggleOrigins 时「⋯」左边出现展开按钮 */
  originCount?: number;
  relatedDeleteCount?: number;
  onPreviewDelete?: DeletePreview;
  originsOpen?: boolean;
  onToggleOrigins?: (id: string) => void;
  /** 本行是收在接续会话下面的原会话 */
  nested?: boolean;
}

export const SessionRow = memo(function SessionRow({
  session: s, active, now, workspaceLabel, onSelect, onTogglePin, onDelete, account, onLocate,
  originCount = 0, relatedDeleteCount = 0, onPreviewDelete, originsOpen = false, onToggleOrigins, nested = false,
}: SessionRowProps) {
  const hasOrigins = originCount > 0 && !!onToggleOrigins;
  const running = s.running ?? (s.dot === 'running' || s.dot === 'waiting');
  // 标题下方的小字：来源机器（跨机委派或跨机 session_send 新建，列表与置顶区都显示）或工作空间（置顶区）· 账号名（会话所用账号，切换中显示目标）
  const remoteMachine = s.peer?.machine ?? s.createdBy;
  const isRemote = Boolean(remoteMachine);
  const localMachine = useLocalMachine(isRemote);
  const place = remoteMachine ? machineLabel(remoteMachine, localMachine) : workspaceLabel;
  const sub = [place, rowAccountText(s, account)].filter(Boolean).join(' · ');
  const [menu, setMenu] = useState<{ at?: { x: number; y: number } } | null>(null);
  const [armDelete, setArmDelete] = useState(false);
  const { related, notice, prepare } = useDeletePreview(relatedDeleteCount);
  const armWithPreview = () => {
    setArmDelete(true);
    prepare(onPreviewDelete && (() => onPreviewDelete(s.cwd, [s.id], undefined, true)));
  };
  const moreRef = useRef<HTMLButtonElement>(null);
  const openMenu = (at?: { x: number; y: number }) => {
    card?.closeNow();
    setArmDelete(false);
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
    // 卡片上的账号行一律显示会话所用账号，用显示名
    account: account ? ((s.account ?? account.active) ? account.labelOf((s.account ?? account.active)!) : null) : null,
    config: s.config,
    lastModel: s.lastModel,
    plan: s.plan,
    persistent: s.persistent,
    workspaceLabel,
    engine: s.engine,
  }), [s.id, s.cwd, s.title, s.lastActiveAt, s.dot, s.pinned, s.account, account, s.config, s.lastModel, s.plan, s.persistent, workspaceLabel, s.engine]);
  // 菜单开着时不弹悬浮卡，免得盖住菜单
  const cardProps = useSessionCardTarget(menu ? null : target);

  return (
    <div
      role="listitem"
      className={`cz-sidebar__row${active ? ' is-active' : ''}${sub ? ' has-sub' : ''}${menu ? ' is-menu-open' : ''}${hasOrigins ? ' has-origins' : ''}${nested ? ' is-nested' : ''}`}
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
          {/* 标题前的标记统一为 13px 线条图标、弱色，顺序：跨机 → 互动 → 计划 */}
          <span className="cz-sidebar__row-head">
            {isRemote && (
              <span className="cz-sidebar__mark cz-sidebar__mark--remote" title="跨机会话" aria-label="跨机会话">
                <Icon name="collab-pc" size={MARK_SIZE} />
              </span>
            )}
            {s.talk && (
              <span className="cz-sidebar__mark cz-sidebar__mark--talk" title="互动会话" aria-label="互动会话">
                <Icon name="talk" size={MARK_SIZE} />
              </span>
            )}
            {s.plan && <PlanMark status={s.plan.status} className="cz-sidebar__plan" />}
            <span className="cz-sidebar__row-title">{displayTitle(s.title)}</span>
            {/* 非 Claude 引擎的会话在标题尾部标出引擎名 */}
            {s.engine && s.engine !== 'claude' && (
              <span className="ui-badge cz-sidebar__engine">{ENGINE_LABEL[s.engine]}</span>
            )}
          </span>
          {sub && <span className="cz-sidebar__row-sub">{sub}</span>}
        </span>
        {s.persistent && s.persistent > 0 ? (
          <span
            className="cz-sidebar__persistent"
            title={`有 ${s.persistent} 个常驻后台任务`}
            aria-label={`有 ${s.persistent} 个常驻后台任务`}
          >
            <Icon name="terminal" size={MARK_SIZE} />
          </span>
        ) : null}
        <span className="cz-sidebar__row-time">{formatLastActive(s.lastActiveAt, now)}</span>
      </button>
      {/* 移过操作按钮是去卡片的必经之路，只在按下时关卡片 */}
      <div className="cz-sidebar__actions" onPointerDown={() => card?.closeNow()}>
        {hasOrigins && (
          <OriginToggle count={originCount} open={originsOpen} onToggle={() => onToggleOrigins!(s.id)} />
        )}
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
            relatedDeleteCount: related,
            deleteNotice: notice,
            onArmDelete: armWithPreview,
            onTogglePin: () => onTogglePin(s),
            onDelete: () => onDelete(s),
            onLocate,
          })}
        />
      )}
    </div>
  );
});
