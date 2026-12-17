import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  MailAccount, MailBatchFilter, MailBatchRequest, MailBatchResult, MailCategoryFilter,
  MailListResponse, MailMessage, MailPreset, MailSettings, MailSettingsPatch, MailSummary,
} from '@cosyee/shared';
import { DEFAULT_MAIL_SETTINGS } from '@cosyee/shared';
import type { HubTabContext } from '../vault/hub/VaultHub';
import type { MenuEntry } from '../menus/Menu';
import type { MailBatchTarget } from './MailBatchDialog';
import type { MailClient, View } from './mailClient';
import { senderName, syncedText } from './mailFormat';
import {
  EMPTY_SELECTION,
  clearSelectionOnFilterChange,
  enterSelection,
  exitSelection,
  selectAllLoaded,
  syncSelectionWithItems,
  toggleSelect,
  type MailSelectionState,
} from './mailSelection';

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
  archivedCount: number;
};

const EMPTY_LIST: ListState = {
  items: [],
  total: 0,
  hasMore: false,
  unread: {},
  errors: [],
  counts: {},
  syncedAt: {},
  archivedCount: 0,
};


export function useMailData(ctx: HubTabContext, client: MailClient, initialView: View = 'inbox', initialSelectMode = false) {
  const { target, consumeTarget, registerActions } = ctx;
  const open = !ctx.gate.locked;
  const [digestSeq, setDigestSeq] = useState(0);
  const [accounts, setAccounts] = useState<MailAccount[] | null>(null);
  const [presets, setPresets] = useState<MailPreset[]>([]);
  const [settings, setSettings] = useState<MailSettings>(DEFAULT_MAIL_SETTINGS);
  const [acctErr, setAcctErr] = useState<string | null>(null);
  const [view, setView] = useState<View>(initialView);
  const [digestTarget, setDigestTarget] = useState<string | null>(null);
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
  /** 正在重新整理的邮件 id：收到 mail.synced 后重读，有结果才结束 */
  const [retriaging, setRetriaging] = useState<string | null>(null);
  const [retriageErr, setRetriageErr] = useState<string | null>(null);
  const retriagingRef = useRef(retriaging);
  retriagingRef.current = retriaging;
  const msgSeq = useRef(0);

  // 多选与批量
  const [sel, setSel] = useState<MailSelectionState>(() =>
    initialSelectMode ? enterSelection(EMPTY_SELECTION) : EMPTY_SELECTION,
  );
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchNotice, setBatchNotice] = useState<{ tone: 'ok' | 'warn' | 'err'; text: string } | null>(null);
  const [batchDialog, setBatchDialog] = useState<MailBatchTarget | null>(null);
  const [rowMenu, setRowMenu] = useState<{
    item: MailSummary;
    at?: { x: number; y: number };
    anchor?: HTMLElement | null;
  } | null>(null);


  // 解锁重试可能发生在旧标签已卸载之后，不能继续旧会话的凭据操作。
  const active = useRef(false);
  const syncRun = useRef<{ controller: AbortController; timer: number; waitingList: boolean } | null>(null);
  const finishSync = useCallback(() => {
    const run = syncRun.current;
    if (!run) return;
    syncRun.current = null;
    window.clearTimeout(run.timer);
    run.controller.abort();
    if (active.current) setSyncing(false);
  }, []);
  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      finishSync();
      reqSeq.current++;
      msgSeq.current++;
      stale.current = true;
    };
  }, [finishSync]);
  const withUnlock: typeof ctx.gate.withUnlock = useCallback(async <T>(fn: () => Promise<T>) => {
    const check = () => {
      if (!active.current) throw new DOMException('邮件已关闭', 'AbortError');
    };
    const result = await ctx.gate.withUnlock(() => { check(); return fn(); });
    check();
    return result;
  }, [ctx.gate.withUnlock]);

  const loadAccounts = useCallback(async () => {
    if (!active.current) return null;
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
      if (!active.current) return;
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
        setList(prev => ({
          items: r.items,
          total: r.total,
          hasMore: r.hasMore,
          unread: acctFilter ? { ...prev.unread, ...r.unread } : r.unread,
          errors: r.errors,
          counts: r.counts ?? {},
          syncedAt: r.syncedAt ?? {},
          archivedCount: r.archivedCount ?? 0,
        }));
        setSel((prev) => syncSelectionWithItems(prev, r.items.map((x) => x.id)));
      } catch (e) {
        if (seq === reqSeq.current) setListErr(errText(e));
      } finally {
        if (seq === reqSeq.current) {
          setListLoading(false);
          setMoreBusy(false);
          // 若筛选或推送取代了本轮重读，只由最新列表请求结束等待。
          if (syncRun.current?.waitingList) finishSync();
        }
      }
    },
    [client, acctFilter, category, query, finishSync],
  );

  // 打开面板：账号、预设、设置、列表并行读；已读过的不再重复请求
  useEffect(() => {
    if (!open) return;
    if (!loaded.current) {
      loaded.current = true;
      void loadAccounts().then((a) => {
        if (a && a.length === 0) {
          drawer.current();
          setView('accounts');
        }
      });
      void client.settings().then(setSettings, () => undefined);
    }
    if (stale.current) void loadList({ quiet: list.items.length > 0 });
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // 筛选 / 搜索变化时清空选择并重读列表（用 prevFilter 比较，避免 StrictMode 重挂载误清空）
  const prevFilter = useRef({ acctFilter, category, query });
  useEffect(() => {
    const prev = prevFilter.current;
    if (prev.acctFilter === acctFilter && prev.category === category && prev.query === query) return;
    prevFilter.current = { acctFilter, category, query };
    setSel(clearSelectionOnFilterChange());
    setBatchNotice(null);
    if (open) void loadList();
  }, [acctFilter, category, query]); // eslint-disable-line react-hooks/exhaustive-deps

  // 列表可能先于正文返回，也可能在打开后才补出验证码。列表的临时 AI 分类不能当作重整结果。
  const messageId = msg?.id;
  useEffect(() => {
    if (!messageId) return;
    const row = list.items.find((item) => item.id === messageId);
    const codes = row?.localCodes?.length ? row.localCodes : row?.ai?.codes;
    if (!codes?.length) return;
    setMsg((cur) => {
      if (cur?.id !== messageId || cur.ai?.codes.length) return cur;
      const prev = cur.localCodes;
      if (prev?.length === codes.length && prev.every((c, i) => c.value === codes[i].value && c.label === codes[i].label)) return cur;
      return { ...cur, localCodes: codes };
    });
  }, [list.items, messageId]);

  // 服务端推送：同步完成后刷新列表（关着时记下，打开再读）
  const loadListRef = useRef(loadList);
  loadListRef.current = loadList;
  useEffect(
    () =>
      client.subscribe((m) => {
        if (m.t !== 'mail.synced') return;
        const rid = retriagingRef.current;
        if (rid && active.current) {
          const seq = msgSeq.current;
          void client.message(rid).then(
            (fresh) => {
              if (!active.current || fresh.id !== rid || retriagingRef.current !== rid) return;
              const done = !!(fresh.ai || fresh.aiError);
              if (seq === msgSeq.current && (done || fresh.localCodes?.length)) {
                setMsg((cur) => cur?.id === rid ? {
                  ...cur,
                  ...(done ? { ai: fresh.ai, aiError: fresh.aiError } : {}),
                  localCodes: fresh.localCodes?.length ? fresh.localCodes : cur.localCodes,
                } : cur);
              }
              if (done) setRetriaging((cur) => (cur === rid ? null : cur));
            },
            () => undefined,
          );
        }
        if (active.current) void loadListRef.current({ quiet: true, limit: listLimit.current });
        else stale.current = true;
      }),
    [client],
  );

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


  const locateMessage = useCallback((id: string) => {
    setView('inbox');
    setAcctFilter('');
    setCategory('all');
    clearSearch();
    setSel(exitSelection());
    void openMessage(id);
  }, [openMessage, clearSearch]);

  const handled = useRef<number>();
  useEffect(() => {
    if (!open || !accounts || target?.tab !== 'mail' || handled.current === target.seq) return;
    handled.current = target.seq;
    if (accounts.length && (target.messageId || target.digestId)) {
      setRowMenu(null);
      setBatchDialog(null);
      setSel(exitSelection());
      ctx.closeDrawer();
      if (target.messageId) locateMessage(target.messageId);
      else {
        setDigestSeq(target.seq);
        setDigestTarget(target.digestId!);
        setView('digests');
      }
    }
    consumeTarget(target.seq);
  }, [open, accounts, target, consumeTarget, locateMessage, ctx.closeDrawer]);

  const orderedIds = useMemo(() => list.items.map((x) => x.id), [list.items]);

  // 多选快捷键：Ctrl/⌘+A 全选当前列表；Esc 退出选择模式（捕获阶段拦截，避免关闭面板）
  useEffect(() => {
    if (!open || !ctx.listShown || view !== 'inbox' || batchDialog) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && sel.active) {
        e.preventDefault();
        e.stopPropagation();
        setSel(exitSelection());
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA') return;
        if (orderedIds.length === 0) return;
        e.preventDefault();
        setSel(selectAllLoaded(orderedIds));
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, ctx.listShown, view, batchDialog, sel.active, orderedIds]);

  // 重新整理最多等 3 分钟，超时收起转圈（结果仍会随下次同步出现）
  useEffect(() => {
    if (!retriaging) return;
    const t = window.setTimeout(() => setRetriaging((cur) => (cur === retriaging ? null : cur)), 180_000);
    return () => window.clearTimeout(t);
  }, [retriaging]);
  useEffect(() => setRetriageErr(null), [msg?.id]);

  const retriage = useCallback(async () => {
    if (!msg) return;
    const id = msg.id;
    setRetriageErr(null);
    setRetriaging(id);
    try {
      await client.retriage(id);
      setMsg((m) => (m && m.id === id ? { ...m, aiError: undefined } : m));
    } catch (e) {
      setRetriaging(null);
      setRetriageErr(errText(e));
    }
  }, [client, msg]);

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

  const syncNow = useCallback(async () => {
    if (!active.current || syncRun.current) return;
    setSyncing(true);
    setBatchNotice(null);
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      finishSync();
      setBatchNotice({ tone: 'err', text: '收信超时，后台可能仍在同步，请稍后重试' });
    }, SYNC_WAIT_MS);
    syncRun.current = { controller, timer, waitingList: false };
    try {
      const { results } = await client.sync(acctFilter || undefined, controller.signal);
      if (controller.signal.aborted) return;
      if (!results?.length) throw new Error('未收到同步结果，请刷新后重试');
      const failed = results.filter((r) => r.error);
      if (failed.length) {
        const prefix = failed.length === results.length ? '收信失败' : `部分收信失败（${failed.length}/${results.length}）`;
        setBatchNotice({ tone: 'err', text: `${prefix}：${failed[0].error}` });
      }
      syncRun.current.waitingList = true;
      await loadListRef.current({ quiet: true, limit: listLimit.current });
    } catch (e) {
      if (controller.signal.aborted) return;
      finishSync();
      setBatchNotice({ tone: 'err', text: `收信失败：${errText(e)}` });
    }
  }, [client, acctFilter, finishSync]);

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

  const saveSettings = async (patch: MailSettingsPatch) => {
    const next = await client.saveSettings(patch);
    setSettings(next);
    return next;
  };

  const currentFilter = useMemo<MailBatchFilter>(() => {
    const f: MailBatchFilter = { category };
    if (acctFilter) f.accountId = acctFilter;
    if (query) f.q = query;
    return f;
  }, [category, acctFilter, query]);

  const formatBatchResult = useCallback(
    (action: 'archive' | 'seen' | 'unseen', res: MailBatchResult): { tone: 'ok' | 'warn'; text: string } => {
      const verb = action === 'archive' ? '归档' : action === 'seen' ? '标为已读' : '标为未读';
      if (res.errors.length > 0) {
        const errPart = res.errors
          .map((er) => `${acctById.get(er.accountId)?.label || acctById.get(er.accountId)?.email || er.accountId}：${er.message}`)
          .join('；');
        return { tone: 'warn', text: `已${verb} ${res.done}/${res.matched} 封，部分失败（${errPart}）` };
      }
      return { tone: 'ok', text: `已${verb} ${res.done} 封邮件` };
    },
    [acctById],
  );

  const runBatch = async (action: 'archive' | 'seen' | 'unseen') => {
    const count = sel.allFiltered ? list.total : sel.ids.size;
    if (count === 0) return;
    setBatchBusy(true);
    setBatchNotice(null);
    try {
      const req: MailBatchRequest = sel.allFiltered
        ? { action, filter: currentFilter }
        : { action, ids: Array.from(sel.ids) };
      const res = await client.batch(req);
      const archivedCurrent = action === 'archive' && selId && (sel.allFiltered || sel.ids.has(selId));
      setSel(exitSelection());
      if (archivedCurrent) closeReader();
      setBatchNotice(formatBatchResult(action, res));
      await loadList({ quiet: true, limit: listLimit.current });
    } catch (e) {
      setBatchNotice({ tone: 'err', text: `操作失败：${errText(e)}` });
    } finally {
      setBatchBusy(false);
    }
  };

  const handleToggleSelect = useCallback(
    (id: string, shift: boolean) => {
      setSel((prev) => toggleSelect(prev, id, orderedIds, { shift }));
    },
    [orderedIds],
  );

  const rowMenuItems = useMemo<MenuEntry[]>(() => {
    if (!rowMenu) return [];
    const it = rowMenu.item;
    const isChecked = sel.ids.has(it.id);
    const items: MenuEntry[] = [
      {
        key: 'select',
        label: isChecked ? '取消选择' : '选择',
        icon: 'check',
        onSelect: () => handleToggleSelect(it.id, false),
      },
    ];
    if (it.from?.address) {
      const fromAddr = it.from.address;
      const fromLabel = senderName(it.from);
      items.push(
        { kind: 'sep', key: 'sep-sender' },
        {
          key: 'archive-sender-all',
          label: '归档这个发件人的全部邮件',
          icon: 'trash',
          onSelect: () => setBatchDialog({ kind: 'sender-all', fromAddr, fromLabel, accountId: acctFilter || undefined }),
        },
        {
          key: 'archive-sender-30d',
          label: '归档该发件人 30 天前的',
          icon: 'hourglass',
          onSelect: () => setBatchDialog({ kind: 'sender-old', fromAddr, fromLabel, days: 30, accountId: acctFilter || undefined }),
        },
      );
    }
    return items;
  }, [rowMenu, sel.ids, handleToggleSelect, acctFilter]);

  const hasAccounts = !!accounts && accounts.length > 0;
  const subtitle = accounts == null
    ? '读取中…'
    : accounts.length === 0
      ? '还没有添加邮箱'
      : [
          `${accounts.length} 个邮箱`,
          totalUnread ? `${totalUnread} 封未读` : '',
          syncing ? '正在同步…' : lastSync ? syncedText(lastSync) : '',
        ].filter(Boolean).join(' · ');
  const reauthAccounts = (accounts ?? []).filter((a) => a.needsReauth);

  const accountRows = (accounts ?? []).map((a) => ({ id: a.id, name: a.label || a.email, color: a.color, unread: list.unread[a.id] ?? 0, warn: !!a.needsReauth || list.errors.some((e) => e.accountId === a.id) }));
  const selectedCount = sel.allFiltered ? list.total : sel.ids.size;

  const drawer = useRef(ctx.closeDrawer);
  drawer.current = ctx.closeDrawer;
  useLayoutEffect(() => registerActions({
    primary: syncing || !hasAccounts ? undefined : syncNow,
    settingsOpen: view === 'settings',
    settings: () => {
      drawer.current();
      setView(view === 'settings' ? 'inbox' : 'settings');
    },
    unread: totalUnread,
    onBack: () => {
      closeReader();
      if (view !== 'inbox' && hasAccounts) setView('inbox');
      return false;
    },
  }), [registerActions, syncing, hasAccounts, syncNow, view, totalUnread, hasAccounts]);

  const navigate = (next: View) => {
    setView(next);
    if (next !== 'inbox') ctx.closeDrawer();
    if (next === 'digests') setDigestTarget(null);
    if (next === 'accounts') setReauthId(null);
  };

  return {
    withUnlock, client, accounts, presets, settings, acctErr, view, setView, digestTarget, setDigestTarget, digestSeq,
    reauthId, setReauthId, acctFilter, category, queryDraft, setQueryDraft, query, setQuery, list,
    listLoading, listErr, moreBusy, stale, selId, msg, msgLoading, msgErr, seenBusy, retriaging, retriageErr,
    sel, setSel, batchBusy, batchNotice, setBatchNotice, batchDialog, setBatchDialog, rowMenu, setRowMenu,
    loadAccounts, listLimit, loadList, clearSearch, openMessage, locateMessage, orderedIds, retriage,
    toggleSeen, acctById, totalUnread, canMore, loadMore, closeReader, pickAcct, pickCategory, saveSettings,
    formatBatchResult, runBatch, handleToggleSelect, rowMenuItems, subtitle, reauthAccounts, accountRows,
    selectedCount, navigate, closeDrawer: ctx.closeDrawer,
  };
}

export type MailData = ReturnType<typeof useMailData>;
