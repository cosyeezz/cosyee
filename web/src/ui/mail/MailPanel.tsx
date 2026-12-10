// 工具箱「邮件」：多个 IMAP 账号聚合只读阅读。
// 宽屏三栏（账号筛选 / 列表 / 正文）；≤1023px 账号筛选收成列表上方的芯片行；≤720px 列表与正文两级切换。
// 账号管理在面板内切换视图（MailAccounts）。数据源可注入（?dev=mail 预览页用假数据）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { MailAccount, MailAccountInput, MailListResponse, MailMessage, MailPreset, MailSummary, MailTestResult } from '@cosyee/shared';
import { api } from '../../core/api';
import { Icon } from '../icons/Icon';
import { Button, IconButton, TextField } from '../kit';
import { useMediaQuery } from '../layout/useMediaQuery';
import { useDismiss } from '../sidebar/useDismiss';
import { useFocusTrap } from '../sidebar/useFocusTrap';
import { inertLeaving, useAlwaysPresence } from '../twofa/motion';
import { MailAccounts } from './MailAccounts';
import { MailReader } from './MailReader';
import { listDate, senderName } from './mailFormat';
import './MailPanel.css';

export interface MailListQuery {
  account?: string;
  q?: string;
  offset?: number;
  limit?: number;
  refresh?: boolean;
  more?: boolean;
}

export interface MailClient {
  accounts(): Promise<MailAccount[]>;
  presets(): Promise<MailPreset[]>;
  add(input: MailAccountInput): Promise<MailAccount>;
  update(id: string, input: Partial<MailAccountInput>): Promise<MailAccount>;
  remove(id: string): Promise<unknown>;
  test(input: MailAccountInput & { id?: string }): Promise<MailTestResult>;
  list(o: MailListQuery): Promise<MailListResponse>;
  message(id: string): Promise<MailMessage>;
  setSeen(id: string, seen: boolean): Promise<unknown>;
}

const defaultClient: MailClient = {
  accounts: () => api.mailAccounts(),
  presets: () => api.mailPresets(),
  add: (i) => api.mailAddAccount(i),
  update: (id, i) => api.mailUpdateAccount(id, i),
  remove: (id) => api.mailRemoveAccount(id),
  test: (i) => api.mailTestAccount(i),
  list: (o) => api.mailList(o),
  message: (id) => api.mailMessage(id),
  setSeen: (id, seen) => api.mailSetSeen(id, seen),
};

export interface MailPanelProps {
  open: boolean;
  onClose: () => void;
  client?: MailClient;
}

const PAGE = 50;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

type ListState = {
  items: MailSummary[];
  total: number;
  hasMore: boolean;
  unread: Record<string, number>;
  errors: MailListResponse['errors'];
};

const EMPTY_LIST: ListState = { items: [], total: 0, hasMore: false, unread: {}, errors: [] };

/** 打开本面板的按钮所在处：按下时不当作点外部 */
const TRIGGERS = 'cosyee-titlebar, [data-toolbox-trigger], .cz-shell__expand';

