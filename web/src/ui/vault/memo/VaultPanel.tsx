// 保险箱面板：「验证码 / 账号 / 备忘」三个标签页；账号与备忘为单列可展开列表（行内复制、点行展开详情），支持本地搜索（含拼音）与 AI 搜索
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, Chip, Dialog, IconButton, SegmentedControl, TextField } from '../../kit';
import { Icon } from '../../icons/Icon';
import TwoFactorPanel from '../../twofa/TwoFactorPanel';
import { defaultVaultMemoClient, VaultLockedError, type VaultMemoClient } from '../../../core/vault/memoClient';
import { copySecretWithClear, useVaultMemoStore } from '../../../core/vault/memoStore';
import type { VaultItemView, VaultSettings, VaultTypeView } from '../../../core/vault/memoTypes';
import type { TwoFaClient } from '../../../core/twofa/store';
import { itemPinnedAt, useFrozenOrder, useUsageRecorder, type MemoSortMode } from './memoSort';
import { MemoRow } from './MemoRow';
import { MemoEditForm, type MemoFormValues } from './MemoEditForm';
import { MemoComposer } from './MemoComposer';
import { VaultSettingsView } from './VaultSettingsView';
import type { TabsWebClient } from './TabsExtensionSection';
import { UnlockDialog } from './UnlockDialog';
import { pendingSecrets } from './memoFormat';
import './VaultPanel.css';

export type VaultTab = 'otp' | 'login' | 'note';
type MainView = 'detail' | 'edit' | 'compose' | 'settings';

const SORT_KEY = 'vault-memo.sort';
const SORTS = [
  { value: 'frequent', label: '常用' },
  { value: 'recent', label: '最近修改' },
] as const;

const TABS = [
  { value: 'otp', label: '验证码' },
  { value: 'login', label: '账号' },
  { value: 'note', label: '备忘' },
] as const;

const EMPTY_COPY: Record<'login' | 'note', { title: string; hint: string }> = {
  login: { title: '还没有账号', hint: '在会话里让 AI「记一下这个账号」，或点「新建」粘贴原文整理。' },
  note: { title: '还没有备忘', hint: '记点什么：配置步骤、地址、备忘，都可以交给模型整理成条目。' },
};

const SEARCH_DEBOUNCE_MS = 220;
const TOAST_MS = 2400;

export interface VaultPanelProps {
  open: boolean;
  onClose: () => void;
  client?: VaultMemoClient;
  /** 「验证码」标签的数据源（dev 页注入） */
  twofaClient?: TwoFaClient;
  initialTab?: VaultTab;
  /** 打开后定位到某条（会话卡片点开时用） */
  focusItemId?: string | null;
  initialView?: MainView;
  onOpenSync?: () => void;
  /** 仅调试/截图：强制窄屏样式 */
  forceNarrow?: boolean;
  /** 仅调试/截图：禁用外部点击关闭 */
  disableOutsideClose?: boolean;
  /** 仅调试/截图：新建页预填原文 */
  devComposeText?: string;
  /** 设置页「Chrome 扩展」区块的接口（dev 页注入） */
  tabsClient?: TabsWebClient;
}

function isOverlayTarget(el: Element | null) {
  return !!el?.closest('[role="dialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper], .ui-scrim');
}

