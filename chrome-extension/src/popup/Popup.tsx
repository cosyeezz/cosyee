import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { TabsItem, TabsScope, TabsSettingsResponse, TabsStatsResponse } from '@cosyee/shared';
import { send, type ConnectionState } from '../lib/messages';
import type { IdleTab } from '../tabs/idle';
import { Button, Icon, IconButton, Select, StatusDot, TextField, Toast } from '../ui/kit';
import { ago, errorText, siteOf, until } from '../ui/format';
import { BookmarksSection } from './BookmarksSection';

type View = 'archived' | 'week' | 'open';
const week = 7 * 86400000;
const soon = 86400000;
interface Conn { state: ConnectionState; port: number }
export interface Notice { text: string; variant?: 'neutral' | 'ok' | 'warn' | 'danger' }

const STATE_LABEL: Record<ConnectionState, string> = {
  connected: '已连接', offline: 'Cosyee 未运行', vaultDisabled: '保险箱未启用', unpaired: '未配对',
};

export function Popup() {
  const [conn, setConn] = useState<Conn | null>(null);
  const [settings, setSettings] = useState<TabsSettingsResponse | undefined>();
  const [scope, setScope] = useState<TabsScope>('self');
  const [q, setQ] = useState('');
  const [items, setItems] = useState<TabsItem[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [stats, setStats] = useState<{ open: number; remote: TabsStatsResponse | null } | null>(null);
  const [idle, setIdle] = useState<IdleTab[]>([]);
  const [view, setView] = useState<View>('archived');
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [rev, setRev] = useState(0);
  const noticeTimer = useRef<number>();

  const notify = useCallback((n: Notice) => {
    setNotice(n);
    window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 3200);
  }, []);
  const fail = useCallback((e: unknown) => notify({ text: errorText(e, conn?.port), variant: 'danger' }), [notify, conn?.port]);

  const online = conn?.state === 'connected';
  const paired = !!conn && conn.state !== 'unpaired';

  useEffect(() => {
    send({ type: 'connection' }).then(c => setConn(c), () => setConn({ state: 'offline', port: 7878 }));
    send({ type: 'profile' }).then(p => setSettings(p.settings), () => {});
  }, []);

  const loadStats = useCallback(() => {
    send({ type: 'stats', scope }).then(setStats, () => {});
  }, [scope]);
  const loadIdle = useCallback(() => {
    send({ type: 'idle' }).then(setIdle, () => setIdle([]));
  }, []);
  useEffect(() => { if (paired) { loadStats(); loadIdle(); } else if (conn) send({ type: 'stats', scope: 'self' }).then(setStats, () => {}); }, [paired, conn, loadStats, loadIdle]);

  // 搜索去抖 250ms；离线时不发请求。
  useEffect(() => {
    if (!online) { setItems(null); return; }
    let live = true;
    const t = window.setTimeout(() => {
      send({ type: 'search', q: q.trim() || undefined, scope }).then(r => {
        if (!live) return;
        setItems(r.items);
        setLoadError(null);
      }, e => { if (live) setLoadError(errorText(e, conn?.port)); });
    }, q ? 250 : 0);
    return () => { live = false; window.clearTimeout(t); };
  }, [q, scope, online, conn?.port, rev]);

  const shown = useMemo(() => {
    if (!items) return null;
    if (view !== 'week') return items;
    const from = Date.now() - week;
    return items.filter(i => i.archivedAt >= from);
  }, [items, view]);
  const dueSoon = useMemo(() => idle.filter(t => t.dueAt - Date.now() <= soon), [idle]);
  const profileName = useMemo(() => new Map(settings?.visibleProfiles.map(p => [p.id, p.name]) ?? []), [settings]);

  const restore = async (item: TabsItem) => {
    setBusy(item.id);
    try {
      await send({ type: 'restore', id: item.id, url: item.url });
      setItems(list => list?.filter(i => i.id !== item.id) ?? null);
      loadStats();
    } catch (e) { fail(e); } finally { setBusy(null); }
  };
  const archive = async (ids: number[]) => {
    setBusy('archive');
    try {
      const n = await send({ type: 'archiveNow', ids });
      notify({ text: n ? `已归档 ${n} 个标签，系统通知里可以撤销` : '这些标签现在不满足归档条件', variant: n ? 'ok' : 'neutral' });
      loadIdle(); loadStats();
      setRev(r => r + 1);
    } catch (e) { fail(e); } finally { setBusy(null); }
  };
  const aiSearch = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!q.trim()) return;
    setBusy('ai');
    try {
      await send({ type: 'aiSearch', q: q.trim() });
      notify({ text: '已在 Cosyee 新建会话，到 Cosyee 查看结果', variant: 'ok' });
    } catch (err) { fail(err); } finally { setBusy(null); }
  };

  const scopeOptions = useMemo(() => {
    const others = settings?.visibleProfiles.filter(p => p.id !== settings.profileId) ?? [];
    if (!others.length) return null;
    return [{ value: 'self', label: '我的' }, { value: 'all', label: '全部可见' },
      ...others.map(p => ({ value: p.id, label: p.name }))];
  }, [settings]);

  return (
    <div className="cx-pop">
      <header className="cx-pop__head">
        <span className="cx-pop__title">标签页整理</span>
        {conn && (
          <span className="cx-pop__state" title={conn.state === 'connected' ? `127.0.0.1:${conn.port}` : undefined}>
            <StatusDot tone={conn.state === 'connected' ? 'ok' : conn.state === 'unpaired' ? 'muted' : 'warn'} />
            {STATE_LABEL[conn.state]}
          </span>
        )}
        <span className="cx-pop__spacer" />
        {scopeOptions && (
          <Select size="sm" aria-label="查看谁的归档" value={scope} onValueChange={v => setScope(v)}
            options={scopeOptions} className="cx-pop__scope" />
        )}
        <IconButton size="sm" aria-label="连接与设置" title="连接与设置" onClick={() => chrome.runtime.openOptionsPage()}>
          <Icon name="settings" size={16} />
        </IconButton>
      </header>

      <main className="cx-pop__body">
        {conn?.state === 'unpaired' && (
          <div className="cx-note">
            <Icon name="link" size={14} className="cx-note__icon" />
            <span className="cx-note__body">还没连接 Cosyee。配对后才能归档搜索和分类书签。</span>
            <Button size="sm" variant="primary" className="cx-note__action" onClick={() => chrome.runtime.openOptionsPage()}>去配对</Button>
          </div>
        )}
        {conn?.state === 'offline' && (
          <div className="cx-note cx-note--warn" role="status">
            <Icon name="alert" size={14} className="cx-note__icon" />
            <span className="cx-note__body">Cosyee 未运行。闲置标签照常归档，先存在本机，Cosyee 启动后自动补交；搜索、AI 搜索和书签分类暂不可用。</span>
          </div>
        )}
        {conn?.state === 'vaultDisabled' && (
          <div className="cx-note cx-note--warn" role="status">
            <Icon name="lock" size={14} className="cx-note__icon" />
            <span className="cx-note__body">Cosyee 保险箱未启用。归档先存在本机，启用保险箱后自动补交。</span>
          </div>
        )}

        <form className="cx-pop__search" onSubmit={aiSearch} role="search">
          <TextField size="sm" value={q} onChange={e => setQ(e.target.value)} disabled={!online}
            placeholder={online ? '搜索归档的标题、网址、标签' : '连上 Cosyee 后可搜索'} aria-label="搜索归档"
            prefix={<Icon name="search" size={14} />} className="cx-pop__q" />
          <Button size="sm" type="submit" disabled={!online || !q.trim()} loading={busy === 'ai'}
            title="把搜索词和归档交给 Cosyee 新建会话来找">
            AI 搜索
          </Button>
        </form>

        <div className="cx-stats" role="group" aria-label="筛选">
          <StatButton label="开着" value={stats?.open} active={view === 'open'} onClick={() => setView(view === 'open' ? 'archived' : 'open')} />
          <StatButton label="已归档" value={stats?.remote?.archived} active={view === 'archived'} disabled={!online} onClick={() => setView('archived')} />
          <StatButton label="本周新增" value={stats?.remote?.addedThisWeek} active={view === 'week'} disabled={!online} onClick={() => setView('week')} />
        </div>

        {paired && dueSoon.length > 0 && view !== 'open' && (
          <div className="cx-idle">
            <span className="cx-idle__text"><b>{dueSoon.length}</b> 个标签将在 24 小时内归档</span>
            <Button size="sm" variant="ghost" onClick={() => setView('open')}>查看</Button>
            <Button size="sm" variant="ghost" loading={busy === 'archive'} onClick={() => archive(dueSoon.map(t => t.id))}>现在归档</Button>
          </div>
        )}

        {view === 'open' ? (
          <IdleList idle={idle} paired={paired} busy={busy === 'archive'} onArchive={archive} />
        ) : (
          <ArchiveList items={shown} error={loadError} online={online} query={q} busy={busy} week={view === 'week'}
            selfId={settings?.profileId} names={profileName} onRestore={restore} />
        )}

        <BookmarksSection online={online} notify={notify} />
      </main>

      {notice && (
        <div className="cx-pop__toast" aria-live="polite">
          <Toast variant={notice.variant}>{notice.text}</Toast>
        </div>
      )}
    </div>
  );
}

