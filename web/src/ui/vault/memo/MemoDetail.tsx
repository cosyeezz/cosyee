import { AccountGroup } from './AccountGroup';
import type { KeepLoginItem } from '@cosyee/shared';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '../../kit';
import { openInBrowserPanel } from '../../browser/links';
import { loginStatus } from '../../login/loginFormat';
import { itemHost, MemoTile } from './MemoRow';
import type { MemoData } from './useMemoTab';
import type { VaultGate } from '../hub/useVaultGate';
import type { TabsWebClient } from './TabsExtensionSection';
import { MemoEditForm } from './MemoEditForm';
import { MemoComposer } from './MemoComposer';
import { VaultSettingsView } from './VaultSettingsView';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Badge, Button, Chip, Dialog, IconButton, StatusDot, TextField } from '../../kit';
import { SecretField } from '../../kit/SecretField';
import { Icon } from '../../icons/Icon';
import { Markdown } from '../../flow/Markdown';
import type { VaultMemoClient } from '../../../core/vault/memoClient';
import type { VaultHistoryItem, VaultItemView, VaultTypeView } from '../../../core/vault/memoTypes';
import { copySecretWithClear } from '../../../core/vault/memoStore';
import { copyText } from '../../../core/browser';
import {
  SOURCE_LABEL,
  hlcToMs,
  isUrlLike,
  itemPhoto,
  itemSource,
  itemPins,
  paramRows,
  relativeTime,
} from './memoFormat';
import { itemPinnedAt, itemUses } from './memoSort';
import { MemoPinList, PinnableNote, type PatchUi } from './MemoPins';

export interface MemoDetailBodyProps {
  item: VaultItemView;
  types: VaultTypeView[];
  client: VaultMemoClient;
  onEdit: () => void;
  onDelete: () => void;
  /** 补填待填的敏感值 */
  onFillSecret: (key: string) => void;
  onToast: (msg: string) => void;
  /** 由面板统一处理解锁和过期请求 */
  withUnlock: <T>(fn: () => Promise<T>) => Promise<T>;
  /** 只改 ui 桶（固定片段等），不动正文 */
  onPatchUi: PatchUi;
  onUsed: () => void;
  onTogglePin: () => void;
  profileLabel?: (id?: string | null) => string;
  keepLoginItems?: readonly KeepLoginItem[];
  onGroupSaved?: () => void;
  onRefreshKeepLogin?: () => void;
}

const FIELD_LABEL: Record<string, string> = {
  title: '标题',
  note: '正文',
  types: '类型',
  tags: '标签',
  params: '参数',
  custom: '自定义字段',
  ui: '状态',
};

/** 修改记录字段名：未单独命名的 ui:* 归为状态 */
function fieldLabel(f: string): string {
  if (f === 'ui:pinnedAt') return '置顶';
  if (f === 'uses' || f === 'ui:lastUsedAt') return '使用次数';
  if (f.startsWith('ui:pins.')) return '固定片段';
  if (f.startsWith('ui:')) return FIELD_LABEL.ui;
  return FIELD_LABEL[f] ?? f;
}

