import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { KeepLoginItem } from '@cosyee/shared';
import { Chip, SegmentedControl, Select, StatusDot, TextField } from '../kit';
import { LoginTabsPopover } from './LoginTabsPopover';
import { formatUntil } from '../tasks/taskFormat';
import { displayName, expiresAt, filterLogins, type Group, leftText, leftTone, listSub, loginStatus, mergeGroups, SOCIAL_TILE } from './loginFormat';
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
  const current = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { current.current?.scrollIntoView?.({ block: 'nearest' }); }, [selected?.id]);
  const { counts, matches } = filterLogins(data.visible, now, query, filter);
  const rows = matches.length === data.visible.length ? groups : mergeGroups(matches, now, data.profileLabel);
  const sections = [
    { label: '社交站点', rows: rows.social },
    { label: '我的账号', rows: rows.accounts },
  ];

  const renderRow = ({ key, items, lead: it }: Group) => {
    const title = displayName(it);
    const sub = listSub(it, now, ts => formatUntil(ts, now).replace('即将运行', '马上'));
    const active = items.some(i => i.id === selected?.id);
    const choose = (item: KeepLoginItem) => { setSelId(item.id); closeDrawer(); };
    const chips = items.slice(0, 3);
    if (active && selected && !chips.includes(selected)) chips[2] = selected;
    return (
      <li key={key}>
        <div ref={active ? current : undefined}
          className={`vh-row vh-login-row${active ? ' is-sel' : ''}${it.enabled ? '' : ' is-off'}`}>
          <button type="button" className="vh-login-main" onClick={() => choose(it)}>
            <SiteTile item={it} />
            <span className="vh-row__main">
              <span className="vh-row__title" title={title}>
                <bdi className="vh-ellip" title={title}>{title}</bdi>
                {expiresAt(it) != null && leftText(it, now) !== '—' && (
                  <span className={`vh-row__meta is-${leftTone(it, now)}`}>{leftText(it, now)}</span>
                )}
              </span>
              <span className="vh-row__sub vh-row__sub--2" title={sub}>{sub}</span>
            </span>
          </button>
          <div className="vh-login-chips">
            {chips.map(item => {
              const st = loginStatus(item, now);
              const name = data.profileLabel(item.profile);
              const hint = [name, st.label, leftText(item, now)].filter(Boolean).join(' · ');
              return (
                <Chip size="sm" key={item.id} title={hint} aria-label={hint} aria-current={item.id === selected?.id || undefined}
                  selected={item.id === selected?.id} onClick={() => choose(item)}>
                  <StatusDot tone={st.tone} className={st.key === 'logged_out' ? 'vh-breathe' : undefined} />
                  <span className="vh-ellip">{name}</span>
                </Chip>
              );
            })}
            {items.length > 3 && <span title={items.map(i => data.profileLabel(i.profile)).join('、')}>+{items.length - 3}</span>}
          </div>
        </div>
      </li>
    );
  };

  return (
    <div className="vh-list__inner">
      <div className="vh-list__tools">
        <TextField size="sm" aria-label="搜索网站、账号" placeholder="搜索网站、账号" value={query} onChange={e => setQuery(e.target.value)} />
        <div className="ui-row vh-login-tools">
          <Select size="sm" aria-label="浏览器身份" value={curProfile} onValueChange={setProfile}
            options={[{ value: '*', label: '全部身份' }, ...profiles.map(value => ({ value, label: data.profileLabel(value) }))]} />
          <LoginTabsPopover />
        </div>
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
      <div className="vh-list__foot">{matches.length} 条登录态</div>
    </div>
  );
}
