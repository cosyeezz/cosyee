// 线路图：账号 → 运行位置 → 出口。单个账号展开和全部线路共用。
import type { CSSProperties } from 'react';
import type { TopologyNode } from '@cosyee/shared';
import { BrandIcon } from '../icons/BrandIcon';
import { Icon } from '../icons/Icon';
import { NodeIcon } from './NodeIcon';
import { layoutMap, type MapAccountItem } from './logic';

const at = (y: number) => ({ '--y': `${y}px` }) as CSSProperties;

function Links({
  height,
  lines,
}: {
  height: number;
  lines: { key: string; from: number; to: number; on: boolean; bad: boolean }[];
}) {
  return (
    <svg className="cz-mg-map__links" viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" aria-hidden="true">
      {/* 突出的线最后画，压在淡线上面 */}
      {[...lines].sort((a, b) => Number(a.on) - Number(b.on)).map((l) => (
        <path
          key={l.key}
          className={`${l.on ? 'is-on' : ''}${l.bad ? ' is-bad' : ''}`}
          vectorEffect="non-scaling-stroke"
          d={`M0 ${l.from}C50 ${l.from} 50 ${l.to} 100 ${l.to}`}
        />
      ))}
    </svg>
  );
}

export function RouteMap({
  accounts,
  nodes,
  focusId,
}: {
  accounts: readonly MapAccountItem[];
  nodes: readonly TopologyNode[];
  /** 突出这个账号的线路，其他淡显 */
  focusId?: string;
}) {
  const m = layoutMap(accounts, nodes);
  const on = (ids: string[]) => !focusId || ids.includes(focusId);
  const cls = (ids: string[]) => `cz-mg-map__item${on(ids) ? '' : ' is-dim'}`;
  const exitOf = (id: string) => m.exits.find((e) => e.ids.includes(id))!;
  const placeOf = (id: string) => m.places.find((p) => p.ids.includes(id))!;
  const second = new Map<string, { key: string; from: number; to: number; on: boolean; bad: boolean }>();
  for (const { account: a } of m.accounts) {
    const p = placeOf(a.id);
    const e = exitOf(a.id);
    const key = `${p.key}>${e.key}`;
    const prev = second.get(key);
    const bad = !e.local && (e.unset || !e.node || e.node.state === 'failed');
    second.set(key, {
      key,
      from: p.y,
      to: e.y,
      on: prev?.on || !focusId || a.id === focusId,
      bad,
    });
  }
  return (
    <div className="cz-mg-map" style={{ '--h': `${m.height}px` } as CSSProperties} role="group" aria-label="网络线路">
      <ul className="cz-mg-map__col" aria-label="账号">
        {m.accounts.map(({ account: a, y }) => (
          <li key={a.id} className={cls([a.id])} style={at(y)} title={a.title}>
            <BrandIcon kind={a.kind} size={14} />
            <span>{a.title}</span>
          </li>
        ))}
      </ul>
      <Links
        height={m.height}
        lines={m.accounts.map(({ account: a, y }) => ({
          key: a.id,
          from: y,
          to: placeOf(a.id).y,
          on: on([a.id]),
          bad: false,
        }))}
      />
      <ul className="cz-mg-map__col" aria-label="运行位置">
        {m.places.map((p) => (
          <li key={p.key} className={cls(p.ids)} style={at(p.y)}>
            <Icon name={p.place === 'host' ? 'host-pc' : 'vm'} size={21} />
            <span>{p.label}</span>
          </li>
        ))}
      </ul>
      <Links height={m.height} lines={[...second.values()]} />
      <ul className="cz-mg-map__col" aria-label="出口">
        {m.exits.map((e) => {
          const bad = !e.local && (e.unset || !e.node || e.node.state === 'failed');
          return (
            <li key={e.key} className={`${cls(e.ids)}${bad ? ' is-bad' : ''}`} style={at(e.y)} title={e.label}>
              {e.node ? <NodeIcon node={e.node} /> : <Icon name={e.local ? 'direct' : 'alert'} size={e.local ? 21 : 14} />}
              <span>{e.label}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