/** 条目详情：来源与标签、参数、原图、正文、操作、修改记录 */
export function MemoDetailBody({
  item,
  types,
  client,
  onEdit,
  onDelete,
  onFillSecret,
  onToast,
  withUnlock,
  onPatchUi,
  onUsed,
  onTogglePin,
  profileLabel,
  keepLoginItems = [],
  onGroupSaved,
}: MemoDetailBodyProps) {
  const pins = itemPins(item);
  const pinned = itemPinnedAt(item) !== null;
  const copy = async (text: string, label: string) => {
    if (await copyText(text)) {
      onUsed();
      onToast(`已复制${label}`);
    }
  };
  const order = ['login.username', 'login.password', 'login.url', 'login.profile'];
  const rows = paramRows(item, types).filter(row =>
    !item.types.includes('login') || !order.includes(row.key));
  const rank = (key: string) => order.includes(key) ? order.indexOf(key) : order.length;
  rows.sort((a, b) => rank(a.key) - rank(b.key));
  const customs = Object.entries(item.custom ?? {});
  const source = itemSource(item);
  const photo = itemPhoto(item);
  const [history, setHistory] = useState<VaultHistoryItem[] | null | 'error'>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [groupEdit, setGroupEdit] = useState<{ title: string; url: string } | null>(null);
  const [groupSaving, setGroupSaving] = useState(false);

  const noteSection = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const section = noteSection.current;
    const pane = section?.closest<HTMLElement>('.vh-dscroll');
    const list = section?.querySelector<HTMLElement>('.cz-vault-pins');
    if (!section || !pane || !list) return;

    const measure = () => {
      // Measure from the start of the scrollable content, independent of visual order.
      const top = section.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop;
      const available = pane.clientHeight - top - parseFloat(getComputedStyle(pane).paddingBottom);
      const bodyHeight = section.offsetHeight - list.offsetHeight;
      const above = bodyHeight + list.scrollHeight > available;
      section.toggleAttribute('data-pins-first', above);
      list.style.maxHeight = above ? Math.max(100, Math.floor(available * 0.55)) + 'px' : '';
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    for (const child of pane.children) observer.observe(child);
    observer.observe(list);
    for (const child of list.children) observer.observe(child);
    return () => observer.disconnect();
  }, [item.id, item.note, pins.length, historyOpen, item.rev]);

  useEffect(() => {
    setHistoryOpen(false);
    setGroupEdit(null);
  }, [item.id]);

  useEffect(() => {
    setHistory(null);
  }, [item.id, item.rev]);

  useEffect(() => {
    if (!historyOpen || history) return;
    let alive = true;
    client.history(item.id).then(
      (h) => alive && setHistory(h),
      () => alive && setHistory('error'),
    );
    return () => {
      alive = false;
    };
  }, [historyOpen, history, client, item.id, item.rev]);

  const reveal = (key: string) => () =>
    withUnlock(async () => {
      const v = await client.reveal(item.id, key);
      return v ?? '';
    });

  const title = item.title || '未命名';
  const isLogin = item.types.includes('login');
  const raw = item.params['login.url'];
  const url = (Array.isArray(raw) ? raw : [raw]).find((v): v is string => typeof v === 'string' && isUrlLike(v));
  const rawProfile = item.params['login.profile'];
  const boundProfile = typeof rawProfile === 'string' ? rawProfile.trim() : '';
  const host = itemHost(item).toLowerCase();
  const username = typeof item.params['login.username'] === 'string' ? item.params['login.username'].trim() : '';
  const keepItem = isLogin
    ? (keepLoginItems.find((k) => k.vaultItemId === item.id) ??
      (boundProfile && host
        ? keepLoginItems.find(
            (k) =>
              k.source !== 'social' &&
              k.profile === boundProfile &&
              k.expectHost.replace(/^www\./, '').toLowerCase() === host &&
              (!username || !k.account || k.account.toLowerCase() === username.toLowerCase()),
          )
        : undefined))
    : undefined;
  const targetProfile = boundProfile || keepItem?.profile || undefined;
  const labelOfProfile = (id?: string | null) => (profileLabel ? profileLabel(id) : id?.trim() || '默认身份');
  const loginSt = keepItem ? loginStatus(keepItem, Date.now()) : null;

  const openGroupEdit = () => {
    const firstUrl = (Array.isArray(raw) ? raw : [raw]).find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim() ?? '';
    setGroupEdit({ title: item.title || '', url: firstUrl });
  };

  const saveGroupEdit = async () => {
    if (!groupEdit || groupSaving) return;
    const nextTitle = groupEdit.title.trim();
    if (!nextTitle) {
      onToast('请填写分组名称');
      return;
    }
    const rawSite = groupEdit.url.trim();
    let nextUrl = '';
    if (rawSite) {
      try {
        const parsed = new URL(rawSite.includes('://') ? rawSite : `https://${rawSite}`);
        if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
          onToast('请填写有效的 HTTP 或 HTTPS 网址');
          return;
        }
        nextUrl = parsed.href;
      } catch {
        onToast('请填写有效的 HTTP 或 HTTPS 网址');
        return;
      }
    }
    setGroupSaving(true);
    try {
      const params: Record<string, unknown> = {};
      if (Array.isArray(raw) && raw.length > 1) {
        const first = raw.find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim() ?? '';
        const rest = raw.filter((v): v is string => typeof v === 'string' && v.trim() !== first);
        params['login.url'] = nextUrl ? [nextUrl, ...rest] : rest;
      } else {
        params['login.url'] = nextUrl;
      }
      await withUnlock(() => client.updateItem(item.id, {
        expectedRev: item.rev,
        title: nextTitle,
        params,
      }));
      setGroupEdit(null);
      onGroupSaved?.();
      onToast('分组已更新');
    } catch {
      onToast('保存失败，请重试');
    } finally {
      setGroupSaving(false);
    }
  };

  return (
    <div className="vh-dscroll">
      <div className="vh-dhead">
        <MemoTile large title={title} />
        <div className="vh-dhead__text">
          <div className="vh-dhead__title-row">
            <h2>{title}</h2>
            {isLogin && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <IconButton size="sm" aria-label="分组操作"><Icon name="more" size={15} /></IconButton>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuItem onSelect={openGroupEdit}>编辑分组</DropdownMenuItem>
                  <DropdownMenuItem onSelect={onTogglePin}>{pinned ? '取消置顶' : '置顶'}</DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => setHistoryOpen(v => !v)}>{historyOpen ? '收起修改记录' : '修改记录'}</DropdownMenuItem>
                  <DropdownMenuItem className="cz-vault-menu-danger" onSelect={onDelete}>删除</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
          <div className="cz-vault-detail__meta">
            {loginSt && (
              <span className="cz-vault-detail__state" title={`身份：${labelOfProfile(keepItem?.profile)}`}>
                <StatusDot tone={loginSt.tone} />
                {loginSt.label}
              </span>
            )}
            {source && <Badge>{SOURCE_LABEL[source]}</Badge>}
            {item.tags.map(t => <Chip key={t} size="sm" tabIndex={-1}>{t}</Chip>)}
            <span>用过 {itemUses(item)} 次</span>
          </div>
        </div>
        {!isLogin && (
          <div className="vh-dhead__actions">
            {url && (
              <Button
                size="sm"
                variant="neutral"
                title={targetProfile ? `在「${labelOfProfile(targetProfile)}」身份中打开网站` : '在内置浏览器中打开网站'}
                onClick={e => {
                  onUsed();
                  openInBrowserPanel(e, url, targetProfile);
                }}
              >
                <Icon name="open-external" size={14} />打开网站
              </Button>
            )}
            <Button variant="ghost" size="sm" onClick={onEdit}><Icon name="pencil" size={13} />编辑</Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild><IconButton size="sm" aria-label="更多"><Icon name="more" size={15} /></IconButton></DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={onTogglePin}>{pinned ? '取消置顶' : '置顶'}</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setHistoryOpen(v => !v)}>{historyOpen ? '收起修改记录' : '修改记录'}</DropdownMenuItem>
                <DropdownMenuItem className="cz-vault-menu-danger" onSelect={onDelete}>删除</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>

      {groupEdit && (
        <Dialog
          title="编辑分组"
          size="sm"
          dismiss="outside"
          onClose={() => !groupSaving && setGroupEdit(null)}
          footer={
            <>
              <Button variant="ghost" size="sm" disabled={groupSaving} onClick={() => setGroupEdit(null)}>
                取消
              </Button>
              <Button variant="primary" size="sm" loading={groupSaving} disabled={groupSaving} onClick={() => void saveGroupEdit()}>
                保存
              </Button>
            </>
          }
        >
          <div className="cz-group-edit-form">
            <label>
              分组名称
              <TextField
                value={groupEdit.title}
                placeholder="输入分组名称"
                autoFocus
                disabled={groupSaving}
                onChange={e => setGroupEdit(prev => prev ? { ...prev, title: e.target.value } : prev)}
                onKeyDown={e => { if (e.key === 'Enter') void saveGroupEdit(); }}
              />
            </label>
            <label>
              组网站
              <TextField
                value={groupEdit.url}
                placeholder="https://example.com"
                disabled={groupSaving}
                onChange={e => setGroupEdit(prev => prev ? { ...prev, url: e.target.value } : prev)}
                onKeyDown={e => { if (e.key === 'Enter') void saveGroupEdit(); }}
              />
            </label>
          </div>
        </Dialog>
      )}

      {historyOpen && (
        <section className="cz-vault-history" aria-label="修改记录">
          <div className="cz-vault-history__title">修改记录 · 只记改了哪些字段，不留旧值</div>
          {history === 'error' ? (
            <button type="button" className="vh-link" onClick={() => setHistory(null)}>读取失败，点击重试</button>
          ) : history === null ? (
            <div className="cz-vault-history__row">读取中…</div>
          ) : history.length === 0 ? (
            <div className="cz-vault-history__row">没有更早的版本</div>
          ) : (
            history.map((h) => (
              <div key={h.seq} className="cz-vault-history__row">
                <time>{relativeTime(Date.parse(h.at) || hlcToMs(h.at))}</time>
                <span>改了{[...new Set(h.fields.map(fieldLabel))].join('、') || '内容'}</span>
              </div>
            ))
          )}
        </section>
      )}

      {item.types.includes('login') && (
        <AccountGroup key={item.id} item={item} toast={onToast} used={onUsed} options={{ client, withUnlock, onSaved: onGroupSaved }} />
      )}
      {(rows.length > 0 || customs.length > 0) && (
        <div className="vh-fields">
          {rows.map((r) => (
            <FieldRow key={r.key} label={r.label}>
              {r.sensitive ? (
                r.pending ? (
                  <>
                    <span className="cz-vault-field__pending">待填写</span>
                    <Button size="sm" variant="ghost" onClick={() => onFillSecret(r.key)}>
                      补填
                    </Button>
                  </>
                ) : (
                  <SecretFieldWithClear onUsed={onUsed} what={r.label} onReveal={reveal(r.key)} onToast={onToast} />
                )
                ) : r.key === 'login.profile' ? (
                  <span className="cz-vault-field__text" title={r.text ?? ''}>
                    {labelOfProfile(r.text)}
                  </span>
                ) : (
                  <>
                    <span className="cz-vault-field__text" title={r.text ?? ''}>
                      {r.text && isUrlLike(r.text) ? (
                        <a className="vh-link" href={r.text} target="_blank" rel="noreferrer" onClick={(e) => openInBrowserPanel(e, r.text ?? '', targetProfile)}>
                          {r.text}
                        </a>
                      ) : (
                        r.text
                      )}
                    </span>
                    <IconButton
                      aria-label={`复制${r.label}`}
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        void copy(r.text ?? '', r.label);
                      }}
                    >
                      <Icon name="copy" size={13} />
                    </IconButton>
                  </>
                )}
            </FieldRow>
          ))}
          {customs.map(([fid, f]) => (
            <FieldRow key={fid} label={f.name}>
              {f.sensitive ? (
                <SecretFieldWithClear onUsed={onUsed} what={f.name} onReveal={reveal(`x.${fid}`)} onToast={onToast} />
              ) : (
                <>
                  <span className="cz-vault-field__text">{f.value}</span>
                  <IconButton size="sm" aria-label={`复制${f.name}`} onClick={() => void copy(f.value ?? '', f.name)}>
                    <Icon name="copy" size={13} />
                  </IconButton>
                </>
              )}
            </FieldRow>
          ))}
        </div>
      )}

      {photo && <MemoPhoto client={client} attachmentId={photo.id} />}

      {item.types.includes('login') ? (
        <details className="cz-group-original">
          <summary>原文</summary>
          <section ref={noteSection} className="vh-section cz-memo-note">
            <div className="cz-group-line">
              <Button size="sm" variant="ghost" onClick={onEdit}>编辑原文</Button>
              <Button size="sm" variant="ghost" disabled={!item.note}
                onClick={async () => onToast(await copySecretWithClear(item.note ?? '') ? '原文已复制' : '复制失败')}>复制原文</Button>
            </div>
            <pre>{item.note || '暂无原文'}</pre>
            <MemoPinList key={item.id} client={client} itemId={item.id}
              onUsed={onUsed} pins={pins} onPatchUi={onPatchUi} onToast={onToast} />
          </section>
        </details>
      ) : item.note ? (
        <section ref={noteSection} className="vh-section cz-memo-note">
          <h3>正文
            <IconButton size="sm" aria-label="复制正文" onClick={() => void copy(item.note, '正文')}><Icon name="copy" size={13} /></IconButton>
          </h3>
          <PinnableNote pins={pins} onPatchUi={onPatchUi} onToast={onToast}>
            <Markdown className="cz-vault-note vh-notebody" text={item.note} variant="vault" onCopy={onUsed} />
          </PinnableNote>
          <MemoPinList key={item.id} client={client} itemId={item.id}
            onUsed={onUsed} pins={pins} onPatchUi={onPatchUi} onToast={onToast} />
        </section>
      ) : rows.length === 0 && customs.length === 0 ? (
        <p className="cz-vault-note cz-vault-note--empty">这条还没有内容，点「编辑」补充。</p>
      ) : null}


    </div>
  );
}

