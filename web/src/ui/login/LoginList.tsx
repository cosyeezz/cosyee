import { useEffect, useLayoutEffect, useState } from 'react';
import type { KeepLoginGroup } from '@cosyee/shared';
import { api } from '../../core/api';
import { Button, Dialog, IconButton, SegmentedControl, Select, StatusDot, TextField } from '../kit';
import { Icon } from '../icons/Icon';
import { ConfirmActionButton } from '../sidebar/ActionButtons';
import { LoginTabsPopover } from './LoginTabsPopover';
import { defaultClient, errText } from './loginClient';
import { bucketRows, filters, type Group } from './loginFormat';
import { profileGroups, type LoginData, type LoginNavigation } from './useLoginNavigation';
import { LoginState, profileName, ProfileMark, SiteMark, siteName } from './LoginControls';

/** 分组名校验：1–20 字、不与其他组（含「其他」）重名；通过返回 null */
export function groupNameError(groups: readonly KeepLoginGroup[], raw: string, exceptId?: string): string | null {
  const name = raw.trim();
  if (!name) return '分组名不能为空';
  if ([...name].length > 20) return '分组名最长 20 个字';
  if (name === '其他' || groups.some(g => g.id !== exceptId && g.name === name)) return '分组名重复';
  return null;
}

export const newGroupId = () => 'g_' + Math.random().toString(16).slice(2, 10);

/** 点击按钮或按 Enter 保存，按 Esc 取消。失焦时保留输入。 */
export function GroupNameField({ initial = '', label, onSubmit, onCancel }: {
  initial?: string;
  label: string;
  onSubmit: (name: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const save = () => {
    if (saving) return;
    setSaving(true);
    void onSubmit(draft.trim()).then(onCancel, err => setError(errText(err))).finally(() => setSaving(false));
  };
  return (
    <span className="cz-lgroup__editor">
      <TextField autoFocus size="sm" aria-label={label} placeholder="分组名，例如：视频" value={draft} readOnly={saving}
        aria-invalid={error ? true : undefined}
        onChange={e => { setDraft(e.target.value); setError(''); }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key !== 'Escape' && e.key !== 'Enter') return;
          e.preventDefault();
          e.stopPropagation();
          if (saving) return;
          if (e.key === 'Escape') return onCancel();
          save();
        }} />
      <IconButton aria-label="保存分组" disabled={saving} onClick={save}><Icon name="check" size={16} /></IconButton>
      <IconButton aria-label="取消编辑分组" disabled={saving} onClick={onCancel}><Icon name="close" size={16} /></IconButton>
      {error && <span className="cz-lgroup__err" role="alert">{error}</span>}
    </span>
  );
}

interface MigrationReport {
  total: number; imported: number; skipped: number; merged: number;
  pending: { sourceId: string; siteId: string; profile: string; reason: string }[];
}

function MigrationSummary() {
  const [report, setReport] = useState<MigrationReport | null>(null);
  const [opened, setOpened] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void api.keepLoginMigration().then(({ report }) => {
      if (active && report && Array.isArray(report.pending)) setReport(report as unknown as MigrationReport);
    }, () => { if (active) setError('无法读取迁移报告'); });
    return () => { active = false; };
  }, []);
  if (error) return <span role="alert">{error}</span>;
  if (!report?.total) return null;
  return <>
    <Button size="sm" variant="ghost" onClick={() => setOpened(true)}>迁移待确认 {report.pending.length}</Button>
    {opened && <Dialog scrimClassName="cz-login-dialog-scrim" size="md" dismiss="form" title="旧登录态迁移" onClose={() => setOpened(false)}>
      <p>来源 {report.total} · 导入 {report.imported} · 合并 {report.merged} · 跳过 {report.skipped}</p>
      {report.pending.map((p, i) => <p key={i}>{p.sourceId} · {p.siteId} · {p.profile || '未绑定'} · {p.reason}</p>)}
    </Dialog>}
  </>;
}

const NEW_EDIT = '__new__';
interface Props {
  data: LoginData;
  nav: LoginNavigation;
  onAdd: () => void;
  onCreateProfile: () => void;
}