function StatButton(p: { label: string; value?: number; active: boolean; disabled?: boolean; onClick: () => void }) {
  return (
    <button type="button" className="cx-stat" aria-pressed={p.active} disabled={p.disabled} onClick={p.onClick}>
      <span className="cx-stat__value">{p.value ?? '—'}</span>
      <span className="cx-stat__label">{p.label}</span>
    </button>
  );
}

function IdleList(p: { idle: IdleTab[]; paired: boolean; busy: boolean; onArchive: (ids: number[]) => void }) {
  if (!p.paired) return <p className="cx-empty">配对后才会自动归档闲置标签。</p>;
  if (!p.idle.length) return <p className="cx-empty">没有待归档的标签。固定、正在播放、正在看和常去站点的标签不会归档。</p>;
  return (
    <section className="cx-list" aria-label="待归档的标签">
      <div className="cx-list__head">
        <span>按预计归档时间排序</span>
        <Button size="sm" variant="ghost" loading={p.busy} onClick={() => p.onArchive(p.idle.map(t => t.id))}>全部现在归档</Button>
      </div>
      <ul className="cx-list__rows">
        {p.idle.map(t => (
          <li key={t.id} className="cx-row cx-row--static">
            <span className="cx-row__main">
              <span className="cx-row__title cx-ellipsis" title={t.title}>{t.title}</span>
              <span className="cx-row__meta cx-ellipsis">{siteOf(t.url)} · {ago(t.lastActiveAt)}看过</span>
            </span>
            <span className="cx-row__side">{until(t.dueAt)}</span>
            <Button size="sm" variant="ghost" className="cx-row__act" disabled={p.busy} onClick={() => p.onArchive([t.id])}>归档</Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ArchiveList(p: {
  items: TabsItem[] | null; error: string | null; online: boolean; query: string; busy: string | null; week: boolean;
  selfId?: string; names: Map<string, string>; onRestore: (item: TabsItem) => void;
}) {
  if (!p.online) return null;
  if (p.error) return <p className="cx-empty cx-empty--error">{p.error}</p>;
  if (!p.items) return <p className="cx-empty">正在加载…</p>;
  if (!p.items.length) return (
    <p className="cx-empty">{p.query.trim() ? `没有找到「${p.query.trim()}」，可以试试 AI 搜索` : p.week ? '这周还没有归档' : '还没有归档的标签'}</p>
  );
  return (
    <ul className="cx-list__rows" aria-label="归档的标签，点击重新打开">
      {p.items.map(item => (
        <li key={item.id}>
          <button type="button" className="cx-row" disabled={p.busy === item.id} onClick={() => p.onRestore(item)}
            title={item.summary ? `${item.summary}\n${item.url}` : item.url}>
            <span className="cx-row__main">
              <span className="cx-row__title cx-ellipsis">{item.title || item.url}</span>
              <span className="cx-row__meta cx-ellipsis">
                {siteOf(item.url)}
                {item.labels.slice(0, 3).map(l => <span key={l} className="cx-tag">{l}</span>)}
              </span>
            </span>
            <span className="cx-row__side">
              {p.selfId && item.profileId !== p.selfId && <span className="cx-row__owner cx-ellipsis">{p.names.get(item.profileId) ?? '其他'}</span>}
              {ago(item.archivedAt)}
            </span>
            <Icon name="open-external" size={14} className="cx-row__go" />
          </button>
        </li>
      ))}
    </ul>
  );
}
