// 左侧栏：新建会话 + 收起 / 搜索 / 置顶 / 按工作空间分组的会话列表 / 已删除 / 账户栏。
// 工作空间的选择在新会话的输入框左下角（WorkspaceMenu），不在侧栏里。
// 批量操作放在各自区块的标题行上（悬停出现）：工作空间组头 = 删除这一组的全部会话；已删除标题 = 全部恢复 / 全部永久删除。
// 受控组件，数据与回调全部来自 props；搜索词是纯界面状态，留在组件内。
import { Fragment, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { Account, ApiModelMap, DeletedSession, SessionSummary, Workspace } from '@cosyee/shared';
import { useVisibleInterval } from '../../core/visibility';
import { scheduleIdle } from '../../core/idle';
import { lazyRetry } from '../../core/lazyRetry';
import { ErrorBoundary } from '../kit';
import { Icon } from '../icons/Icon';
import { AccountFace } from './AccountFace';
import { ACCOUNTS_OPEN_EVENT, type AccountsFocus } from '../setup/open';
import { ACCOUNT_AUTH_EVENT, normalizeAccountAuthKind, type AccountAuthDetail, type AccountAuthKind } from './authProfile';
import { ConfirmActionButton, useDeletePreview } from './ActionButtons';

const loadAccountMenu = () => import('./AccountMenu');
/** 每次调用拿一个新的懒加载组件：加载失败后点重试要换新组件才会重新加载 */
const makeAccountMenu = () => lazyRetry(() => loadAccountMenu().then((m) => ({ default: m.AccountMenu })), 'account-menu');
import { DeletedSection } from './DeletedSection';
import { SearchRow } from './SearchRow';
import { SessionCardProvider, useSessionCard } from './SessionCard';
import { SessionRow } from './SessionRow';
import type { RowAccountMenu } from './SessionRowMenu';
import { collabGroup, displayTitle, EVOLVE_GROUP_KEY, evolveGroup, evolveSubKeys, excludeHidden, excludePinned, filterByTitle, groupByWorkspace, idsByCwd, isCollabSession, nestAcross, originChains, relatedCount, relatedDeleteText, samePath, sessionIsRunning, type DeletePreview, type OriginNest, type SubGroup, workspaceName } from './sidebarUtil';
import { usePendingSelect } from './usePendingSelect';
import { LiquidCapsule } from '../motion/LiquidCapsule';
import './Sidebar.css';

/** 选中的会话行：液态玻璃胶囊垫在它下面 */
const ACTIVE_ROW = '.cz-sidebar__row.is-active';

export interface SidebarProps {
  workspaces: Workspace[];
  /** 所有工作空间的会话（每个工作空间内已按 lastActiveAt 倒序；已置顶的会由组件自己去掉，按 cwd 分组显示） */
  sessions: SessionSummary[];
  /** 置顶的会话（全局，可来自任何工作空间；手动在前、自动在后） */
  pinned: SessionSummary[];
  /** 已删除的会话（全局） */
  deleted: DeletedSession[];
  currentSessionId: string | null;
  account: Account | null;
  /** 账号信息有变化但没有整页刷新时递增（并行模式下切换新会话用的账号等）：账号菜单重新读取 */
  accountVersion?: number;
  /** 是否远程访问（bootstrap.remote）：Codex 登录对话框默认选设备码 */
  remote?: boolean;
  /** 本机跨机协作目录：「跨机协作」组头悬停显示 */
  collabDir?: string | null;
  /**
   * 从 Skill 面板最大化打开的阶段会话 id：「自我优化」组只展开到它所在的阶段并选中它，其余分组全部折叠；
   * 回到普通会话时恢复进入前的折叠状态
   */
  evolveFocusId?: string | null;
  onNewSession: () => void;
  onCollapse: () => void;
  onSelectSession: (id: string) => void;
  /** 置顶 / 取消置顶（按 s.pinned 判断当前状态） */
  onTogglePin: (s: SessionSummary) => void;
  onDeleteSession: (s: SessionSummary) => void;
  /** 会话行「切换账号」子菜单与行上账号名；不传则没有 */
  rowAccount?: RowAccountMenu;
  rowAccountOf?: (s: SessionSummary) => RowAccountMenu | undefined;
  /** 账号 id → 生效的模型映射：会话悬浮卡片在映射账号上显示映射后的真实模型 */
  modelMapOf?: (accountId: string) => ApiModelMap | null;
  /** 会话行菜单「定位执行会话 / 定位计划来源」 */
  onLocateSession?: (sessionId: string, toolUseId?: string) => void;
  onRestoreSession: (id: string) => void;
  onPurgeSession: (id: string) => void;
  /** 工作空间组头的「删除全部会话」：cwd + 组里当前显示、且不在执行中的会话 id */
  onDeleteSessions: (cwd: string, ids: string[], excludeOrigins?: string[]) => void;
  onPreviewDelete?: DeletePreview;
  /** 已删除区头部的批量操作：当前显示的（搜索时只是匹配的）那些 id */
  onRestoreSessions: (ids: string[]) => void;
  onPurgeSessions: (ids: string[]) => void;
}

/** 相对时间低频刷新间隔（60s，页面隐藏时自动暂停） */
const TIME_TICK_MS = 60_000;

export const Sidebar = memo(function Sidebar({
  workspaces,
  sessions,
  pinned,
  deleted,
  currentSessionId,
  account,
  accountVersion = 0,
  remote = false,
  collabDir = null,
  evolveFocusId = null,
  onNewSession,
  onCollapse,
  onSelectSession,
  onTogglePin,
  onDeleteSession,
  rowAccount,
  rowAccountOf,
  modelMapOf,
  onLocateSession,
  onRestoreSession,
  onPurgeSession,
  onDeleteSessions,
  onPreviewDelete,
  onRestoreSessions,
  onPurgeSessions,
}: SidebarProps) {
  const [query, setQuery] = useState('');
  /** 被折叠的分组（工作空间路径 / 虚拟组键）；默认只折叠「自我优化」，其余展开。搜索时一律展开，免得匹配的会话被藏起来 */
  const [folded, setFolded] = useState<string[]>([EVOLVE_GROUP_KEY]);
  /** 「自我优化」里展开的子组键；默认全部折叠，不持久化，刷新后回到折叠 */
  const [openSubs, setOpenSubs] = useState<string[]>([]);
  const [now, setNow] = useState(() => Date.now());
  useVisibleInterval(() => setNow(Date.now()), TIME_TICK_MS);

  // 点击会话时高亮先在侧栏里挪过去，主区随后再换对话
  const { activeId, select: selectSession } = usePendingSelect(currentSessionId, onSelectSession);

  const visiblePins = useMemo(() => excludeHidden(pinned), [pinned]);
  const pinnedShown = useMemo(() => filterByTitle(visiblePins, query), [visiblePins, query]);
  const visibleSessions = useMemo(() => excludePinned(excludeHidden(sessions), pinned), [sessions, pinned]);
  const searching = query.trim() !== '';
  // 先去掉隐藏会话与置顶、按标题过滤；本机会话按工作空间分组（排除归入跨机协作组的会话），跨机 / 协作目录会话全部归入「跨机协作」一组，Skill 优化阶段会话按 skill 归入「自我优化」一组排在最后；搜索时没有匹配的分组整组隐藏
  const groups = useMemo(() => {
    const visible = filterByTitle(visibleSessions, query);
    const wsGroups = groupByWorkspace(visible.filter((s) => !isCollabSession(s, collabDir)), workspaces).filter(
      (g) => !searching || g.sessions.length > 0,
    );
    // 「跨机协作」「自我优化」常驻显示，没有会话也留空组头；搜索时和工作空间组一样，没有匹配就整组隐藏
    // 「自我优化」排在跨机协作下面：阶段会话是隐藏会话（置顶区也不显示），单独从全部会话里挑，置顶了也留在这里
    const fixed = [collabGroup(visible, collabDir), evolveGroup(sessions, query)].filter((g) => !searching || g.sessions.length > 0);
    return [...wsGroups, ...fixed];
  }, [sessions, visibleSessions, query, workspaces, searching, collabDir]);
  // 「跨机协作」「自我优化」常驻，不搜索时总有组头可显示；只有搜索无匹配时才显示空状态
  const listEmpty = searching && groups.every((g) => g.sessions.length === 0);
  // 接续会话折叠：原会话和接续它的会话绑在一起，不管各自在置顶区还是哪个组，都收到接续会话那一行下面
  // （搜索时平铺，免得匹配的原会话被藏起来）。g.sessions 保持完整，空组判断不受影响
  const visibleAll = useMemo(() => [...visiblePins, ...visibleSessions], [visiblePins, visibleSessions]);
  const deleteChain = useMemo(() => originChains(visibleAll), [visibleAll]);
  const underPinned = useMemo(() => {
    const [rows] = nestAcross([visiblePins, visibleSessions]);
    return new Set(rows.flatMap((n) => n.origins.map((o) => o.id)));
  }, [visiblePins, visibleSessions]);
  const groupDeleteChain = useMemo(() => originChains(visibleAll, { exclude: underPinned }), [visibleAll, underPinned]);
  const { pinnedRows, nests } = useMemo(() => {
    const flat = (list: SessionSummary[]): OriginNest[] => list.map((session) => ({ session, origins: [] }));
    if (searching) {
      return { pinnedRows: flat(pinnedShown), nests: new Map(groups.map((g) => [g.path, flat(g.sessions)])) };
    }
    const [pinnedNest, ...groupNests] = nestAcross([pinnedShown, ...groups.map((g) => g.sessions)]);
    return {
      pinnedRows: pinnedNest,
      nests: new Map(groups.map((g, i) => [g.path, groupNests[i]])),
    };
  }, [pinnedShown, groups, searching]);
  /** 展开了原会话的接续会话 id */
  const [originsOpen, setOriginsOpen] = useState<string[]>([]);
  const toggleOrigins = useCallback(
    (id: string) => setOriginsOpen((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id])),
    [],
  );
  // 选中的会话收在某个接续会话下面时自动展开那一行，不让选中行藏起来
  useEffect(() => {
    if (!activeId) return;
    for (const list of [pinnedRows, ...nests.values()]) {
      const hit = list.find((n) => n.origins.some((o) => o.id === activeId));
      if (hit) {
        setOriginsOpen((ids) => (ids.includes(hit.session.id) ? ids : [...ids, hit.session.id]));
        return;
      }
    }
  }, [activeId, pinnedRows, nests]);
  const toggleGroup = useCallback(
    (path: string) =>
      setFolded((f) => (f.some((p) => samePath(p, path)) ? f.filter((p) => !samePath(p, path)) : [...f, path])),
    [],
  );
  const toggleSub = useCallback(
    (key: string) => setOpenSubs((keys) => (keys.includes(key) ? keys.filter((k) => k !== key) : [...keys, key])),
    [],
  );

  const stageOf = (id: string | null) => (id ? sessions.find((x) => x.id === id)?.skillOpt ?? null : null);
  /** 当前是自我优化阶段会话：不能在这里新建会话 */
  const inStage = !!currentSessionId && (currentSessionId === evolveFocusId || !!stageOf(currentSessionId));
  // 从 Skill 面板打开阶段会话：只展开「自我优化」到它所在的阶段，其余分组全部折叠；会话列表还没带上它时等列表到了再展开
  const focusOpt = stageOf(evolveFocusId);
  const focusKey = focusOpt ? evolveSubKeys(focusOpt).join('|') : null;
  const groupPaths = useRef<string[]>([]);
  groupPaths.current = groups.map((g) => g.path);
  const beforeFocus = useRef<{ folded: string[]; openSubs: string[] } | null>(null);
  useEffect(() => {
    if (!focusKey) return;
    if (!beforeFocus.current) beforeFocus.current = { folded, openSubs };
    setFolded(groupPaths.current.filter((p) => p !== EVOLVE_GROUP_KEY));
    setOpenSubs(focusKey.split('|'));
  }, [focusKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // 回到普通会话（不再是面板打开的、也不是别的阶段会话）时恢复进入前的折叠状态
  useEffect(() => {
    if (inStage || evolveFocusId || !beforeFocus.current) return;
    setFolded(beforeFocus.current.folded);
    setOpenSubs(beforeFocus.current.openSubs);
    beforeFocus.current = null;
  }, [inStage, evolveFocusId]);

  /** 「自我优化」组与子组批量删除：阶段会话可能分在不同目录，按目录分批调用 */
  const deleteAcross = (list: SessionSummary[], ids: string[]) => {
    for (const [cwd, part] of idsByCwd(list, ids)) onDeleteSessions(cwd, part);
  };
  const previewAcross = onPreviewDelete && ((list: SessionSummary[]) => async (ids: string[]) => {
    const parts = await Promise.all(idsByCwd(list, ids).map(([cwd, part]) => onPreviewDelete(cwd, part)));
    return parts.some((r) => r === null) ? null : { related: parts.reduce((n, r) => n + r!.related, 0) };
  });

  const rowProps = { now, onSelect: selectSession, onTogglePin, onDelete: onDeleteSession, onPreviewDelete, onLocate: onLocateSession };
  /** 一行会话 + 展开时收在它下面的原会话链；置顶区传 workspaceLabel */
  const renderNest = ({ session: x, origins }: OriginNest, workspaceLabel?: string) => {
    const showOrigins = origins.length > 0 && originsOpen.includes(x.id);
    return (
      <Fragment key={x.id}>
        <SessionRow
          session={x}
          account={rowAccountOf ? rowAccountOf(x) : rowAccount}
          active={x.id === activeId}
          workspaceLabel={workspaceLabel}
          originCount={origins.length}
          relatedDeleteCount={deleteChain(x).length}
          originsOpen={showOrigins}
          onToggleOrigins={toggleOrigins}
          {...rowProps}
        />
        {showOrigins && (
          <div className="cz-sidebar__origins" role="list" aria-label={`${displayTitle(x.title)} 的原会话`}>
            {origins.map((o) => (
              <SessionRow
                key={o.id}
                session={o}
                account={rowAccountOf ? rowAccountOf(o) : rowAccount}
                active={o.id === activeId}
                workspaceLabel={workspaceLabel === undefined ? undefined : workspaceName(o.cwd, workspaces)}
                nested
                relatedDeleteCount={deleteChain(o).length}
                {...rowProps}
              />
            ))}
          </div>
        )}
      </Fragment>
    );
  };

  /** 组内子组（「自我优化」逐层：大类 > 对象 > 阶段）：每层下面的内容缩进一级，左侧一条淡缩进线；最下一层列会话 */
  const renderSub = (groupPath: string, sub: SubGroup): ReactNode => {
    const subOpen = searching || openSubs.includes(sub.key);
    const canDelete = sub.sessions.length > 0;
    return (
      <div key={sub.key} className="cz-sidebar__sub" role="group" aria-label={sub.name}>
        <div className={`cz-sidebar__group-bar${canDelete ? ' has-actions' : ''}`}>
          <button
            type="button"
            className="cz-sidebar__group-head cz-sidebar__sub-head"
            onClick={() => toggleSub(sub.key)}
            aria-expanded={subOpen}
            title={sub.name}
          >
            <span className="cz-sidebar__group-name">{sub.name}</span>
            <span className="cz-sidebar__sub-count">{sub.sessions.length}</span>
            <Icon name={subOpen ? 'chevron-down' : 'chevron-right'} size={14} />
          </button>
          {canDelete && (
            <div className="cz-sidebar__actions">
              <GroupDeleteButton
                name={sub.name}
                scope="分组"
                sessions={sub.sessions}
                searching={searching}
                pinnedHere={0}
                deleteChain={groupDeleteChain}
                preview={previewAcross?.(sub.sessions)}
                onConfirm={(ids) => deleteAcross(sub.sessions, ids)}
              />
            </div>
          )}
        </div>
        {subOpen && (sub.subs
          ? <div className="cz-sidebar__tree">{sub.subs.map((child) => renderSub(groupPath, child))}</div>
          : (
            <div className="cz-sidebar__group-body cz-sidebar__tree" role="list">
              {(nests.get(groupPath) ?? []).filter((n) => sub.sessions.some((x) => x.id === n.session.id)).map((n) => renderNest(n))}
            </div>
          ))}
      </div>
    );
  };

  return (
    <SessionCardProvider workspaces={workspaces} placement="side" modelMapOf={modelMapOf}>
      <div className="cz-sidebar">
        {/* 顶部：新建会话 + 收起，同一行 */}
        <div className="cz-sidebar__top">
          <button
            type="button"
            className="cz-sidebar__nav cz-sidebar__nav--new"
            onClick={onNewSession}
            disabled={inStage}
            title={inStage ? '自我优化会话里不能新建会话' : undefined}
          >
            <Icon name="new-chat" size={16} className="cz-sidebar__new-icon" />
            <span>新建会话</span>
          </button>
          <CollapseButton onCollapse={onCollapse} />
        </div>

      <SearchRow value={query} onChange={setQuery} />

      {/* 置顶：全局，不随工作空间变化；没有置顶（或搜索无匹配）时整块隐藏 */}
      {pinnedShown.length > 0 && (
        <section className="cz-sidebar__pinned" aria-label="置顶">
          <div className="cz-sidebar__section-title">置顶</div>
          <div role="list" className="cz-sidebar__pinned-list">
            <LiquidCapsule activeKey={activeId} selector={ACTIVE_ROW} />
            {pinnedRows.map((n) => renderNest(n, workspaceName(n.session.cwd, workspaces)))}
          </div>
        </section>
      )}

      {/* 会话列表：按工作空间分组 */}
      <div className="cz-sidebar__list">
        <LiquidCapsule activeKey={activeId} selector={ACTIVE_ROW} />
        {listEmpty ? (
          <div className="cz-sidebar__empty">
            {searching ? (pinnedShown.length > 0 ? '其他会话里没有匹配的' : '没有匹配的会话') : '暂无会话'}
          </div>
        ) : (
          groups.map((g) => {
            const open = searching || !folded.some((p) => samePath(p, g.path));
            const deletable = underPinned.size > 0 ? g.sessions.filter((x) => !underPinned.has(x.id)) : g.sessions;
            // 虚拟组里只有「自我优化」能整组删（阶段会话不在置顶区，不用去掉置顶）；「跨机协作」不能
            const evolve = g.path === EVOLVE_GROUP_KEY;
            const canDelete = (!g.virtual || evolve) && deletable.length > 0;
            return (
              <section key={g.path} className="cz-sidebar__group" aria-label={g.name}>
                <div className={`cz-sidebar__group-bar${canDelete ? ' has-actions' : ''}`}>
                  <button
                    type="button"
                    className="cz-sidebar__group-head"
                    onClick={() => toggleGroup(g.path)}
                    aria-expanded={open}
                    title={g.title ?? g.path}
                  >
                    <Icon name={g.icon ?? (g.virtual ? 'collab-pc' : 'folder')} size={15} />
                    <span className="cz-sidebar__group-name">{g.name}</span>
                    <Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} />
                  </button>
                  {canDelete && (
                    <div className="cz-sidebar__actions">
                      {evolve ? (
                        <GroupDeleteButton
                          name={g.name}
                          scope="分组"
                          sessions={g.sessions}
                          searching={searching}
                          pinnedHere={0}
                          deleteChain={groupDeleteChain}
                          preview={previewAcross?.(g.sessions)}
                          onConfirm={(ids) => deleteAcross(g.sessions, ids)}
                        />
                      ) : <GroupDeleteButton
                        name={g.name}
                        sessions={deletable}
                        searching={searching}
                        pinnedHere={pinned.filter((p) => samePath(p.cwd, g.path)).length}
                        deleteChain={groupDeleteChain}
                        preview={onPreviewDelete && ((ids) => onPreviewDelete(g.path, ids, underPinned.size ? [...underPinned] : undefined))}
                        onConfirm={(ids) => underPinned.size
                          ? onDeleteSessions(g.path, ids, [...underPinned])
                          : onDeleteSessions(g.path, ids)}
                      />}
                    </div>
                  )}
                </div>
                {open && g.sessions.length > 0 && !g.subs && (
                  <div className="cz-sidebar__group-body" role="list">
                    {(nests.get(g.path) ?? []).map((n) => renderNest(n))}
                  </div>
                )}
                {open && g.subs && g.subs.length > 0 && (
                  <div className="cz-sidebar__tree cz-sidebar__tree--top">{g.subs.map((sub) => renderSub(g.path, sub))}</div>
                )}
              </section>
            );
          })
        )}
      </div>

      {/* 已删除（折叠时只占一行，在账户栏正上方） */}
      <DeletedSection
        deleted={deleted}
        workspaces={workspaces}
        onRestore={onRestoreSession}
        onPurge={onPurgeSession}
        onRestoreMany={onRestoreSessions}
        onPurgeMany={onPurgeSessions}
      />

      {/* 底部账户栏：首屏只渲染轻量按钮，点击（或带 ?add=kiro 深链）后再按需加载完整账号弹层与管理面板 */}
      <div className="cz-sidebar__account">
        <LazyAccountMenu account={account} version={accountVersion} remote={remote} />
      </div>
      </div>
    </SessionCardProvider>
  );
});

function LazyAccountMenu({ account, version, remote }: { account: Account | null; version: number; remote: boolean }) {
  const [loaded, setLoaded] = useState(() =>
    typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('add') === 'kiro',
  );
  const [openOnLoad, setOpenOnLoad] = useState(false);
  const [authRequest, setAuthRequest] = useState<{ profile: string; kind: AccountAuthKind; seq: number } | null>(null);
  const [AccountMenu, setAccountMenu] = useState(makeAccountMenu);
  // 空闲时预加载账号弹层分块，点击时不用等网络；与 lazy 复用同一个分块
  useEffect(() => scheduleIdle(() => void loadAccountMenu().catch(() => {}), { delayMs: 3000, timeoutMs: 6000 }), []);
  // 保险箱条目发起账号授权时按需加载并透传指定浏览器身份与服务商
  useEffect(() => {
    const onAuth = (e: Event) => {
      if (e.defaultPrevented) return;
      const detail = (e as CustomEvent<Partial<AccountAuthDetail> | null>).detail;
      const profile = detail?.profile;
      if (typeof profile !== 'string' || !profile.trim()) return;
      e.preventDefault();
      const kind = normalizeAccountAuthKind(detail?.kind);
      setAuthRequest((prev) => ({ profile: profile.trim(), kind, seq: (prev?.seq ?? 0) + 1 }));
      setLoaded(true);
    };
    window.addEventListener(ACCOUNT_AUTH_EVENT, onAuth);
    return () => window.removeEventListener(ACCOUNT_AUTH_EVENT, onAuth);
  }, []);

  // 停止提示里的「去登录」「去安装」：打开账号管理并定位
  const [focusRequest, setFocusRequest] = useState<{ focus: AccountsFocus; seq: number } | null>(null);
  useEffect(() => {
    const onOpen = (e: Event) => {
      const focus = (e as CustomEvent<AccountsFocus | null>).detail;
      if (!focus) return;
      setFocusRequest((prev) => ({ focus, seq: (prev?.seq ?? 0) + 1 }));
      setLoaded(true);
    };
    window.addEventListener(ACCOUNTS_OPEN_EVENT, onOpen);
    return () => window.removeEventListener(ACCOUNTS_OPEN_EVENT, onOpen);
  }, []);

  const trigger = (failed?: () => void) => (
    <div className="cz-sidebar__account-wrap">
      <button
        type="button"
        className="cz-sidebar__account-main"
        onClick={() => {
          if (failed) return failed();
          setOpenOnLoad(true);
          setLoaded(true);
        }}
        aria-label="账户菜单"
        aria-haspopup="true"
        aria-expanded={false}
      >
        <AccountFace account={account} failed={!!failed} />
        <span className="cz-sidebar__account-chev" aria-hidden="true">
          <Icon name="chevron-up" size={14} />
        </span>
      </button>
    </div>
  );

  if (!loaded) return trigger();
  return (
    <ErrorBoundary
      fallback={(reset) =>
        trigger(() => {
          setAccountMenu(() => makeAccountMenu());
          setOpenOnLoad(true);
          reset();
        })
      }
    >
      <Suspense fallback={trigger()}>
        <AccountMenu account={account} version={version} remote={remote} initialOpen={openOnLoad} authRequest={authRequest} focusRequest={focusRequest} />
      </Suspense>
    </ErrorBoundary>
  );
}

function CollapseButton({ onCollapse }: { onCollapse: () => void }) {
  const card = useSessionCard();
  return (
    <button
      type="button"
      className="cz-sidebar__icon-btn"
      onClick={() => {
        card?.closeNow();
        onCollapse();
      }}
      title="收起侧栏"
      aria-label="收起侧栏"
    >
      <Icon name="sidebar-collapse" size={18} />
    </button>
  );
}

/**
 * 工作空间组头上的「删除全部会话」：只删这一组里当前显示的会话（已去掉置顶；搜索时只是匹配的那些），
 * 移到「已删除」可以恢复；执行中的会话跳过。批量操作必须经过气泡确认，不能双击跳过。
 */
function GroupDeleteButton({ name, scope = '工作空间', sessions, searching, pinnedHere, deleteChain, preview, onConfirm }: {
  name: string;
  /** 提示里怎么称呼这一组：工作空间组头用「工作空间」，「自我优化」及其子组用「分组」 */
  scope?: '工作空间' | '分组';
  sessions: SessionSummary[];
  searching: boolean;
  /** 这个工作空间被置顶的会话数（不在组里显示，也不会被删） */
  pinnedHere: number;
  deleteChain: (s: SessionSummary) => SessionSummary[];
  preview?: (ids: string[]) => Promise<{ related: number } | null>;
  onConfirm: (ids: string[]) => void;
}) {
  const targets = sessions.filter((x) => !sessionIsRunning(x));
  const ids = targets.map((x) => x.id);
  const { related, notice, prepare } = useDeletePreview(relatedCount(targets, deleteChain));
  const running = sessions.length - ids.length;
  const notes = ['会移到「已删除」，可以恢复'];
  if (notice) notes.push(notice);
  else if (related > 0) notes.push(relatedDeleteText(related));
  if (running > 0) notes.push(`${running} 个正在执行的会话会跳过`);
  if (pinnedHere > 0 && !searching) notes.push('置顶的会话不受影响');
  return (
    <ConfirmActionButton
      icon="trash"
      label={searching ? `删除此${scope}中匹配的会话` : `删除此${scope}的全部会话`}
      confirmText={searching ? `删除「${name}」中匹配的 ${ids.length} 个会话？` : `删除「${name}」的全部 ${ids.length} 个会话？`}
      note={notes.join('；')}
      confirmLabel={`删除 ${ids.length} 个会话`}
      disabled={ids.length === 0}
      disabledTitle="会话都在执行中，不能删除"
      requireConfirm
      card
      onOpen={() => prepare(preview && (() => preview(ids)))}
      confirmDisabled={!!notice}
      onConfirm={() => onConfirm(ids)}
    />
  );
}
