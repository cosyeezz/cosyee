// 会话标题区：标题（点击原地改名）+ 账号标记，下面一行是 git 分支与工作目录（点击复制；工作目录后面是
// 内置终端开关，悬停时行尾出现「在文件管理器显示」；最后是「交给新会话」）。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { DelegateBackendId, SessionSummary, WaitingDetail } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { CopyButton, PathActions } from '../files/PathActions';
import { SessionPortrait, StatusDot } from '../kit';
import { SessionCardProvider, useSessionCardTarget, type SessionCardTarget } from '../sidebar/SessionCard';
import './SessionHeader.css';

export interface SessionHeaderProps {
  /** 会话标题；null 或空串表示新会话（显示「新会话」） */
  title: string | null;
  cwd: string;
  /** 非 git 仓库为 null，此时整行隐藏 */
  branch: string | null;
  /** 当前会话摘要；新会话不传或为 null，此时不出悬浮卡片、保留原 title */
  session?: SessionSummary | null;
  /** 当前有效引擎，含尚无会话摘要的草稿。 */
  engine?: DelegateBackendId;
  /** 等待后台明细（来自 WS t:'waiting'）；不为 null 时在标题行显示 */
  waiting?: WaitingDetail | null;
  /** 提交新标题（已 trim、非空、与原标题不同才会触发） */
  onRename: (title: string) => void;
  /** 内置终端面板是否打开（传入 onToggleTerminal 时在工作目录旁显示应用内终端按钮） */
  terminalOpen?: boolean;
  onToggleTerminal?: () => void;
  /** 会话所用账号标记（常显，点击打开切换账号框；切换中显示目标）；不传时不显示 */
  account?: HeaderAccountMark | null;
  /** 打开「交给新会话」框；不传时不显示按钮 */
  onHandoff?: () => void;
  /** 标题行最前面的返回入口（阶段对话：回到自我优化面板）；不传不显示 */
  back?: { label: string; onClick: () => void };
}

/** 标题后的账号标记数据 */
export interface HeaderAccountMark {
  /** 会话当前执行账号的显示名 */
  label: string;
  /** 正在等待安全点切换到的账号显示名 */
  switching?: string | null;
  /** 点击标记：打开切换账号框 */
  onOpen: () => void;
}

export function formatWaitingLine(w: WaitingDetail): string {
  const parts = ['等待后台'];
  if (w.delegates > 0) parts.push(`${w.delegates} 个委派`);
  if (w.awaited > 0) parts.push(`${w.awaited} 个子代理`);
  if (w.queued > 0) parts.push(`排队 ${w.queued} 条`);
  return parts.join(' · ');
}

