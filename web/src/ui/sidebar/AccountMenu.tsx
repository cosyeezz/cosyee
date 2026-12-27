// 左下角账户栏：额度看板、管理面板和悬浮卡片共享一个只读快照。写操作由 API / WS 回送增量。
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { leavingProps, usePresence } from '../motion/usePresence';
import { accountStore, refreshAccount, useAccountSnapshot } from '../../core/accounts';
import { accountLists } from '../../core/accountView';
import { Icon } from '../icons/Icon';
import { AccountCardLayer, AgyCardBody, ClaudeCardBody, CodeBuddyCardBody, CodexCardBody, DshCardBody, useAccountCard } from './AccountCard';
import type { Account, AccountKey } from '@cosyee/shared';
import { openManage } from '../manage/open';
import { createManageClient } from '../../core/manageClient';
import { AccountFace } from './AccountFace';
import { CardQuota } from './AccountQuota';
import { QuotaBoard, QuotaBoardFoot, VaultBoardFoot } from './QuotaBoard';
import { openVaultDialog, useVaultStatus } from '../../core/vault/store';
import { vaultTone } from '../vault/vaultTone';
import { boardUpdatedAt, buildBoard, loginIssue, quotaIssue, snapshotDisplay } from './quotaBoardData';
import { formatAbsoluteTime } from './formatTime';
import { useDismiss } from './useDismiss';

export {
  agySubtitle, agyTitle, apiHost, apiMapNote, codexPlan, codexSubtitle, codexTitle, entrySubtitle, entryTitle, piPlan, piSubtitle, piTitle, planChip,
} from './accountParts';

export interface AccountMenuProps {
  account: Account | null;
  /** 兼容旧侧栏，账号变化只订阅快照。 */
  version?: number;
  initialOpen?: boolean;
}

export const accountPage = { reload: () => window.location.reload() };

