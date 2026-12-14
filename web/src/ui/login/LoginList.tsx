import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { KeepLoginGroup, KeepLoginItem } from '@cosyee/shared';
import { IconButton, SegmentedControl, StatusDot, TextField } from '../kit';
import { Icon } from '../icons/Icon';
import { ConfirmActionButton } from '../sidebar/ActionButtons';
import { LoginTabsPopover } from './LoginTabsPopover';
import { formatUntil } from '../tasks/taskFormat';
import { errText } from './loginClient';
import {
  bucketRows, displayName, expiresAt, filterLogins, type Group, leftText, leftTone, listSub, loginStatus, mergeGroups,
  SOCIAL_TILE,
} from './loginFormat';
import type { useLoginData } from './useLoginData';

export function SiteTile({ item, size = 'md' }: { item: KeepLoginItem; size?: 'md' | 'lg' }) {
  const tile = item.platform ? SOCIAL_TILE[item.platform] : null;
  return (
    <span className={`vh-tile vh-tile--${size}`} style={{ '--hue': tile?.hue ?? 230 } as CSSProperties} aria-hidden="true">
      {tile?.mark ?? displayName(item).slice(0, 1).toUpperCase()}
    </span>
  );
}

/** 分组名校验：1–20 字、不与其他组（含「其他」）重名；通过返回 null */
export function groupNameError(groups: readonly KeepLoginGroup[], raw: string, exceptId?: string): string | null {
  const name = raw.trim();
  if (!name) return '分组名不能为空';
  if ([...name].length > 20) return '分组名最长 20 个字';
  if (name === '其他' || groups.some(g => g.id !== exceptId && g.name === name)) return '分组名重复';
  return null;
}

export const newGroupId = () => 'g_' + Math.random().toString(16).slice(2, 10);

/** 行内改分组名：Enter 保存、Esc 或失焦取消 */
export function GroupNameField({ initial = '', label, onSubmit, onCancel }: {
  initial?: string;
  label: string;
  onSubmit: (name: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  return (
    <span className="cz-lgroup__editor">
      <TextField autoFocus size="sm" aria-label={label} placeholder="分组名，例如：视频" value={draft} readOnly={saving}
        aria-invalid={error ? true : undefined}
        onChange={e => { setDraft(e.target.value); setError(''); }}
        onBlur={() => { if (!saving) onCancel(); }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key !== 'Escape' && e.key !== 'Enter') return;
          e.preventDefault();
          e.stopPropagation();
          if (e.key === 'Escape') return onCancel();
          if (saving) return;
          setSaving(true);
          void onSubmit(draft.trim()).then(onCancel, err => setError(errText(err))).finally(() => setSaving(false));
        }} />
      {error && <span className="cz-lgroup__err" role="alert">{error}</span>}
    </span>
  );
}

const NEW_EDIT = '__new__';
const filters = { all: '全部', ok: '正常', bad: '需处理', paused: '暂停' };
const OPEN_KEY = 'cz-login-groups-open';