export function FieldRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="vh-field">
      <span className="vh-field__label">{label}</span>
      <div className="vh-field__value cz-vault-field__value">{children}</div>
    </div>
  );
}

/** SecretField 自带复制；这里额外提供「复制后 30 秒尽力清空剪贴板」的按钮 */
export function SecretFieldWithClear({
  what,
  onReveal,
  onUsed,
  onToast,
}: {
  what: string;
  onReveal: () => Promise<string>;
  onUsed?: () => void;
  onToast: (msg: string) => void;
}) {
  return (
    <>
      <SecretField onCopy={onUsed} what={what} onReveal={onReveal} />
      <IconButton
        aria-label={`复制${what}，30 秒后清空剪贴板`}
        variant="ghost"
        size="sm"
        onClick={async () => {
          try {
            const v = await onReveal();
            if (v && (await copySecretWithClear(v))) {
              onUsed?.();
              onToast(`已复制${what}，30 秒后清空剪贴板`);
            }
          } catch (e) {
            onToast(e instanceof Error ? e.message : String(e));
          }
        }}
      >
        <Icon name="key" size={13} />
      </IconButton>
    </>
  );
}

/** 拍照整理时保存的原图：按需取回解密后的字节，用 object URL 展示 */
export function MemoPhoto({ client, attachmentId }: { client: VaultMemoClient; attachmentId: string }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    let made: string | null = null;
    setUrl(null);
    setFailed(false);
    client.photoBlob(attachmentId).then(
      (b) => {
        if (!alive) return;
        made = URL.createObjectURL(b);
        setUrl(made);
      },
      () => alive && setFailed(true),
    );
    return () => {
      alive = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [client, attachmentId]);
  if (failed) return <p className="cz-vault-note cz-vault-note--empty">原图暂不可用（可能还在同步）。</p>;
  if (!url) return null;
  return (
    <a className="cz-vault-photo" href={url} target="_blank" rel="noreferrer">
      <img src={url} alt="拍照原图" />
    </a>
  );
}