export function SessionHeader({ title, cwd, branch, session, engine = session?.engine ?? session?.config?.engine, waiting = null, onRename, terminalOpen = false, onToggleTerminal, account, onHandoff, back }: SessionHeaderProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  /** 已提交或已取消：随后因卸载/失焦触发的 blur 不应再次提交 */
  const cancelledRef = useRef(false);

  const display = title && title.trim() ? title : '新会话';
  // 编辑时等待和账号暂时隐藏，仍按原来的布局放置标题和人物。
  const hasExtras = !!(back || waiting || account?.switching);

  // 会话切换时放弃未提交的编辑
  useEffect(() => {
    setEditing(false);
  }, [title, cwd]);

  useEffect(() => {
    if (editing) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [editing]);

  const startEdit = () => {
    cancelledRef.current = false;
    setDraft(title ?? '');
    setEditing(true);
  };

  const commit = () => {
    if (cancelledRef.current) return;
    cancelledRef.current = true;
    const next = draft.trim();
    setEditing(false);
    // 空字符串不提交；没改动也不提交
    if (next && next !== (title ?? '')) onRename(next);
  };

  const cancel = () => {
    cancelledRef.current = true;
    setEditing(false);
  };

  const target = useMemo<SessionCardTarget | null>(() => {
    if (!session || editing) return null;
    return {
      kind: 'session',
      id: session.id,
      cwd: session.cwd,
      title: title ?? session.title,
      lastActiveAt: session.lastActiveAt,
      dot: session.dot,
      pinned: session.pinned,
      // 账号一律显示会话所用账号，用显示名
      account: account?.label || null,
      config: session.config,
      lastModel: session.lastModel,
      plan: session.plan,
      persistent: session.persistent,
      engine,
      hint: '点击标题改名',
    };
  }, [session, editing, title, account, engine]);

  return (
    <SessionCardProvider placement="below">
      <div className="cz-header">
        <div className={`cz-header__title-row${hasExtras ? ' has-extras' : ''}`}>
          {back && (
            <button type="button" className="cz-header__back" onClick={back.onClick} title={`返回${back.label}`} aria-label={`返回${back.label}`}>
              <Icon name="chevron-left" size={14} />
              <span>{back.label}</span>
            </button>
          )}
          <SessionPortrait engine={engine} size={24} />
          {editing ? (
            <input
              ref={inputRef}
              className="cz-header__input"
              value={draft}
              maxLength={200}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commit}
              onKeyDown={(e) => {
                // 输入法选词时的 Enter 不算提交
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  commit();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  cancel();
                }
              }}
              aria-label="会话标题"
            />
          ) : (
            <HeaderTitleButton
              display={display}
              placeholder={!(title && title.trim())}
              target={target}
              hasSession={!!session}
              onClick={startEdit}
            />
          )}
          {!editing && waiting && (
            <span className="cz-header__waiting" role="status" title={formatWaitingLine(waiting)}>
              <span className="cz-header__waiting-dot" aria-hidden="true" />
              <span className="cz-header__waiting-label">等待后台</span>
              {formatWaitingLine(waiting).length > 4 && (
                <span className="cz-header__waiting-text">{formatWaitingLine(waiting).slice(4)}</span>
              )}
            </span>
          )}
          {!editing && <AccountMark account={account} />}
        </div>

        {/* 分支与工作目录并排在标题下方一行（三行叠放太占高度）。每项是一整块可点的「图标 + 文字」：
            点击复制，悬停时图标换成复制图标；不再在两项之间垫一个看不见的复制按钮，所以没有空白。
            工作目录放最后，常驻的终端开关紧跟其后，同样常驻的「在文件管理器显示」落在行尾 */}
        <div className="cz-header__metas">
          {branch !== null && (
            <div className="cz-header__meta">
              <CopyButton text={branch} label="复制分支名" className="cz-header__copy" glyph="branch">
                <span className="cz-header__meta-text">{branch}</span>
              </CopyButton>
            </div>
          )}
          <div className="cz-header__meta cz-pathact-host">
            <CopyButton text={cwd} label="复制工作目录" className="cz-header__copy" glyph="folder">
              <span className="cz-header__meta-text">{cwd}</span>
            </CopyButton>
            {onToggleTerminal && (
              <button
                type="button"
                className={`cz-header__term${terminalOpen ? ' is-active' : ''}`}
                aria-label={terminalOpen ? '关闭内置终端' : '打开内置终端'}
                aria-pressed={terminalOpen}
                title={terminalOpen ? '关闭内置终端' : '打开内置终端'}
                onClick={onToggleTerminal}
              >
                <Icon name="terminal" size={14} />
              </button>
            )}
            <PathActions path={cwd} hideCopy hideTerminal={!!onToggleTerminal} />
          </div>
          {onHandoff && (
            <div className="cz-header__meta">
              <button type="button" className="cz-header__handoff" title="整理未完成的工作，交给新会话继续" onClick={onHandoff}>
                <Icon name="arrow-right" size={14} />
                <span className="cz-header__meta-text">交给新会话</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </SessionCardProvider>
  );
}

/** 标题后的账号按钮：常显会话所用账号，点击打开切换框；等待安全点切换时显示「切换中 → B」 */
function AccountMark({ account }: { account?: HeaderAccountMark | null }) {
  if (!account) return null;
  if (account.switching) {
    return (
      <button
        type="button"
        className="ui-badge ui-badge--accent cz-header__acct is-switching"
        title={`等待安全点后切换到 ${account.switching}`}
        onClick={account.onOpen}
      >
        <StatusDot tone="accent" className="cz-header__acct-dot" />
        <span className="cz-header__acct-text">切换中 → {account.switching}</span>
        <span className="cz-header__acct-short">切换中</span>
      </button>
    );
  }
  return (
    <button type="button" className="ui-badge cz-header__acct" title={`本会话使用 ${account.label}，点击切换账号`} onClick={account.onOpen}>
      <Icon name="users" size={12} />
      <span className="cz-header__acct-text">{account.label}</span>
    </button>
  );
}

function HeaderTitleButton({
  display,
  placeholder,
  target,
  hasSession,
  onClick,
}: {
  display: string;
  placeholder: boolean;
  target: SessionCardTarget | null;
  hasSession: boolean;
  onClick: () => void;
}) {
  const cardProps = useSessionCardTarget(target);
  return (
    <button
      type="button"
      className={`cz-header__title${placeholder ? ' is-placeholder' : ''}`}
      {...(hasSession ? cardProps : {})}
      onClick={() => {
        cardProps.onClick?.();
        onClick();
      }}
      title={hasSession ? undefined : '点击改名'}
    >
      {display}
    </button>
  );
}