function readOpen(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(OPEN_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
}

export function LoginList({ data, closeDrawer }: { data: ReturnType<typeof useLoginData>; closeDrawer: () => void }) {
  const { rows: allRows, now, selected, setSelId, siteGroups, saveGroups } = data;
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<keyof typeof filters>('all');
  const [open, setOpen] = useState(readOpen);
  // 选中项所在组被折叠时临时展开（不写回本机记录）
  const [peek, setPeek] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const current = useRef<HTMLDivElement>(null);

  const { counts, matches } = filterLogins(data.visible, now, query, filter);
  const rows = matches.length === data.visible.length ? allRows : mergeGroups(matches, now, data.profileLabel);
  const searching = !!query.trim() || filter !== 'all';
  const buckets = bucketRows(rows, siteGroups).filter(b => b.rows.length > 0 || (!searching && !b.virtual));
  const selGroup = buckets.find(b => b.rows.some(r => r.items.some(i => i.id === selected?.id)))?.id ?? null;

  useLayoutEffect(() => {
    if (selGroup && !open.includes(selGroup)) setPeek(selGroup);
    // 只在选中项变化时判断
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id, selGroup]);
  useLayoutEffect(() => { current.current?.scrollIntoView?.({ block: 'nearest' }); }, [selected?.id, peek]);

  const isOpen = (id: string) => searching || open.includes(id) || peek === id;
  const toggle = (id: string) => {
    const wasOpen = isOpen(id);
    if (peek === id) setPeek(null);
    setOpen(prev => wasOpen ? prev.filter(x => x !== id) : [...prev, id]);
  };
  useEffect(() => {
    try { localStorage.setItem(OPEN_KEY, JSON.stringify(open)); } catch { /* 本机存不了就只在本次生效 */ }
  }, [open]);
  const save = (next: KeepLoginGroup[]) => { setErr(''); return saveGroups(next); };

  const renderRow = ({ key, items, lead }: Group) => {
    const active = items.some(i => i.id === selected?.id);
    const it = active && selected ? selected : lead;
    const title = displayName(it);
    const sub = listSub(it, now, ts => formatUntil(ts, now).replace('即将运行', '马上'));
    return (
      <li key={key}>
        <div ref={active ? current : undefined}
          className={`vh-row vh-login-row${active ? ' is-sel' : ''}${it.enabled ? '' : ' is-off'}`}>
          <button type="button" className="vh-login-main" aria-current={active || undefined}
            onClick={() => { setSelId(it.id); closeDrawer(); }}>
            <SiteTile item={it} />
            <span className="vh-row__main">
              <span className="vh-row__title">
                <bdi className="vh-ellip" title={title}>{title}</bdi>
                {expiresAt(it) != null && leftText(it, now) !== '—' && (
                  <span className={`vh-row__meta is-${leftTone(it, now)}`}>{leftText(it, now)}</span>
                )}
              </span>
              <span className="vh-row__sub vh-row__sub--2" title={sub}>{sub}</span>
            </span>
          </button>
        </div>
      </li>
    );
  };

  return (
    <div className="vh-list__inner">
      <div className="vh-list__tools">
        <div className="ui-row vh-login-tools">
          <TextField size="sm" aria-label="搜索网站、账号" placeholder="搜索网站、账号" value={query} onChange={e => setQuery(e.target.value)} />
          <LoginTabsPopover />
        </div>
        <SegmentedControl size="sm" className="vh-fill vh-login-filter" aria-label="按状态筛选" value={filter} onChange={setFilter}
          items={(Object.keys(filters) as (keyof typeof filters)[]).map(value => ({
            value, label: `${filters[value]} ${counts[value]}`,
          }))} />
      </div>
      <div className="vh-list__scroll">
        {err && <p className="cz-lgroup__err cz-lgroup__err--top" role="alert">{err}</p>}
        <div className="cz-lgroups">
          {buckets.map(b => {
            const shown = isOpen(b.id);
            const tones = b.rows.flatMap(r => r.items).map(i => loginStatus(i, now).tone);
            const alert = tones.includes('danger') ? 'danger' : tones.includes('warn') ? 'warn' : null;
            const bodyId = `cz-lgroup-${b.id}`;
            return (
              <section key={b.id} className={`cz-lgroup${shown ? ' is-open' : ''}`} aria-label={b.name}>
                <div className="cz-lgroup__head">
                  {editing === b.id ? (
                    <GroupNameField label="分组名称" initial={b.name} onCancel={() => setEditing(null)}
                      onSubmit={async name => {
                        const bad = groupNameError(siteGroups, name, b.id);
                        if (bad) throw new Error(bad);
                        await save(siteGroups.map(g => g.id === b.id ? { ...g, name } : g));
                      }} />
                  ) : (
                    <button type="button" className="cz-lgroup__toggle" aria-expanded={shown} aria-controls={bodyId}
                      disabled={searching} title={searching ? '筛选时显示全部匹配的分组' : undefined} onClick={() => toggle(b.id)}>
                      <Icon name="chevron" size={12} open={shown} />
                      <span className="cz-lgroup__name">{b.name}</span>
                      <span className="cz-lgroup__count">{b.rows.length}</span>
                      {alert && !shown && <StatusDot tone={alert} title={alert === 'danger' ? '有站点需要处理' : '有站点快到期'} />}
                    </button>
                  )}
                  {!b.virtual && editing !== b.id && (
                    <span className="cz-lgroup__acts">
                      <IconButton size="sm" variant="ghost" aria-label={`重命名分组 ${b.name}`} title="重命名分组" onClick={() => setEditing(b.id)}>
                        <Icon name="pencil" size={12} />
                      </IconButton>
                      <ConfirmActionButton
                        icon="trash"
                        label="删除分组"
                        confirmText={`删除分组「${b.name}」？`}
                        note="组里的站点回到「其他」，登录态不受影响"
                        onConfirm={() => void save(siteGroups.filter(g => g.id !== b.id)).catch(e => setErr(errText(e)))}
                      />
                    </span>
                  )}
                </div>
                {shown && (
                  <div id={bodyId} className="cz-lgroup__body">
                    {b.rows.length ? <ul className="vh-rows">{b.rows.map(renderRow)}</ul>
                      : <p className="cz-lgroup__empty">还没有站点。在右侧详情的「分组」里把站点归到这里</p>}
                  </div>
                )}
              </section>
            );
          })}
          {editing === NEW_EDIT && (
            <div className="cz-lgroup__head">
              <GroupNameField label="新分组名称" onCancel={() => setEditing(null)}
                onSubmit={async name => {
                  const bad = groupNameError(siteGroups, name);
                  if (bad) throw new Error(bad);
                  const id = newGroupId();
                  await save([...siteGroups, { id, name, sites: [] }]);
                  setOpen(prev => [...prev, id]);
                }} />
            </div>
          )}
          {data.items && !buckets.some(b => b.rows.length) && <div className="vh-empty">没有匹配的登录态</div>}
        </div>
      </div>
      <div className="vh-list__foot">
        <span>{matches.length} 条登录态</span>
        <IconButton size="sm" variant="ghost" className="cz-lgroup__add" aria-label="新建分组" title="新建分组"
          disabled={siteGroups.length >= 30} onClick={() => { setEditing(NEW_EDIT); setErr(''); }}>
          <Icon name="folder-plus" size={13} />
        </IconButton>
      </div>
    </div>
  );
}