export function VaultPanel({
  open,
  onClose,
  client = defaultVaultMemoClient,
  twofaClient,
  initialTab = 'login',
  focusItemId = null,
  initialView = 'detail',
  onOpenSync,
  forceNarrow = false,
  disableOutsideClose = false,
  devComposeText,
  tabsClient,
}: VaultPanelProps) {
  const record = useUsageRecorder(client, open);
  const [sort, setSort] = useState<MemoSortMode>(() => {
    try {
      return localStorage.getItem(SORT_KEY) === 'recent' ? 'recent' : 'frequent';
    } catch {
      return 'frequent';
    }
  });
  const [tab, setTab] = useState<VaultTab>(initialTab);
  const [view, setView] = useState<MainView>(initialView);
  const [types, setTypes] = useState<VaultTypeView[]>([]);
  const [settings, setSettings] = useState<VaultSettings | null>(null);
  const [input, setInput] = useState('');
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [unlockAsk, setUnlockAsk] = useState<{ resolve: () => void; reject: (e: unknown) => void } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<VaultItemView | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const toastTimer = useRef<number>(0);
  /** 会话卡片定位或新建保存后，等该行渲染出来再滚到可见处 */
  const scrollTo = useRef<string | null>(null);

  const memoType = tab === 'note' ? 'note' : 'login';
  const store = useVaultMemoStore({ client, type: memoType });
  const { items, loading, error, query, setQuery, aiSearch, setAiSearch, fallback, selected, setSelectedId } = store;

  useEffect(() => {
    if (!open) return;
    let alive = true;
    client.listTypes().then((t) => alive && setTypes(t), () => undefined);
    client.getSettings().then((s) => alive && setSettings(s), () => undefined);
    return () => {
      alive = false;
    };
  }, [open, client]);

  useEffect(() => {
    if (!open || !focusItemId) return;
    setTab(initialTab);
    setView('detail');
    setActiveTag(null);
    setInput('');
    setQuery('');
    setSelectedId(focusItemId);
    scrollTo.current = focusItemId;
  }, [open, focusItemId, initialTab, setQuery, setSelectedId]);

  useEffect(() => {
    const id = scrollTo.current;
    if (!id || view !== 'detail' || selected?.id !== id) return;
    scrollTo.current = null;
    const el = popRef.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }, [selected?.id, view]);

  // 本地搜索防抖；AI 搜索回车才提交（每次提交都会调一次模型）
  useEffect(() => {
    if (aiSearch) return;
    const t = window.setTimeout(() => setQuery(input), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(t);
  }, [input, aiSearch, setQuery]);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), TOAST_MS);
  }, []);
  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

  const withUnlock = useCallback(
    async <T,>(fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (e) {
        if (!(e instanceof VaultLockedError)) throw e;
        await new Promise<void>((resolve, reject) => setUnlockAsk({ resolve, reject }));
        return fn();
      }
    },
    [],
  );

  // 只改 ui 桶（固定片段、置顶）：不带 expectedRev，避免与别处的正文修改冲突
  const patchItemUi = useCallback(
    async (id: string, u: Record<string, unknown>) => {
      await withUnlock(() => store.updateItem(id, { u }));
    },
    [store, withUnlock],
  );

  // 验证码页：2FA 条目与保险箱条目同 id，展开时查有没有存密码，复制走解锁 + 30 秒清空
  const hasPassword = useCallback(
    async (id: string) => {
      const it = await client.getItem(id);
      const v = it.params['login.password'];
      return !!(v && typeof v === 'object' && (v as { has?: boolean }).has);
    },
    [client],
  );
  const copyPassword = useCallback(
    (id: string) => {
      void (async () => {
        try {
          const v = await withUnlock(async () => (await client.reveal(id, 'login.password')) ?? '');
          if (v && (await copySecretWithClear(v))) showToast('已复制密码，30 秒后清空剪贴板');
        } catch (e) {
          showToast(e instanceof Error ? e.message : String(e));
        }
      })();
    },
    [client, withUnlock, showToast],
  );

  // 外部点击与 Esc 关闭；弹层（解锁框、菜单）打开时不处理
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (disableOutsideClose || unlockAsk || confirmDelete) return;
      const el = e.target as Element | null;
      if (!el || popRef.current?.contains(el) || isOverlayTarget(el)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || unlockAsk || confirmDelete) return;
      if (isOverlayTarget(document.activeElement)) return;
      if (view === 'edit' || view === 'compose' || view === 'settings') {
        setView('detail');
        return;
      }
      if (selected) {
        setSelectedId(null);
        return;
      }
      onClose();
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onClose, disableOutsideClose, unlockAsk, confirmDelete, view, selected, setSelectedId]);

  // 按类型归页：切标签时 items 可能还是上一页的结果，按类型过滤而不是整体隐藏，避免闪出别页条目；
  // 带验证码的条目（2FA 同时带 login + otp 类型）只在「验证码」页出现
  const base = useMemo(
    () =>
      items.filter((it) =>
        memoType === 'login' ? it.types.includes('login') && !it.types.includes('otp') : it.types.includes('note'),
      ),
    [items, memoType],
  );

  const allTags = useMemo(() => {
    const count = new Map<string, number>();
    for (const it of base) for (const t of it.tags) count.set(t, (count.get(t) ?? 0) + 1);
    return [...count.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t);
  }, [base]);

  const filtered = useMemo(
    () => (activeTag ? base.filter((it) => it.tags.includes(activeTag)) : base),
    [base, activeTag],
  );
  const shown = useFrozenOrder(
    filtered, sort, JSON.stringify([open, tab, activeTag, store.resultKey]), aiSearch && !!query.trim(),
  );

  const togglePin = async (item: VaultItemView) => {
    const pinned = itemPinnedAt(item) !== null;
    try {
      await patchItemUi(item.id, { pinnedAt: pinned ? null : Date.now() });
      showToast(pinned ? '已取消置顶' : '已置顶');
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e));
    }
  };

  const switchTab = (next: VaultTab) => {
    setTab(next);
    setView('detail');
    setActiveTag(null);
    setInput('');
    setQuery('');
    setSelectedId(null);
  };

  const openItem = (id: string) => {
    setSelectedId(id);
    setView('detail');
    setFormError(null);
    scrollTo.current = id;
  };

  const editItem = (id: string) => {
    setSelectedId(id);
    setFormError(null);
    setView('edit');
  };

  const saveEdit = async (item: VaultItemView, v: MemoFormValues) => {
    setSaving(true);
    setFormError(null);
    try {
      const pending = pendingSecrets(item);
      const filled = Object.keys(v.secrets);
      const remaining = pending.filter((k) => !filled.includes(k));
      const run = () =>
        store.updateItem(item.id, {
          expectedRev: item.rev,
          title: v.title,
          tags: v.tags,
          types: v.types,
          note: v.note,
          params: v.params,
          ...(filled.length ? { secrets: v.secrets } : {}),
          ...(remaining.length !== pending.length ? { u: { pendingSecrets: remaining } } : {}),
        });
      await (filled.length ? withUnlock(run) : run());
      setView('detail');
      showToast('已保存');
    } catch (e) {
      setFormError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const doDelete = async (item: VaultItemView) => {
    setConfirmDelete(null);
    try {
      await store.deleteItem(item.id);
      setSelectedId(null);
      showToast('已删除');
    } catch (e) {
      showToast(`删除失败：${e instanceof Error ? e.message : String(e)}`);
    }
  };

  if (!open) return null;

  const isMemoTab = tab !== 'otp';
  const organizeEnabled = settings?.ai.organize.enabled ?? true;
  const searchEnabled = settings?.ai.search.enabled ?? true;
  const emptyCopy = EMPTY_COPY[memoType];
  const now = Date.now();

  const main = (() => {
    if (view === 'settings') {
      return (
        <VaultSettingsView
          client={client}
          settings={settings}
          onSettings={setSettings}
          onBack={() => setView('detail')}
          onOpenSync={onOpenSync}
          onToast={showToast}
          tabsClient={tabsClient}
        />
      );
    }
    if (view === 'compose') {
      return (
        <MemoComposer
          key={`compose-${memoType}`}
          client={client}
          types={types}
          defaultType={memoType}
          organizeEnabled={organizeEnabled}
          withUnlock={withUnlock}
          createItem={store.createItem}
          onDone={(id) => {
            openItem(id);
            showToast('已保存');
            void store.refresh();
          }}
          onCancel={() => setView('detail')}
          initialText={devComposeText}
        />
      );
    }
    if (view === 'edit' && selected) {
      const sensitiveHas: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(selected.params)) {
        if (v && typeof v === 'object' && 'has' in v) sensitiveHas[k] = !!(v as { has: boolean }).has;
      }
      return (
        <div className="cz-vault-main__scroll">
          <div className="cz-vault-detail__head">
            <IconButton aria-label="返回列表" variant="ghost" size="sm" onClick={() => setView('detail')}>
              <Icon name="chevron-left" size={15} />
            </IconButton>
            <h2 className="cz-vault-detail__title">编辑「{selected.title || '未命名'}」</h2>
          </div>
          <MemoEditForm
            key={`edit-${selected.id}`}
            mode="edit"
            initial={selected}
            types={types}
            sensitiveHas={sensitiveHas}
            busy={saving}
            error={formError}
            submitLabel="保存"
            storageKey="vault-memo-edit"
            onSubmit={(v) => void saveEdit(selected, v)}
            onCancel={() => setView('detail')}
          />
        </div>
      );
    }
    return null;
  })();

  const pop = (
    <div
      ref={popRef}
      className={`cz-vault-pop${forceNarrow ? ' is-narrow' : ''}`}
      role="dialog"
      aria-label="保险箱"
    >
      <div className="cz-vault-head">
        <SegmentedControl
          className="cz-vault-head__tabs"
          size="sm"
          aria-label="保险箱分类"
          items={TABS}
          value={tab}
          onChange={(v) => switchTab(v as VaultTab)}
        />
        <span className="cz-vault-head__spacer" />
        <div className="cz-vault-head__actions">
          {isMemoTab && (
            <Button
              variant="neutral"
              size="sm"
              onClick={() => {
                setSelectedId(null);
                setView('compose');
              }}
            >
              <Icon name="plus" size={13} />
              新建
            </Button>
          )}
          <IconButton
            aria-label="保险箱设置"
            variant="ghost"
            size="sm"
            aria-pressed={view === 'settings'}
            onClick={() => setView(view === 'settings' ? 'detail' : 'settings')}
          >
            <Icon name="settings" size={15} />
          </IconButton>
          <IconButton aria-label="关闭保险箱" variant="ghost" size="sm" onClick={onClose}>
            <Icon name="close" size={15} />
          </IconButton>
        </div>
      </div>

      {tab === 'otp' && view !== 'settings' ? (
        <div className="cz-vault-body">
          <TwoFactorPanel
            open
            embedded
            onClose={onClose}
            client={twofaClient}
            focusId={tab === initialTab ? focusItemId : null}
            hasPassword={hasPassword}
            onCopyPassword={copyPassword}
          />
        </div>
      ) : main ? (
        <div className="cz-vault-body">
          <section className="cz-vault-main">{main}</section>
        </div>
      ) : (
        <div className="cz-vault-body">
          <div className="cz-vault-bar">
            <TextField
              size="sm"
              type="search"
              aria-label="搜索"
              className={aiSearch ? 'cz-vault-search is-ai' : 'cz-vault-search'}
              placeholder={aiSearch ? '描述要找的内容，回车搜索' : '搜索，支持拼音首字母'}
              prefix={<Icon name={aiSearch ? 'wand' : 'search'} size={13} />}
              suffix={
                <button
                  type="button"
                  className="cz-vault-search__ai"
                  aria-pressed={aiSearch}
                  disabled={!searchEnabled}
                  title={searchEnabled ? (aiSearch ? '关闭 AI 搜索' : '用搜索模型理解你的描述') : '搜索模型已在设置中关闭'}
                  onClick={() => {
                    setAiSearch(!aiSearch);
                    if (aiSearch) setQuery(input);
                  }}
                >
                  <Icon name="wand" size={11} />
                  AI
                </button>
              }
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  setQuery(input);
                }
              }}
            />
            <div className="cz-vault-bar__row">
              {allTags.length > 0 && (
                <div className="cz-vault-bar__tags" role="group" aria-label="按标签筛选">
                  {allTags.map((t) => (
                    <Chip
                      key={t}
                      size="sm"
                      variant={activeTag === t ? 'accent' : 'neutral'}
                      aria-pressed={activeTag === t}
                      onClick={() => setActiveTag(activeTag === t ? null : t)}
                    >
                      {t}
                    </Chip>
                  ))}
                </div>
              )}
              <SegmentedControl
                className="cz-vault-bar__sort"
                aria-label="排序方式"
                size="sm"
                items={SORTS}
                value={sort}
                onChange={(v) => {
                  setSort(v as MemoSortMode);
                  try {
                    localStorage.setItem(SORT_KEY, v);
                  } catch {
                    // 存储不可用时仍保留本次选择。
                  }
                }}
              />
            </div>
            {aiSearch && fallback && query && <p className="cz-vault-bar__hint">模型不可用，已改用本地搜索</p>}
          </div>
          <div className="cz-vault-scroll">
            {error ? (
              <div className="cz-vault-empty">
                <p className="cz-vault-empty__title">加载失败</p>
                <p>{error.message}</p>
                <Button variant="neutral" size="sm" onClick={() => void store.refresh()}>
                  重试
                </Button>
              </div>
            ) : shown.length === 0 && !loading ? (
              query || activeTag ? (
                <div className="cz-vault-empty">
                  <p className="cz-vault-empty__title">没有找到</p>
                  <p>{aiSearch ? '换个说法试试' : '试试拼音首字母，或打开 AI 搜索'}</p>
                </div>
              ) : (
                <div className="cz-vault-empty">
                  <Icon name={memoType === 'note' ? 'pencil' : 'key'} size={20} />
                  <p className="cz-vault-empty__title">{emptyCopy.title}</p>
                  <p>{emptyCopy.hint}</p>
                  <Button variant="neutral" size="sm" onClick={() => setView('compose')}>
                    <Icon name="plus" size={13} />
                    新建
                  </Button>
                </div>
              )
            ) : (
              <ul className="cz-vault-list" aria-label={memoType === 'note' ? '备忘' : '账号'}>
                {shown.map((it) => (
                  <MemoRow
                    key={it.id}
                    item={it}
                    kind={memoType}
                    types={types}
                    client={client}
                    open={selected?.id === it.id}
                    now={now}
                    onToggle={() => setSelectedId(selected?.id === it.id ? null : it.id)}
                    onEdit={() => editItem(it.id)}
                    onDelete={() => setConfirmDelete(it)}
                    onToast={showToast}
                    withUnlock={withUnlock}
                    onUsed={() => record(it.id)}
                    onTogglePin={() => void togglePin(it)}
                    onPatchUi={(u) => patchItemUi(it.id, u)}
                  />
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {toast && (
        <div className="cz-vault-toast" role="status">
          {toast}
        </div>
      )}

      {unlockAsk && (
        <UnlockDialog
          client={client}
          onUnlocked={() => {
            unlockAsk.resolve();
            setUnlockAsk(null);
          }}
          onCancel={() => {
            unlockAsk.reject(new Error('已取消解锁'));
            setUnlockAsk(null);
          }}
        />
      )}

      {confirmDelete && (
        <Dialog
          title="删除这条？"
          size="sm"
          dismiss="outside"
          alert
          onClose={() => setConfirmDelete(null)}
          footer={
            <>
              <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(null)}>
                保留
              </Button>
              <Button variant="danger" size="sm" onClick={() => void doDelete(confirmDelete)}>
                删除
              </Button>
            </>
          }
        >
          <p className="cz-vault-settings__desc">
            「{confirmDelete.title || '未命名'}」及其 🔒 内容会从所有同步设备上删除。
          </p>
        </Dialog>
      )}
    </div>
  );

  return createPortal(pop, document.body);
}