export function MemoDetail({ data, gate, tabsClient, devComposeText, onOpenSync, onLeaveSubView }: {
  data: MemoData;
  gate: VaultGate;
  tabsClient?: TabsWebClient;
  devComposeText?: string;
  onOpenSync?: () => void;
  onLeaveSubView?: () => void;
}) {
  const { view, client, settings, setSettings, setView, showToast, memoType, types, withUnlock, store, openItem,
    selected, editing, saving, formError, saveEdit, editItem, setConfirmDelete, confirmDelete, doDelete, patchItemUi, record, togglePin } = data;
  const leave = onLeaveSubView ?? (() => setView('detail'));
  const organizeEnabled = settings?.ai.organize.enabled ?? true;
  const main = (() => {
    if (view === 'settings') {
      return (
        <VaultSettingsView gate={gate}
          client={client}
          settings={settings}
          onSettings={setSettings}
          onBack={leave}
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
          existingItems={data.base}
          keepLoginItems={data.keepLoginItems}
          browserProfiles={data.browserProfiles}
          onCreateProfile={data.createProfile}
          onDone={(id) => {
            data.refreshKeepLogin();
            openItem(id);
            showToast('已保存');
            void store.refresh();
          }}
          onCancel={leave}
          initialText={devComposeText}
        />
      );
    }
    if (view === 'edit' && editing) {
      const sensitiveHas: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(editing.params)) {
        if (v && typeof v === 'object' && 'has' in v) sensitiveHas[k] = !!(v as { has: boolean }).has;
      }
      return (
        <div className="cz-vault-main__scroll">
          <div className="cz-vault-detail__head">
            <IconButton className="cz-vault-detail__back" aria-label="返回列表" variant="ghost" size="sm" onClick={leave}>
              <Icon name="chevron-left" size={15} />
            </IconButton>
            <h2 className="cz-vault-detail__title">编辑「{editing.title || '未命名'}」</h2>
          </div>
          <MemoEditForm
            key={`edit-${editing.id}`}
            mode="edit"
            initial={editing}
            editingId={editing.id}
            existingItems={data.base}
            keepLoginItems={data.keepLoginItems}
            browserProfiles={data.browserProfiles}
            onCreateProfile={data.createProfile}
            types={types}
            sensitiveHas={sensitiveHas}
            busy={saving}
            error={formError}
            submitLabel="保存"
            storageKey="vault-memo-edit"
            onSubmit={(v) => void saveEdit(editing, v)}
            onCancel={leave}
          />
        </div>
      );
    }
    if (!selected) return <div className="vh-dempty">{store.loading ? '正在读取…' : '请选择条目'}</div>;
    const edit = () => editItem(selected.id);
    return (
      <MemoDetailBody key={selected.id} item={selected} types={types} client={client}
        onEdit={edit} onDelete={() => setConfirmDelete(selected)} onFillSecret={edit}
        onToast={showToast} withUnlock={withUnlock} onPatchUi={u => patchItemUi(selected.id, u)}
        onUsed={() => record(selected.id)} onTogglePin={() => void togglePin(selected)}
        profileLabel={data.profileLabel} keepLoginItems={data.keepLoginItems}
        onGroupSaved={() => { void store.refresh(); data.refreshKeepLogin(); }}
        onRefreshKeepLogin={data.refreshKeepLogin} />
    );
  })();
  return (
    <div className="cz-vault-main">
      {main}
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
}
