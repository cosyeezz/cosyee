// 工具箱「邮件」：多个 IMAP 账号聚合只读阅读，数据来自服务端本地缓存（后台定时增量同步 + 模型整理）。
// 宽屏三栏：左栏智能分类 + 邮箱 + 底部管理 / 设置；中栏列表（AI 摘要、分类标签）；右栏正文（AI 卡片在上）。
// ≤1023px 左栏收成列表上方的芯片行；≤720px 列表与正文两级切换；≤600px 全屏。
// 数据源可注入（?dev=mail 预览页用假数据）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  KeepLoginItem,
  MailAccount,
  MailAccountInput,
  MailCategoryFilter,
  MailFillField,
  MailListResponse,
  MailMessage,
  MailOAuthJob,
  MailOAuthStart,
  MailPreset,
  MailRevealField,
  MailSettings,
  MailSummary,
  MailTestResult,
  ServerMsg,
} from '@cosyee/shared';
import { DEFAULT_MAIL_SETTINGS } from '@cosyee/shared';
import { api, socket } from '../../core/api';
import { openInPanel } from '../browser/links';
import { Icon, type IconName } from '../icons/Icon';
import { Badge, Button, Chip, IconButton, Select, TextField } from '../kit';
import { useMediaQuery } from '../layout/useMediaQuery';
import { useDismiss } from '../sidebar/useDismiss';
import { useFocusTrap } from '../sidebar/useFocusTrap';
import { inertLeaving, useAlwaysPresence } from '../twofa/motion';
import { MailAccounts } from './MailAccounts';
import { MailReader } from './MailReader';
import { MailSettingsView } from './MailSettings';
import { CATEGORY_META, listDate, senderName, syncedText } from './mailFormat';
import './MailPanel.css';

/** 窄屏邮箱下拉里「所有邮箱」的取值（下拉不接受空字符串） */
const ALL_ACCTS = '__all';