export default function MailPanel({ open, onClose, client = defaultClient }: MailPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const { mounted, leaving } = useAlwaysPresence(open, panelRef, 140);
  const twoLevel = useMediaQuery('(max-width: 720px)');

  const [accounts, setAccounts] = useState<MailAccount[] | null>(null);
  const [presets, setPresets] = useState<MailPreset[]>([]);
  const [acctErr, setAcctErr] = useState<string | null>(null);
  const [view, setView] = useState<'inbox' | 'accounts'>('inbox');

  const [filter, setFilter] = useState('');
  const [queryDraft, setQueryDraft] = useState('');
  const [query, setQuery] = useState('');
  const [list, setList] = useState<ListState>(EMPTY_LIST);
  const [listLoading, setListLoading] = useState(false);
  const [listErr, setListErr] = useState<string | null>(null);
  const [moreBusy, setMoreBusy] = useState(false);
  const reqSeq = useRef(0);

  const [selId, setSelId] = useState<string | null>(null);
  const [msg, setMsg] = useState<MailMessage | null>(null);
  const [msgLoading, setMsgLoading] = useState(false);
  const [msgErr, setMsgErr] = useState<string | null>(null);
  const [seenBusy, setSeenBusy] = useState(false);
  const msgSeq = useRef(0);

  useFocusTrap(panelRef, open && !leaving);
  useDismiss(open && !leaving, panelRef, onClose, { ignore: TRIGGERS });

  const loadAccounts = useCallback(async () => {
    try {
      const [a, p] = await Promise.all([client.accounts(), client.presets()]);
      setAccounts(a);
      setPresets(p);
      setAcctErr(null);
      return a;
    } catch (e) {
      setAcctErr(errText(e));
      setAccounts((old) => old ?? []);
      return null;
    }
  }, [client]);

  const loadList = useCallback(
    async (o: { refresh?: boolean; more?: boolean; limit?: number } = {}) => {
      const seq = ++reqSeq.current;
      if (o.more) setMoreBusy(true);
      else setListLoading(true);
      setListErr(null);
      try {
        const r = await client.list({
          account: filter || undefined,
          q: query || undefined,
          limit: o.limit ?? PAGE,
          refresh: o.refresh,
          more: o.more,
        });
        if (seq !== reqSeq.current) return;
        setList({ items: r.items, total: r.total, hasMore: r.hasMore, unread: r.unread, errors: r.errors });
      } catch (e) {
        if (seq === reqSeq.current) setListErr(errText(e));
      } finally {
        if (seq === reqSeq.current) {
          setListLoading(false);
          setMoreBusy(false);
        }
      }
    },
    [client, filter, query],
  );

  // 打开面板：读账号；没有账号直接进账号管理
  useEffect(() => {
    if (!open) return;
    void loadAccounts().then((a) => {
      if (a && a.length === 0) setView('accounts');
    });
  }, [open, loadAccounts]);

  // 筛选 / 搜索变化时重读列表
  useEffect(() => {
    if (!open || view !== 'inbox' || !accounts?.length) return;
    void loadList();
  }, [open, view, accounts, loadList]);

  // 搜索框停止输入 400ms 后生效
  useEffect(() => {
    const t = window.setTimeout(() => setQuery(queryDraft.trim()), 400);
    return () => window.clearTimeout(t);
  }, [queryDraft]);

  const openMessage = useCallback(
    async (id: string) => {
      const seq = ++msgSeq.current;
      setSelId(id);
      setMsg(null);
      setMsgErr(null);
      setMsgLoading(true);
      try {
        const m = await client.message(id);
        if (seq !== msgSeq.current) return;
        setMsg(m);
        // 打开即已读（服务端同时加 \Seen），本地同步列表与未读数
        setList((l) => {
          const it = l.items.find((x) => x.id === id);
          if (!it || it.seen) return l;
          const unread = { ...l.unread };
          if (unread[it.accountId]) unread[it.accountId] = Math.max(0, unread[it.accountId] - 1);
          return { ...l, unread, items: l.items.map((x) => (x.id === id ? { ...x, seen: true } : x)) };
        });
      } catch (e) {
        if (seq === msgSeq.current) setMsgErr(errText(e));
      } finally {
        if (seq === msgSeq.current) setMsgLoading(false);
      }
    },
    [client],
  );

  const toggleSeen = useCallback(
    async (seen: boolean) => {
      if (!msg) return;
      setSeenBusy(true);
      try {
        await client.setSeen(msg.id, seen);
        setMsg((m) => (m && m.id === msg.id ? { ...m, seen } : m));
        setList((l) => {
          const it = l.items.find((x) => x.id === msg.id);
          const unread = { ...l.unread };
          if (it && it.seen !== seen && unread[it.accountId] !== undefined) unread[it.accountId] = Math.max(0, unread[it.accountId] + (seen ? -1 : 1));
          return { ...l, unread, items: l.items.map((x) => (x.id === msg.id ? { ...x, seen } : x)) };
        });
      } catch (e) {
        setMsgErr(errText(e));
      } finally {
        setSeenBusy(false);
      }
    },
    [client, msg],
  );

  const acctById = useMemo(() => new Map((accounts ?? []).map((a) => [a.id, a])), [accounts]);
  const totalUnread = useMemo(() => Object.values(list.unread).reduce((s, n) => s + n, 0), [list.unread]);
  const canMore = !query && (list.items.length < list.total || list.hasMore);
  const loadMore = () => void loadList({ limit: list.items.length + PAGE, more: list.items.length >= list.total });

  const closeReader = () => {
    msgSeq.current++;
    setSelId(null);
    setMsg(null);
    setMsgErr(null);
    setMsgLoading(false);
  };

  const pickFilter = (id: string) => {
    if (id === filter) return;
    setFilter(id);
    setList(EMPTY_LIST);
  };

  if (!mounted) return null;

  const showReader = !twoLevel || !!selId;
  const showList = !twoLevel || !selId;
  const subtitle = accounts == null
    ? '读取中…'
    : accounts.length === 0
      ? '还没有添加邮箱'
      : `${accounts.length} 个邮箱${totalUnread ? ` · ${totalUnread} 封未读` : ''}`;

  const filters = [{ id: '', name: '全部', color: '', unread: totalUnread }, ...(accounts ?? []).map((a) => ({ id: a.id, name: a.label || a.email, color: a.color, unread: list.unread[a.id] ?? 0 }))];

  return createPortal(
    <div className={`cz-mail-scrim${leaving ? ' is-leaving' : ''}`}>
      <div
        ref={panelRef}
        className={`cz-mail${leaving ? ' is-leaving' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label="邮件"
        data-view={view}
        {...inertLeaving(leaving)}
      >
        <header className="cz-mail-head">
          {view === 'accounts' && accounts && accounts.length > 0 ? (
            <IconButton onClick={() => setView('inbox')} title="返回收件箱" aria-label="返回收件箱"><Icon name="arrow-left" size={16} /></IconButton>
          ) : (
            <span className="cz-mail-head__ic"><Icon name="mail" size={18} /></span>
          )}
          <div className="cz-mail-head__info">
            <div className="cz-mail-head__title">{view === 'accounts' ? '邮箱账号' : '邮件'}</div>
            <div className="cz-mail-head__sub">{subtitle}</div>
          </div>
          {view === 'inbox' && accounts && accounts.length > 0 && (
            <div className="cz-mail-head__search">
              <TextField
                size="sm"
                type="search"
                placeholder="搜索邮件"
                aria-label="搜索邮件"
                value={queryDraft}
                onChange={(e) => setQueryDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') setQuery(queryDraft.trim());
                }}
                prefix={<Icon name="search" size={14} />}
              />
            </div>
          )}
          {view === 'inbox' && accounts && accounts.length > 0 && (
            <>
              <IconButton onClick={() => void loadList({ refresh: true, limit: Math.max(PAGE, list.items.length) })} title="刷新" aria-label="刷新" disabled={listLoading}>
                <Icon name="refresh" size={15} />
              </IconButton>
              <IconButton onClick={() => setView('accounts')} title="管理邮箱" aria-label="管理邮箱">
                <Icon name="settings" size={15} />
              </IconButton>
            </>
          )}
          <IconButton onClick={onClose} title="关闭" aria-label="关闭邮件"><Icon name="close" size={16} /></IconButton>
        </header>

        {view === 'accounts' || !accounts ? (
          <div className="cz-mail-body cz-mail-body--accts">
            {acctErr && <div className="cz-mail-err cz-mail-banner" role="alert">{acctErr}</div>}
            {accounts && (
              <MailAccounts
                client={client}
                accounts={accounts}
                presets={presets}
                startAdding={accounts.length === 0}
                onChanged={() => {
                  void loadAccounts().then((a) => {
                    if (a && a.length > 0) {
                      setList(EMPTY_LIST);
                      setView('inbox');
                    }
                  });
                }}
              />
            )}
          </div>
        ) : (
          <div className={`cz-mail-body${twoLevel && selId ? ' is-reading' : ''}`}>
            <nav className="cz-mail-side" aria-label="按邮箱筛选">
              {filters.map((f) => (
                <button
                  key={f.id || 'all'}
                  type="button"
                  className="cz-mail-side__item"
                  aria-pressed={filter === f.id}
                  onClick={() => pickFilter(f.id)}
                  style={f.color ? ({ '--acct': f.color } as React.CSSProperties) : undefined}
                >
                  {f.color ? <span className="cz-mail-acct__dot" aria-hidden="true" /> : <Icon name="inbox" size={14} />}
                  <span className="cz-mail-side__name">{f.name}</span>
                  {f.unread > 0 && <span className="cz-mail-side__n">{f.unread}</span>}
                </button>
              ))}
            </nav>

            {showList && (
              <section className="cz-mail-list" aria-label="邮件列表" aria-busy={listLoading}>
                <div className="cz-mail-chips" role="toolbar" aria-label="按邮箱筛选">
                  {filters.map((f) => (
                    <button
                      key={f.id || 'all'}
                      type="button"
                      className="cz-mail-chips__item"
                      aria-pressed={filter === f.id}
                      onClick={() => pickFilter(f.id)}
                      style={f.color ? ({ '--acct': f.color } as React.CSSProperties) : undefined}
                    >
                      {f.color && <span className="cz-mail-acct__dot" aria-hidden="true" />}
                      <span className="cz-mail-chips__name">{f.name}</span>
                      {f.unread > 0 && <span className="cz-mail-side__n">{f.unread}</span>}
                    </button>
                  ))}
                </div>

                {list.errors.length > 0 && (
                  <div className="cz-mail-banner" role="alert">
                    {list.errors.map((er) => (
                      <div key={er.accountId} className="cz-mail-err">
                        <b>{acctById.get(er.accountId)?.label || acctById.get(er.accountId)?.email || er.accountId}</b>：{er.message}
                      </div>
                    ))}
                  </div>
                )}

                <div className="cz-mail-list__scroll">
                  {listErr ? (
                    <div className="cz-mail-blank" role="alert">
                      <div className="cz-mail-blank__title">读取失败</div>
                      <div className="cz-mail-err">{listErr}</div>
                      <Button size="sm" variant="neutral" onClick={() => void loadList()}>重试</Button>
                    </div>
                  ) : listLoading && list.items.length === 0 ? (
                    <div className="cz-mail-list__skel" aria-label="正在读取">
                      {Array.from({ length: 7 }, (_, i) => (
                        <div key={i} className="cz-mail-skelrow">
                          <span className="ui-skeleton cz-mail-skel--from" />
                          <span className="ui-skeleton cz-mail-skel--line" />
                        </div>
                      ))}
                    </div>
                  ) : list.items.length === 0 ? (
                    <div className="cz-mail-blank">
                      <span className="cz-mail-blank__ic"><Icon name={query ? 'search' : 'inbox'} size={22} /></span>
                      <div className="cz-mail-blank__sub">{query ? `没有找到「${query}」相关的邮件` : '收件箱是空的'}</div>
                    </div>
                  ) : (
                    <ul className="cz-mail-items">
                      {list.items.map((it) => {
                        const a = acctById.get(it.accountId);
                        return (
                          <li key={it.id}>
                            <button
                              type="button"
                              className={`cz-mail-item${it.seen ? '' : ' is-unread'}`}
                              aria-current={selId === it.id ? 'true' : undefined}
                              onClick={() => void openMessage(it.id)}
                              style={a ? ({ '--acct': a.color } as React.CSSProperties) : undefined}
                            >
                              <span className="cz-mail-item__row">
                                <span className="cz-mail-acct__dot" title={a ? a.label || a.email : undefined} aria-hidden="true" />
                                <span className="cz-mail-item__from">{senderName(it.from)}</span>
                                {it.hasAttachments && <Icon name="paperclip" size={12} className="cz-mail-item__clip" />}
                                <span className="cz-mail-item__date">{listDate(it.date)}</span>
                              </span>
                              <span className="cz-mail-item__subject">{it.subject || '（无主题）'}</span>
                              {!it.seen && <span className="cz-mail-sr">未读</span>}
                            </button>
                          </li>
                        );
                      })}
                      {canMore && (
                        <li className="cz-mail-items__more">
                          <Button size="sm" variant="ghost" loading={moreBusy || (listLoading && list.items.length > 0)} onClick={loadMore}>加载更多</Button>
                        </li>
                      )}
                    </ul>
                  )}
                </div>
              </section>
            )}

            {showReader && (
              <MailReader
                message={msg}
                loading={msgLoading}
                error={msgErr}
                account={msg ? acctById.get(msg.accountId) : undefined}
                onBack={twoLevel ? closeReader : undefined}
                onToggleSeen={(s) => void toggleSeen(s)}
                seenBusy={seenBusy}
                onRetry={() => selId && void openMessage(selId)}
              />
            )}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
