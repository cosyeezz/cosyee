import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { KeepLoginItem } from '@cosyee/shared';
import { SegmentedControl, Select, StatusDot, TextField } from '../kit';
import { formatUntil } from '../tasks/taskFormat';
import { displayName, leftText, leftTone, listSub, loginStatus, SOCIAL_TILE } from './loginFormat';
import type { useLoginData } from './useLoginData';

export function SiteTile({ item, size = 'md' }: { item: KeepLoginItem; size?: 'md' | 'lg' }) {
  const tile = item.platform ? SOCIAL_TILE[item.platform] : null;
  return (
    <span className={`vh-tile vh-tile--${size}`} style={{ '--hue': tile?.hue ?? 230 } as CSSProperties} aria-hidden="true">
      {tile?.mark ?? displayName(item).slice(0, 1).toUpperCase()}
    </span>
  );
}

const filters = { all: '全部', ok: '正常', bad: '需处理', paused: '暂停' };

export function LoginList({ data, closeDrawer }: { data: ReturnType<typeof useLoginData>; closeDrawer: () => void }) {
  const { groups, now, profiles, curProfile, setProfile, selected, setSelId } = data;
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<keyof typeof filters>('all');
  const current = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { current.current?.scrollIntoView?.({ block: 'nearest' }); }, [selected?.id]);
  const term = query.trim().toLowerCase();
  const matches = (it: KeepLoginItem) => [displayName(it), it.account, it.url, it.name, it.siteLabel].join(' ').toLowerCase().includes(term);
  const counts = { all: 0, ok: 0, bad: 0, paused: 0 };
  const sections = [
    { label: '社交站点', items: groups.social },
    { label: '我的账号', items: groups.accounts },
  ].map(({ label, items }) => ({
    label,
    rows: items.filter(matches).filter(it => {
      const { key } = loginStatus(it, now);
      const state = key === 'ok' || key === 'paused' ? key : 'bad';
      counts.all++;
      counts[state]++;
      return filter === 'all' || filter === state;
    }),
  }));

  const renderRow = (it: KeepLoginItem) => {
    const st = loginStatus(it, now);
    const title = displayName(it);
    const active = selected?.id === it.id;
    return (
      <li key={it.id}>
        <button type="button" ref={active ? current : undefined}
          className={`vh-row vh-login-row${active ? ' is-sel' : ''}${it.enabled ? '' : ' is-off'}`}
          aria-current={active || undefined} onClick={() => { setSelId(it.id); closeDrawer(); }}>
          <SiteTile item={it} />
          <span className="vh-row__main">
            <span className="vh-row__title" title={title}><bdi>{title}</bdi></span>
            <span className="vh-row__sub">
              <StatusDot tone={st.tone} title={st.label} className={st.key === 'logged_out' ? 'vh-breathe' : undefined} />
              <span className="vh-ellip">{listSub(it, now, ts => formatUntil(ts, now).replace('即将运行', '马上'))}</span>
            </span>
          </span>
          <span className={`vh-row__meta is-${leftTone(it, now)}`}>{leftText(it, now)}</span>
        </button>
      </li>
    );
  };

  return (
    <div className="vh-list__inner">
      <div className="vh-list__tools">
        <TextField size="sm" aria-label="搜索网站、账号" placeholder="搜索网站、账号" value={query} onChange={e => setQuery(e.target.value)} />
        {profiles.length > 1 && (
          <Select size="sm" aria-label="浏览器身份" value={curProfile} onValueChange={setProfile}
            options={profiles.map(value => ({ value, label: data.profileLabel(value) }))} />
        )}
        <SegmentedControl size="sm" className="vh-fill vh-login-filter" aria-label="按状态筛选" value={filter} onChange={setFilter}
          items={(Object.keys(filters) as (keyof typeof filters)[]).map(value => ({
            value, label: `${filters[value]} ${counts[value]}`,
          }))} />
      </div>
      <div className="vh-list__scroll">
        <div className="vh-groups">
          {sections.map(({ label, rows }) => rows.length > 0 && (
            <div key={label}>
              <div className="vh-group">{label}</div>
              <ul className="vh-rows" aria-label={label}>{rows.map(renderRow)}</ul>
            </div>
          ))}
          {data.items && sections.every(s => !s.rows.length) && <div className="vh-empty">没有匹配的登录态</div>}
        </div>
      </div>
      <div className="vh-list__foot">{groups.social.length + groups.accounts.length} 条登录态</div>
    </div>
  );
}