export function LoginList({ data, nav, onAdd, onCreateProfile }: Props) {
  const { siteGroups, selected } = data;
  const { page, profiles } = nav;
  const [editing, setEditing] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [searching, setSearching] = useState(false);
  useLayoutEffect(() => {
    setSearching(false);
    setEditing(null);
    setErr('');
  }, [page.view]);
  const search = profiles ? page.profileQuery : data.query;
  const setSearch = (value: string) => {
    if (!profiles) data.setQuery(value);
    nav.clearSource(profiles ? { profileQuery: value } : {});
  };
  const filtered = !!data.query.trim() || data.filter !== 'all';
  const buckets = bucketRows(data.rows, siteGroups).filter(b => b.rows.length || (!filtered && !b.virtual));
  const save = (next: KeepLoginGroup[]) => { setErr(''); return data.saveGroups(next); };
  const shown = (key: string) => !page.closed.includes(key);
  const groupHead = (id: string, name: string, count: number, warning = false) => (
    <Button variant="ghost" className="cz-lgroup__toggle" aria-expanded={shown(id)} onClick={() => nav.toggleGroup(id)}>
      <span className="cz-lgroup__name">{name}</span>
      <Icon name="chevron" size={12} open={shown(id)} />
      {!shown(id) && <span className="cz-lgroup__count">{count}</span>}
      {warning && !shown(id) && <StatusDot tone="warn" title="有账号待处理" />}
    </Button>
  );
  const renderSite = ({ key, items, lead }: Group) => (
    <li className="cz-login-site" key={key}>
      <Button variant="ghost" className="cz-site-toggle" aria-expanded={shown('site:' + key)}
        onClick={() => nav.toggleGroup('site:' + key)}>
        <SiteMark item={lead} small />
        <bdi>{siteName(lead)}</bdi>
        {items.length > 1 && <span>{items.length} 个账号</span>}
        <Icon name="chevron" size={13} open={shown('site:' + key)} />
      </Button>
      {shown('site:' + key) && items.map(it => {
        const active = it.id === selected?.id;
        return <button key={it.id} type="button" data-login-id={it.id} aria-current={active || undefined}
          className={'vh-row vh-login-row' + (active ? ' is-sel' : '')} onClick={() => nav.selectSite(it.id)}>
          <span className="vh-row__main">
            <bdi>{it.account}</bdi>
            <span className="cz-login-sub">{it.profile && <bdi>{profileName(it, data)}</bdi>}<LoginState item={it} now={data.now} /></span>
          </span>
          {active && <Icon name="check" size={14} />}
        </button>;
      })}
    </li>
  );

  const renderProfiles = () => profileGroups.map(group => {
    const members = nav.visible.filter(p => nav.groupOf(p) === group);
    if (!members.length) return null;
    const id = 'profile:' + group;
    return <section key={id} className="cz-lgroup" aria-label={group}>
      <div className="cz-lgroup__head">{groupHead(id, group, members.length)}</div>
      {shown(id) && members.map(p => {
        const rows = nav.assigned.get(p.id) ?? [];
        const bad = rows.filter(i => i.conflict || i.status !== 'in').length;
        const active = nav.profile?.id === p.id;
        return <button type="button" key={p.id} data-profile-id={p.id}
          className={'vh-row vh-profile-row' + (active ? ' is-sel' : '')} aria-current={active || undefined}
          onClick={() => nav.selectProfile(p)}>
          <ProfileMark profile={p} group={group} />
          <span className="vh-row__main">
            <bdi>{p.name}</bdi>
            <span className="cz-login-sub">
              <StatusDot tone={!rows.length ? 'muted' : bad ? 'warn' : 'ok'} />
              {rows.length ? new Set(rows.map(i => i.siteId)).size + ' 个网站' : '尚未添加网站'}
              {bad > 0 && ' · 需处理 ' + bad}
            </span>
          </span>
          {active && <Icon name="check" size={14} />}
        </button>;
      })}
    </section>;
  });

  const searchLabel = profiles ? '搜索身份、网站或账号' : '搜索网站、账号或身份';
  const loginCount = profiles ? nav.visible.reduce((n, p) => n + (nav.assigned.get(p.id)?.length ?? 0), 0) : data.visible.length;
  return <div className="vh-list__inner cz-login-list">
    <div className="vh-list__tools">
      <SegmentedControl className="vh-browser-nav" aria-label="内置浏览器视角" value={page.view}
        items={[{ value: 'sites', label: '按网站' }, { value: 'profiles', label: '按浏览器身份' }]}
        onChange={nav.switchView} />
      <div className="cz-login-tools">
        {profiles ? <Select aria-label="按身份分组筛选" value={page.groupFilter || 'all'}
          className="cz-login-filter" onValueChange={v => nav.clearSource({ groupFilter: v === 'all' ? '' : v })}
          renderValue={o => <><Icon name="funnel" size={15} />{o?.label}</>}
          options={[{ value: 'all', label: '全部分组' }, ...profileGroups.map(g => ({ value: g, label: g }))]} />
          : <Select aria-label="按状态筛选" value={data.filter} className="cz-login-filter"
            renderValue={o => <><Icon name="funnel" size={15} />{o?.value === 'all' ? '全部状态' : filters[o?.value ?? 'all']}</>}
            onValueChange={v => { nav.clearSource({}); data.setFilter(v); }}
            options={(Object.keys(filters) as (keyof typeof filters)[]).map(value =>
              ({ value, label: filters[value] + ' ' + data.counts[value] }))} />}
        <span>{profiles ? nav.visible.length + ' 个身份' : data.rows.accounts.length + ' 个网站'} · {loginCount} 条登录</span>
        <IconButton aria-label={searchLabel} aria-pressed={searching || !!search} onClick={() => {
          setSearch(''); setSearching(!(searching || search));
        }}><Icon name={searching || search ? 'close' : 'search'} size={16} /></IconButton>
      </div>
      {(searching || !!search) && <TextField type="search" autoFocus aria-label={searchLabel} placeholder={searchLabel}
        value={search} onChange={e => setSearch(e.target.value)} onKeyDown={e => {
          if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); setSearch(''); setSearching(false); }
        }} />}
    </div>
    <div className="vh-list__scroll" ref={nav.list} onScroll={nav.onListScroll}>
      {err && <p role="alert">{err}</p>}
      {data.err ? <div className="vh-empty" role="alert">{data.err}<Button onClick={data.load}>重试</Button></div>
        : !data.items || profiles && !data.profilesLoaded ? <div className="vh-empty">正在读取…<Button onClick={data.reloadProfiles}>重试</Button></div>
        : profiles ? (nav.visible.length ? renderProfiles() : <div className="vh-empty">没有匹配的身份</div>) : <>
          {buckets.map(b => {
            const id = 'bucket:' + b.id;
            return <section key={b.id} className="cz-lgroup" aria-label={b.name}>
              <div className="cz-lgroup__head">
                {editing === b.id ? <GroupNameField label="分组名称" initial={b.name} onCancel={() => setEditing(null)}
                  onSubmit={async name => {
                    const bad = groupNameError(siteGroups, name, b.id);
                    if (bad) throw new Error(bad);
                    await save(siteGroups.map(g => g.id === b.id ? { ...g, name } : g));
                  }} /> : groupHead(id, b.name, b.rows.length, b.rows.some(row => row.items.some(i => i.status !== 'in')))}
                {!b.virtual && editing !== b.id && <span className="cz-lgroup__acts">
                  <IconButton aria-label={'重命名分组 ' + b.name} onClick={() => setEditing(b.id)}><Icon name="pencil" size={14} /></IconButton>
                  <ConfirmActionButton icon="trash" label="删除分组" confirmText={'删除分组「' + b.name + '」？'}
                    note="组里的站点回到「其他」，登录态不受影响"
                    onConfirm={() => void save(siteGroups.filter(g => g.id !== b.id)).catch(e => setErr(errText(e)))} />
                </span>}
              </div>
              {shown(id) && (b.rows.length ? <ul className="vh-rows">{b.rows.map(renderSite)}</ul> :
                <p className="cz-lgroup__empty">暂无网站</p>)}
            </section>;
          })}
          {editing === NEW_EDIT && <div className="cz-lgroup__head">
            <GroupNameField label="新分组名称" onCancel={() => setEditing(null)} onSubmit={async name => {
              const bad = groupNameError(siteGroups, name);
              if (bad) throw new Error(bad);
              await save([...siteGroups, { id: newGroupId(), name, sites: [] }]);
            }} />
          </div>}
          {!data.visible.length && <div className="vh-empty">没有匹配的登录态</div>}
        </>}
    </div>
    <div className="vh-list__foot">
      <Button variant="ghost" onClick={profiles ? onCreateProfile : onAdd} aria-label={profiles ? '新建身份' : '添加登录态'}>
        <Icon name="plus" size={15} />{profiles ? '新建身份' : '添加账号'}
      </Button>
      {!profiles && data.client === defaultClient && <MigrationSummary />}
      <span className="cz-login-foot-actions">
        <LoginTabsPopover />
        {profiles ? <IconButton aria-label="刷新身份" onClick={data.reloadProfiles}><Icon name="refresh" size={16} /></IconButton>
          : <IconButton aria-label="新建分组" disabled={siteGroups.length >= 30} onClick={() => { setEditing(NEW_EDIT); setErr(''); }}>
            <Icon name="folder-plus" size={16} />
          </IconButton>}
      </span>
    </div>
  </div>;
}