type SwitchKind = 'agy' | 'codex' | 'codebuddy' | 'dsh' | 'pi';
export function AccountMenu({ account, initialOpen = false }: AccountMenuProps) {
  const [menuState, setMenuState] = useState<'open' | 'closed' | 'replaced'>(initialOpen ? 'open' : 'closed');
  const open = menuState === 'open';
  const vaultStatus = useVaultStatus();
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const wrapRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { mounted: present, leaving } = usePresence(open, menuRef);
  // 管理页替换了菜单；即使在退场计时结束前按 Esc，也不要重新挂载旧看板。
  const mounted = present && menuState !== 'replaced';
  const card = useAccountCard(open);
  const enabled = open || mounted;
  const snapshot = useAccountSnapshot(enabled);
  const lists = snapshot ? accountLists(snapshot, { forDisplay: true }) : null;
  const display = useMemo(() => snapshotDisplay(snapshot?.rows), [snapshot?.rows]);
  const { quotas, kiroBalances } = display;
  const close = useCallback(() => {
    setMenuState('closed');
    setError(null);
  }, []);
  useDismiss(open, wrapRef, close);

  const retry = useCallback(() => {
    setLoadError(null);
    void accountStore.ensure().catch(() => setLoadError('无法读取账号，请稍后重试。'));
  }, []);
  useEffect(() => {
    if (!enabled) return;
    setLoadError(null);
    // hook 已在同一次启用时启动首读。只跟踪该请求的失败，不因 clear 发布空快照而重读。
    if (accountStore.getSnapshot()) return;
    let observing = true;
    void accountStore.ensure().catch(() => {
      if (observing) setLoadError('无法读取账号，请稍后重试。');
    });
    return () => { observing = false; };
  }, [enabled]);
  useEffect(() => {
    if (!open) return;
    const id = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, [open]);

  const perform = useCallback(async (run: () => Promise<unknown>) => {
    setError(null);
    try {
      await run();
      return true;
    } catch {
      setError('操作未完成，请确认账号状态后重试。');
      return false;
    }
  }, []);

  const [client] = useState(createManageClient);
  const doSwitch = useCallback(async (family: SwitchKind, id: string) => {
    await perform(() => client.setActive(family, id));
  }, [client, perform]);

  const board = useMemo(() => !mounted || !lists ? [] : buildBoard({
    claude: lists.claude.list, ...display, now,
    agy: lists.agy.installed ? lists.agy.list : null,
    codex: lists.codex.installed || lists.codex.list.length ? lists.codex.list : null,
    codebuddy: lists.codebuddy.installed || lists.codebuddy.list.length ? lists.codebuddy.list : null,
    dsh: lists.dsh.installed || lists.dsh.list.length ? lists.dsh.list : null,
  }), [mounted, lists, display, now]);
  const vaultRow = vaultStatus ? vaultTone(vaultStatus) : null;
  const showManager = () => {
    setMenuState('replaced');
    triggerRef.current?.focus({ preventScroll: true });
    openManage();
    setError(null);
  };

  // 标题刷新只处理看板中的目标。限制并发；与行刷新共享在途集合，错误不改写样本时间。
  const [refreshing, setRefreshing] = useState(false);
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [refreshFailures, setRefreshFailures] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    // 暂停订阅保留失败提示；订阅期间清空身份或移除账号才清理相应记录。
    if (!refreshFailures.size || !enabled) return;
    if (!snapshot) { setRefreshFailures(new Set()); return; }
    for (const key of refreshFailures) {
      if (display.sources.has(key)) continue;
      setRefreshFailures(prev => new Set([...prev].filter(k => display.sources.has(k))));
      break;
    }
  }, [enabled, snapshot, display.sources, refreshFailures]);
  const flights = useRef(new Map<string, Promise<void>>());
  const refreshOne = useCallback(({ family, id }: AccountKey) => {
    const key = `${family}:${id}`;
    const active = flights.current.get(key);
    if (active) return active;
    const request = refreshAccount({ family, id }).then(() => {
      // 仅成功回执清除上一次失败，重复点击也等待同一结果。
      setRefreshFailures(prev => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }, error => {
      setRefreshFailures(prev => prev.has(key) ? prev : new Set(prev).add(key));
      throw error;
    }).finally(() => {
      flights.current.delete(key);
      setPending(new Set(flights.current.keys()));
    });
    flights.current.set(key, request);
    setPending(new Set(flights.current.keys()));
    return request;
  }, []);
  const { visibleBoard, boardFailed } = useMemo(() => {
    if (!pending.size && !refreshFailures.size) return { visibleBoard: board, boardFailed: false };
    let boardFailed = false;
    const visibleBoard = board.map(group => ({
      ...group,
      rows: group.rows.map(row => {
        if (!row.target) return row;
        const key = `${row.target.family}:${row.target.id}`;
        const busy = pending.has(key);
        const failed = refreshFailures.has(key);
        if (!busy && !failed) return row;
        boardFailed ||= failed;
        const issue = [busy && '刷新中…', failed && row.issue !== '刷新失败' && '刷新失败', row.issue].filter(Boolean).join(' · ');
        return { ...row, issue };
      }),
    }));
    return { visibleBoard, boardFailed };
  }, [board, pending, refreshFailures]);
  const refreshBoard = async () => {
    if (!snapshot) return retry();
    if (refreshing) return;
    setRefreshing(true);
    const targets = board.flatMap((g) => g.rows.flatMap((r) => r.target ? [r.target] : []));
    let next = 0;
    const worker = async () => {
      while (next < targets.length && menuRef.current) {
        const target = targets[next++];
        try { await refreshOne(target); }
        catch { /* 已按账号记录失败；继续刷新其他目标。 */ }
      }
    };
    try { await Promise.all([worker(), worker(), worker()]); }
    finally { setRefreshing(false); }
  };

  const hover = card.hover.key;
  const hovered = useMemo(() => {
    if (!hover) return;
    for (const group of board) {
      const row = group.rows.find(r => r.key === hover);
      if (row) return row.source;
    }
  }, [board, hover]);
  const current = hovered && !loginIssue(hovered, now) ? hovered : null;
  const cardClaude = current?.family === 'claude' && lists?.claude.list.find(a => a.id === current.id);
  const cardAgy = current?.family === 'agy' && lists?.agy.list.find(a => a.id === current.id);
  const cardCodex = current?.family === 'codex' && lists?.codex.list.find(a => a.id === current.id);
  const cardCodeBuddy = current?.family === 'codebuddy' && lists?.codebuddy.list.find(a => a.id === current.id);
  const cardDsh = current?.family === 'dsh' && lists?.dsh.list.find(a => a.id === current.id);
  const cardNote = (label: string, sample: Parameters<typeof quotaIssue>[0]) => {
    const issue = quotaIssue(sample);
    return issue && <div className="cz-scard__section cz-acctq__hint">{label} · {issue}
      {sample.fetchedAt != null && ` · 上次有效值 ${formatAbsoluteTime(sample.fetchedAt)}`}
    </div>;
  };
  const cardBody = cardClaude
    ? <ClaudeCardBody a={cardClaude} quota={quotas[cardClaude.id]} balance={kiroBalances[cardClaude.id]} now={now} />
    : cardAgy ? <AgyCardBody a={cardAgy} now={now} />
    : cardCodex ? <CodexCardBody a={cardCodex} now={now} />
    : cardCodeBuddy ? <CodeBuddyCardBody a={cardCodeBuddy} now={now} />
    : cardDsh ? <DshCardBody a={cardDsh} now={now} /> : null;
  const failure = snapshot ? error ?? (boardFailed ? '有账号刷新失败，请重试。' : null) : loadError;
  const notice = failure && <div role="alert" className="cz-sidebar__acct-note cz-sidebar__acct-note--error">
    {failure}{!snapshot && <button type="button" className="cz-acct-mgr__btn" onClick={retry}>重试</button>}
  </div>;

  return (
    <div className="cz-sidebar__account-wrap" ref={wrapRef}>
      <button
        type="button"
        ref={triggerRef}
        className={`cz-sidebar__account-main${open ? ' is-open' : ''}`}
        onClick={() => {
          if (open) close();
          else { setNow(Date.now()); setMenuState('open'); }
        }}
        aria-label="账户菜单"
        aria-haspopup="true"
        aria-expanded={open}
      >
        <AccountFace account={account} />
        <span className={`cz-sidebar__account-chev${open ? ' is-open' : ''}`} aria-hidden="true">
          <Icon name="chevron-up" size={14} />
        </span>
      </button>

      {mounted && (
        <div
          ref={menuRef}
          className={`cz-sidebar__menu cz-sidebar__menu--up cz-acct-menu cz-pop${leaving ? ' is-leaving' : ''}`}
          role="group"
          aria-label="账号"
          {...leavingProps(leaving)}
          style={{ '--pop-origin': 'bottom left', '--pop-dy': '4px' } as CSSProperties}
        >
          <QuotaBoard
            groups={visibleBoard}
            loading={!snapshot && !failure}
            updatedAt={boardUpdatedAt(board)}
            now={now}
            refreshing={refreshing}
            onRefresh={refreshBoard}
            card={card.bind}
            notice={notice}
            empty={!snapshot ? null : snapshot.rows.length ? (
              <div className="cz-qb-empty">
                <span className="cz-qb-empty__title">还没有选择要显示的账号</span>
                <span className="cz-qb-empty__desc">在管理账号里打开「在额度面板显示」</span>
              </div>
            ) : (
              <div className="cz-acct-pick-empty cz-acct-pick-empty--action">
                <span>没有可用的账号，可在「管理账号」中登录</span>
                <button type="button" className="cz-acct-empty-btn" onClick={showManager}>添加账号</button>
              </div>
            )}
            footer={
              <>
                {vaultRow && <VaultBoardFoot tone={vaultRow.tone} state={vaultRow.short} onClick={() => { close(); openVaultDialog(); }} />}
                <QuotaBoardFoot onClick={showManager} />
              </>
            }
          />
        </div>
      )}

      <AccountCardLayer ctrl={card}>{current && cardBody && <>
        <CardQuota.Provider value={current.unifiedQuota}>{cardBody}</CardQuota.Provider>
        {cardNote(current.family === 'codebuddy' ? '观测' : '额度', current.quota)}
        {current.family === 'codebuddy' && cardNote('积分', current.credits)}
      </>}</AccountCardLayer>

    </div>
  );
}