/** 把文本里与搜索词相同（不区分大小写）的片段包进 <mark>；无搜索词原样返回 */
function highlight(text: string, q: string): React.ReactNode {
  if (!q || !text) return text;
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  const out: React.ReactNode[] = [];
  let from = 0;
  let at = lower.indexOf(needle);
  if (at < 0) return text;
  while (at >= 0) {
    if (at > from) out.push(text.slice(from, at));
    out.push(<mark key={at} className="cz-mail-hl">{text.slice(at, at + needle.length)}</mark>);
    from = at + needle.length;
    at = lower.indexOf(needle, from);
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}

export interface MailListQuery {
  account?: string;
  category?: MailCategoryFilter;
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
  sync(account?: string): Promise<unknown>;
  settings(): Promise<MailSettings>;
  saveSettings(patch: Partial<MailSettings>): Promise<MailSettings>;
  oauthStart(input: { email: string; accountId?: string; proxy?: string }): Promise<MailOAuthStart>;
  oauthJob(jobId: string): Promise<MailOAuthJob>;
  attachmentUrl(id: string, index: number, download?: boolean): string;
  /** 查看加密凭据（按需调用，不预取） */
  reveal(id: string, field: MailRevealField): Promise<{ value: string }>;
  /** 填入内置浏览器当前焦点输入框 */
  fill(id: string, field: MailFillField, profile?: string): Promise<{ ok: true; host: string }>;
  /** 读取关联 2FA 条目当前动态码 */
  twoFaCode(id: string): Promise<{ code: string; remaining: number; period: number }>;
  /** 列出可关联的 2FA 条目（仅元数据） */
  twoFaEntries(): Promise<Array<{ id: string; issuer: string; account: string }>>;
  /** 读取保持登录条目列表 */
  keepLoginList(profile?: string): Promise<{ items: KeepLoginItem[] }>;
  /** 在内置浏览器中打开登录页 */
  openLoginPage(url: string): Promise<void>;
  /** 订阅服务端推送（mail.synced / browser.login.changed 等）；返回取消函数 */
  subscribe(l: (m: ServerMsg) => void): () => void;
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
  sync: (account) => api.mailSync(account),
  settings: () => api.mailSettings(),
  saveSettings: (p) => api.mailSaveSettings(p),
  oauthStart: (i) => api.mailOAuthStart(i),
  oauthJob: (id) => api.mailOAuthJob(id),
  attachmentUrl: (id, index, download) => api.mailAttachmentUrl(id, index, download),
  reveal: (id, field) => api.mailReveal(id, field),
  fill: (id, field, profile) => api.mailFill(id, field, profile),
  twoFaCode: (id) => api.twoFaCode(id),
  twoFaEntries: () =>
    api.twoFaData().then((d) => d.entries.map((e) => ({ id: e.id, issuer: e.issuer, account: e.account }))),
  keepLoginList: (profile) => api.keepLoginList(profile),
  openLoginPage: async (url) => {
    if (!openInPanel(url)) await api.browserOpen('default', url);
  },
  subscribe: (l) => socket.on(l),
};

export interface MailPanelProps {
  open: boolean;
  onClose: () => void;
  client?: MailClient;
  /** 打开后直接阅读这封（通知浮窗跳转） */
  initialMessageId?: string | null;
  /** 初始子视图（用于调试预览） */
  initialView?: View;
  /** modal：居中大模态（默认）；window：铺满独立窗口 */
  mode?: 'modal' | 'window';
  /** 模态模式下点「在独立窗口打开」（仅桌面客户端传入） */
  onPopout?: () => void;
  /** 独立窗口模式下点「放回应用内」 */
  onDock?: () => void;
}

const PAGE = 50;
const SYNC_WAIT_MS = 30_000;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

type ListState = {
  items: MailSummary[];
  total: number;
  hasMore: boolean;
  unread: Record<string, number>;
  errors: MailListResponse['errors'];
  counts: Partial<Record<MailCategoryFilter, number>>;
  syncedAt: Record<string, number>;
};

const EMPTY_LIST: ListState = { items: [], total: 0, hasMore: false, unread: {}, errors: [], counts: {}, syncedAt: {} };

const CATEGORIES: { id: MailCategoryFilter; name: string; icon: IconName }[] = [
  { id: 'all', name: '全部', icon: 'inbox' },
  { id: 'important', name: '重要', icon: 'star' },
  { id: 'code', name: '验证码', icon: 'key' },
  { id: 'bill', name: '账单', icon: 'file' },
  { id: 'subscription', name: '订阅', icon: 'bookmark' },
  { id: 'filtered', name: '已过滤', icon: 'eye-off' },
];

/** 打开本面板的按钮所在处：按下时不当作点外部 */
const TRIGGERS = 'cosyee-titlebar, [data-toolbox-trigger], .cz-shell__expand, .cz-mnotice';

type View = 'inbox' | 'accounts' | 'settings';

export default function MailPanel({
  open,
  onClose,
  client = defaultClient,
  initialMessageId,
  initialView = 'inbox',
  mode = 'modal',
  onPopout,
  onDock,
}: MailPanelProps) {
  const isWindow = mode === 'window';
  const panelRef = useRef<HTMLDivElement>(null);
  const { mounted, leaving } = useAlwaysPresence(isWindow ? true : open, panelRef, 140);
  const twoLevel = useMediaQuery('(max-width: 720px)');

  const [accounts, setAccounts] = useState<MailAccount[] | null>(null);
  const [presets, setPresets] = useState<MailPreset[]>([]);
  const [settings, setSettings] = useState<MailSettings>(DEFAULT_MAIL_SETTINGS);
  const [acctErr, setAcctErr] = useState<string | null>(null);
  const [view, setView] = useState<View>(initialView);
  const [reauthId, setReauthId] = useState<string | null>(null);

  const [acctFilter, setAcctFilter] = useState('');
  const [category, setCategory] = useState<MailCategoryFilter>('all');
  const [queryDraft, setQueryDraft] = useState('');
  const [query, setQuery] = useState('');
  const [list, setList] = useState<ListState>(EMPTY_LIST);
  const [listLoading, setListLoading] = useState(false);
  const [listErr, setListErr] = useState<string | null>(null);
  const [moreBusy, setMoreBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const reqSeq = useRef(0);
  /** 关着时收到同步完成：下次打开再读 */
  const stale = useRef(true);
  const loaded = useRef(false);

  const [selId, setSelId] = useState<string | null>(null);
  const [msg, setMsg] = useState<MailMessage | null>(null);
  const [msgLoading, setMsgLoading] = useState(false);
  const [msgErr, setMsgErr] = useState<string | null>(null);
  const [seenBusy, setSeenBusy] = useState(false);
  const msgSeq = useRef(0);

  useFocusTrap(panelRef, !isWindow && open && !leaving);
  useDismiss(!isWindow && open && !leaving, panelRef, onClose, { ignore: TRIGGERS });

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

  const listLimit = useRef(PAGE);
  const loadList = useCallback(
    async (o: { more?: boolean; limit?: number; quiet?: boolean } = {}) => {
      const seq = ++reqSeq.current;
      const limit = o.limit ?? PAGE;
      listLimit.current = limit;
      if (o.more) setMoreBusy(true);
      else if (!o.quiet) setListLoading(true);
      setListErr(null);
      try {
        const r = await client.list({
          account: acctFilter || undefined,
          category,
          q: query || undefined,
          limit,
          more: o.more,
        });
        if (seq !== reqSeq.current) return;
        stale.current = false;
        setList({
          items: r.items,
          total: r.total,
          hasMore: r.hasMore,
          unread: r.unread,
          errors: r.errors,
          counts: r.counts ?? {},
          syncedAt: r.syncedAt ?? {},
        });
      } catch (e) {
        if (seq === reqSeq.current) setListErr(errText(e));
      } finally {
        if (seq === reqSeq.current) {
          setListLoading(false);
          setMoreBusy(false);
        }
      }
    },
    [client, acctFilter, category, query],
  );

  // 打开面板：账号、预设、设置、列表并行读；已读过的不再重复请求
  useEffect(() => {
    if (!open) return;
    if (!loaded.current) {
      loaded.current = true;
      void loadAccounts().then((a) => {
        if (a && a.length === 0) setView('accounts');
      });
      void client.settings().then(setSettings, () => undefined);
    }
    if (stale.current) void loadList({ quiet: list.items.length > 0 });
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // 筛选 / 搜索变化时重读列表（首次由上面的打开流程负责）
  const firstFilter = useRef(true);
  useEffect(() => {
    if (firstFilter.current) {
      firstFilter.current = false;
      return;
    }
    if (open) void loadList();
  }, [acctFilter, category, query]); // eslint-disable-line react-hooks/exhaustive-deps

  // 服务端推送：同步完成后刷新列表（关着时记下，打开再读）
  const openRef = useRef(open);
  openRef.current = open;
  const loadListRef = useRef(loadList);
  loadListRef.current = loadList;
  useEffect(
    () =>
      client.subscribe((m) => {
        if (m.t !== 'mail.synced') return;
        setSyncing(false);
        if (openRef.current) void loadListRef.current({ quiet: true, limit: listLimit.current });
        else stale.current = true;
      }),
    [client],
  );

  useEffect(() => {
    if (!syncing) return;
    const t = window.setTimeout(() => setSyncing(false), SYNC_WAIT_MS);
    return () => window.clearTimeout(t);
  }, [syncing]);

  // 搜索框停止输入 400ms 后生效
  useEffect(() => {
    const t = window.setTimeout(() => setQuery(queryDraft.trim()), 400);
    return () => window.clearTimeout(t);
  }, [queryDraft]);

  const clearSearch = useCallback(() => {
    setQueryDraft('');
    setQuery('');
  }, []);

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

  // 通知浮窗跳转：打开指定邮件
  useEffect(() => {
    if (!open || !initialMessageId) return;
    setView('inbox');
    void openMessage(initialMessageId);
  }, [open, initialMessageId, openMessage]);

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

  const syncNow = async () => {
    setSyncing(true);
    try {
      await client.sync(acctFilter || undefined);
    } catch (e) {
      setSyncing(false);
      setListErr(errText(e));
    }
  };

  const acctById = useMemo(() => new Map((accounts ?? []).map((a) => [a.id, a])), [accounts]);
  const totalUnread = useMemo(() => Object.values(list.unread).reduce((s, n) => s + n, 0), [list.unread]);
  const lastSync = useMemo(() => Math.max(0, ...Object.values(list.syncedAt)), [list.syncedAt]);
  const canMore = !query && (list.items.length < list.total || list.hasMore);
  const loadMore = () => void loadList({ limit: list.items.length + PAGE, more: list.items.length >= list.total });

  const closeReader = () => {
    msgSeq.current++;
    setSelId(null);
    setMsg(null);
    setMsgErr(null);
    setMsgLoading(false);
  };

  const pickAcct = (id: string) => {
    if (id === acctFilter) return;
    setAcctFilter(id);
    setList((l) => ({ ...l, items: [] }));
  };
  const pickCategory = (id: MailCategoryFilter) => {
    if (id === category) return;
    setCategory(id);
    setList((l) => ({ ...l, items: [] }));
  };

  const saveSettings = async (patch: Partial<MailSettings>) => {
    const next = await client.saveSettings(patch);
    setSettings(next);
    return next;
  };

  if (!mounted) return null;

  const hasAccounts = !!accounts && accounts.length > 0;
  const showReader = !twoLevel || !!selId;
  const showList = !twoLevel || !selId;
  const subtitle = accounts == null
    ? '读取中…'
    : accounts.length === 0
      ? '还没有添加邮箱'
      : [
          `${accounts.length} 个邮箱`,
          totalUnread ? `${totalUnread} 封未读` : '',
          syncing ? '正在同步…' : lastSync ? syncedText(lastSync) : '',
        ].filter(Boolean).join(' · ');
  const title = view === 'accounts' ? '邮箱账号' : view === 'settings' ? '邮件设置' : '邮件';
  const reauthAccounts = (accounts ?? []).filter((a) => a.needsReauth);

  const accountRows = (accounts ?? []).map((a) => ({ id: a.id, name: a.label || a.email, color: a.color, unread: list.unread[a.id] ?? 0, warn: !!a.needsReauth || list.errors.some((e) => e.accountId === a.id) }));

  return createPortal(
    <div className={`cz-mail-scrim${isWindow ? ' is-window' : ''}${leaving ? ' is-leaving' : ''}`}>
      <div
        ref={panelRef}
        className={`cz-mail${isWindow ? ' is-window' : ''}${leaving ? ' is-leaving' : ''}`}
        role={isWindow ? 'main' : 'dialog'}
        aria-modal={isWindow ? undefined : true}
        aria-label="邮件"
        data-view={view}
        {...inertLeaving(leaving)}
      >
        <header className="cz-mail-head">
          {view !== 'inbox' && hasAccounts ? (
            <IconButton onClick={() => setView('inbox')} title="返回收件箱" aria-label="返回收件箱"><Icon name="arrow-left" size={16} /></IconButton>
          ) : (
            <span className="cz-mail-head__ic" aria-hidden="true"><Icon name="mail" size={18} /></span>
          )}
          <div className="cz-mail-head__info">
            <div className="cz-mail-head__title">{title}</div>
            {view === 'inbox' && <div className="cz-mail-head__sub">{subtitle}</div>}
          </div>
          {view === 'inbox' && hasAccounts && (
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
                  // Esc 先清空搜索；框已空时才交给面板关闭
                  if (e.key === 'Escape' && (queryDraft || query)) {
                    e.preventDefault();
                    e.stopPropagation();
                    clearSearch();
                  }
                }}
                prefix={<Icon name="search" size={14} />}
              />
            </div>
          )}
          {view === 'inbox' && hasAccounts && (
            <IconButton onClick={() => void syncNow()} title="立即同步" aria-label="立即同步" disabled={syncing} className={syncing ? 'cz-mail-spin' : undefined}>
              <Icon name="refresh" size={15} />
            </IconButton>
          )}
          {view === 'inbox' && hasAccounts && (
            <>
              {/* 宽屏在侧栏底部；窄屏侧栏收起，入口放到头部 */}
              <IconButton className="cz-mail-head__narrow" onClick={() => setView('accounts')} title="管理邮箱" aria-label="管理邮箱"><Icon name="users" size={15} /></IconButton>
              <IconButton className="cz-mail-head__narrow" onClick={() => setView('settings')} title="邮件设置" aria-label="邮件设置"><Icon name="settings" size={15} /></IconButton>
            </>
          )}
          {isWindow ? (
            onDock && (
              <IconButton onClick={onDock} title="放回应用内" aria-label="放回应用内打开邮件">
                <Icon name="dock-in" size={15} />
              </IconButton>
            )
          ) : (
            onPopout && (
              <IconButton onClick={onPopout} title="在独立窗口打开" aria-label="在独立窗口打开邮件">
                <Icon name="pop-out" size={15} />
              </IconButton>
            )
          )}
          {/* 子页（邮箱账号 / 设置）的关闭只退回收件箱，不关整个邮件面板 */}
          {view !== 'inbox' && hasAccounts ? (
            <IconButton onClick={() => setView('inbox')} title="返回收件箱" aria-label="关闭并返回收件箱"><Icon name="close" size={16} /></IconButton>
          ) : (
            <IconButton onClick={onClose} title={isWindow ? '关闭窗口' : '关闭'} aria-label={isWindow ? '关闭邮件窗口' : '关闭邮件'}><Icon name="close" size={16} /></IconButton>
          )}
        </header>

        {view === 'settings' ? (
          <div className="cz-mail-body cz-mail-body--page">
            <MailSettingsView settings={settings} onSave={saveSettings} />
          </div>
        ) : view === 'accounts' || !accounts ? (
          <div className="cz-mail-body cz-mail-body--page">
            {acctErr && <div className="cz-mail-err cz-mail-banner" role="alert">{acctErr}</div>}
            {accounts && (
              <MailAccounts
                client={client}
                accounts={accounts}
                presets={presets}
                startAdding={accounts.length === 0}
                reauthId={reauthId}
                onChanged={() => {
                  setReauthId(null);
                  void loadAccounts().then((a) => {
                    if (a && a.length > 0) {
                      stale.current = true;
                      void loadList();
                      setView('inbox');
                    }
                  });
                }}
              />
            )}
          </div>
        ) : (
          <div className={`cz-mail-body${twoLevel && selId ? ' is-reading' : ''}`}>
            <nav className="cz-mail-side" aria-label="邮件筛选">
              <div className="cz-mail-side__group" role="group" aria-label="智能分类">
                {CATEGORIES.map((c) => {
                  const n = list.counts[c.id];
                  return (
                    <button
                      key={c.id}
                      type="button"
                      className="cz-mail-nav"
                      aria-pressed={category === c.id}
                      data-cat={c.id}
                      onClick={() => pickCategory(c.id)}
                    >
                      <span className="cz-mail-nav__ic" aria-hidden="true"><Icon name={c.icon} size={14} /></span>
                      <span className="cz-mail-nav__name">{c.name}</span>
                      {!!n && <span className="cz-mail-nav__n">{n}</span>}
                    </button>
                  );
                })}
              </div>

              <div className="cz-mail-side__label">邮箱</div>
              <div className="cz-mail-side__group" role="group" aria-label="按邮箱筛选">
                {[{ id: '', name: '所有邮箱', color: '', unread: totalUnread, warn: false }, ...accountRows].map((f) => (
                  <button
                    key={f.id || 'any'}
                    type="button"
                    className="cz-mail-nav"
                    aria-pressed={acctFilter === f.id}
                    onClick={() => pickAcct(f.id)}
                    style={f.color ? ({ '--acct': f.color } as React.CSSProperties) : undefined}
                    title={f.warn ? '连接异常' : undefined}
                  >
                    <span className="cz-mail-nav__ic" aria-hidden="true">
                      {f.color ? <span className="cz-mail-acct__dot" /> : <Icon name="mail" size={14} />}
                    </span>
                    <span className="cz-mail-nav__name">{f.name}</span>
                    {f.warn ? <span className="ui-status-dot ui-status-dot--warn" aria-label="连接异常" /> : f.unread > 0 && <span className="cz-mail-nav__n">{f.unread}</span>}
                  </button>
                ))}
              </div>

              <div className="cz-mail-side__foot">
                <button type="button" className="cz-mail-nav" onClick={() => setView('accounts')}>
                  <span className="cz-mail-nav__ic" aria-hidden="true"><Icon name="users" size={14} /></span>
                  <span className="cz-mail-nav__name">管理邮箱</span>
                </button>
                <button type="button" className="cz-mail-nav" onClick={() => setView('settings')}>
                  <span className="cz-mail-nav__ic" aria-hidden="true"><Icon name="settings" size={14} /></span>
                  <span className="cz-mail-nav__name">设置</span>
                </button>
              </div>
            </nav>

            {showList && (
              <section className="cz-mail-list" aria-label="邮件列表" aria-busy={listLoading}>
                <div className="cz-mail-chips" role="toolbar" aria-label="邮件筛选">
                  <Select
                    size="sm"
                    className="cz-mail-chips__acct"
                    aria-label="按邮箱筛选"
                    value={acctFilter || ALL_ACCTS}
                    options={[{ value: ALL_ACCTS, label: '所有邮箱' }, ...accountRows.map((f) => ({ value: f.id, label: f.name }))]}
                    onValueChange={(v) => pickAcct(v === ALL_ACCTS ? '' : v)}
                  />
                  <span className="cz-mail-chips__sep" aria-hidden="true" />
                  {CATEGORIES.map((c) => (
                    <Chip key={c.id} size="sm" selected={category === c.id} aria-pressed={category === c.id} onClick={() => pickCategory(c.id)}>
                      {c.name}
                      {!!list.counts[c.id] && <span className="cz-mail-nav__n">{list.counts[c.id]}</span>}
                    </Chip>
                  ))}
                </div>

                {reauthAccounts.length > 0 && (
                  <div className="cz-mail-banner cz-mail-banner--warn" role="alert">
                    <span>{reauthAccounts.map((a) => a.label || a.email).join('、')} 的微软登录已失效</span>
                    <Button size="sm" variant="ghost" onClick={() => { setReauthId(reauthAccounts[0].id); setView('accounts'); }}>重新登录</Button>
                  </div>
                )}
                {list.errors.filter((er) => !acctById.get(er.accountId)?.needsReauth).length > 0 && (
                  <div className="cz-mail-banner" role="alert">
                    {list.errors.filter((er) => !acctById.get(er.accountId)?.needsReauth).map((er) => (
                      <div key={er.accountId} className="cz-mail-err">
                        <b>{acctById.get(er.accountId)?.label || acctById.get(er.accountId)?.email || er.accountId}</b>：{er.message}
                      </div>
                    ))}
                  </div>
                )}

                {query && (
                  <div className="cz-mail-searchbar" role="status" aria-live="polite">
                    <Icon name={listLoading ? 'refresh' : 'search'} size={13} className={listLoading ? 'cz-mail-spin' : undefined} />
                    <span className="cz-mail-searchbar__text">
                      {listLoading ? (
                        <>正在搜索「<b>{query}</b>」…</>
                      ) : (
                        <>「<b>{query}</b>」的结果 · {list.total} 封{list.errors.length > 0 ? '（部分邮箱未能搜索）' : ''}</>
                      )}
                    </span>
                    <Button size="sm" variant="ghost" onClick={clearSearch}>清除搜索</Button>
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
                          <span className="ui-skeleton cz-mail-skel--short" />
                        </div>
                      ))}
                    </div>
                  ) : list.items.length === 0 ? (
                    <div className="cz-mail-blank">
                      <span className="cz-mail-blank__ic"><Icon name={query ? 'search' : CATEGORIES.find((c) => c.id === category)?.icon ?? 'inbox'} size={22} /></span>
                      <div className="cz-mail-blank__sub">
                        {query ? `没有找到「${query}」相关的邮件` : category === 'all' ? '收件箱是空的' : `没有${CATEGORIES.find((c) => c.id === category)?.name}邮件`}
                      </div>
                    </div>
                  ) : (
                    <ul className={`cz-mail-items${listLoading && query ? ' is-stale' : ''}`}>
                      {list.items.map((it) => {
                        const a = acctById.get(it.accountId);
                        const cat = it.ai ? CATEGORY_META[it.ai.category] : null;
                        const line = it.ai?.summary || it.snippet;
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
                                <span className="cz-mail-item__from">{highlight(senderName(it.from), query)}</span>
                                {it.hasAttachments && <Icon name="paperclip" size={12} className="cz-mail-item__clip" />}
                                <span className="cz-mail-item__date">{listDate(it.date)}</span>
                              </span>
                              <span className="cz-mail-item__subject">{it.subject ? highlight(it.subject, query) : '（无主题）'}</span>
                              {(line || cat?.tag) && (
                                <span className="cz-mail-item__row cz-mail-item__row--ai">
                                  {cat?.tag && <Badge variant={cat.tone}>{cat.name}</Badge>}
                                  {it.ai?.codes[0] && <span className="cz-mail-item__code">{it.ai.codes[0].value}</span>}
                                  {line && <span className="cz-mail-item__sum">{highlight(line, query)}</span>}
                                </span>
                              )}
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
                remoteDefault={settings.remoteImages}
                attachmentUrl={client.attachmentUrl}
                twoFaCode={client.twoFaCode}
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
