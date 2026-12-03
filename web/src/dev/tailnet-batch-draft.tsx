// Tailscale 面板「行内确认 + 批量操作」方向稿，只做稿，不接正式组件：
// http://127.0.0.1:5273/?dev=tailnet-batch-draft&theme=dark|light
// 布局 A：单删在该行原地确认；「选择」进入多选，底部批量栏；批量删除弹居中确认卡（B）。
// D1 稳重收束；D2 现代质感（行内左滑确认、悬浮玻璃操作栏、芯片清单）。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../ui/icons/Icon';
import '../ui/tailnet/TailnetPanel.css';
import './tailnet-batch-draft.css';

const DAY = 86_400_000;
type Variant = 'd1' | 'd2';
type Filter = 'all' | 'off' | 'up' | 'exp' | 'stale';

interface Dev {
  id: string; name: string; os: string; ip: string; online: boolean; self?: boolean;
  offDays?: number; offText?: string; ver?: string; up?: boolean; exp?: string; noExpiry?: boolean;
}

const SEED: Dev[] = [
  { id: '1', name: 'home-server', os: 'windows', ip: '100.106.9.14', online: true, self: true, ver: 'v1.106.1', up: true, noExpiry: true },
  { id: '2', name: 'danedemacbook-pro', os: 'macOS', ip: '100.108.140.0', online: true, ver: 'v1.106.1' },
  { id: '3', name: 'hs-hn', os: 'linux', ip: '100.76.155.90', online: true, ver: 'v1.98.3', up: true, exp: '已过期' },
  { id: '4', name: 'cosyee-android', os: 'android', ip: '100.104.35.4', online: false, offDays: 0, offText: '离线 28 分钟' },
  { id: '5', name: 'cosyee-dane', os: 'windows', ip: '100.86.219.97', online: false, offDays: 10, up: true, exp: '已过期' },
  { id: '6', name: 'cosyee-desktop-3q5541l', os: 'windows', ip: '100.80.169.111', online: false, offDays: 10, up: true, exp: '已过期' },
  { id: '7', name: 'cosyee-mac', os: 'macOS', ip: '100.109.221.55', online: false, offDays: 0, offText: '离线 24 分钟', exp: '已过期' },
  { id: '8', name: 'dane', os: 'windows', ip: '100.127.11.101', online: false, offDays: 9, up: true },
  { id: '9', name: 'danemacbook-pro', os: 'macOS', ip: '100.122.233.39', online: false, offDays: 248, up: true, exp: '已过期' },
  { id: '10', name: 'danemacbook-pro-1', os: 'macOS', ip: '100.98.19.35', online: false, offDays: 248, up: true, exp: '已过期' },
  { id: '11', name: 'danemacbook-pro-2', os: 'macOS', ip: '100.97.9.77', online: false, offDays: 230, up: true, exp: '已过期' },
  { id: '12', name: 'danemacbook-pro-3', os: 'macOS', ip: '100.81.231.68', online: false, offDays: 230, up: true, exp: '已过期' },
  { id: '13', name: 'danemacbook-pro-4', os: 'macOS', ip: '100.111.23.88', online: false, offDays: 230, up: true, exp: '已过期' },
  { id: '14', name: 'home-linux', os: 'linux', ip: '100.76.26.34', online: false, offDays: 253, up: true, exp: '已过期' },
  { id: '15', name: 'home-win', os: 'windows', ip: '100.104.97.99', online: false, offDays: 241, up: true, exp: '已过期' },
  { id: '16', name: 'office-win', os: 'windows', ip: '100.70.253.9', online: false, offDays: 15, up: true, exp: '7 天后过期' },
];
// 稿件里模拟一台删除失败，演示部分失败的反馈
const FAIL_ID = '15';

const isStale = (d: Dev) => !d.self && !d.online && (d.offDays ?? 0) > 30;
const offText = (d: Dev) => d.offText ?? `离线 ${d.offDays} 天`;

function useTheme() {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const q = new URLSearchParams(location.search).get('theme');
    return q === 'light' ? 'light' : 'dark';
  });
  useLayoutEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  return [theme, setTheme] as const;
}

/** 官方九宫格 T：中排 + 底中实心，其余淡 */
export function TailscaleMark({ size = 18 }: { size?: number }) {
  const solid = new Set(['0,1', '1,1', '2,1', '1,2']);
  const cells: JSX.Element[] = [];
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    cells.push(<circle key={`${c},${r}`} cx={3 + c * 5} cy={3 + r * 5} r={1.85} fill="currentColor" fillOpacity={solid.has(`${c},${r}`) ? 1 : 0.32} />);
  }
  return <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">{cells}</svg>;
}

function Check({ on, part, dis }: { on?: boolean; part?: boolean; dis?: boolean }) {
  return (
    <span className={`tbd-ck${on ? ' is-on' : ''}${part ? ' is-part' : ''}${dis ? ' is-dis' : ''}`} aria-hidden="true">
      {!part && <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="M3.5 8.5l3 3 6-7" /></svg>}
    </span>
  );
}

type BatchRun = { ids: string[]; phase: 'ask' | 'run' | 'done'; st: Record<string, 'wait' | 'ok' | 'fail'> };

function Panel({ v }: { v: Variant }) {
  const [devs, setDevs] = useState<Dev[]>(SEED);
  const [filter, setFilter] = useState<Filter>('all');
  const [menuId, setMenuId] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [busyRow, setBusyRow] = useState(false);
  const [picking, setPicking] = useState(false);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [batch, setBatch] = useState<BatchRun | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const timer = useRef<number[]>([]);

  useEffect(() => () => timer.current.forEach(clearTimeout), []);
  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 2400);
    return () => clearTimeout(t);
  }, [toast]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (batch && batch.phase !== 'run') setBatch(null);
      else if (confirmId) setConfirmId(null);
      else if (menuId) setMenuId(null);
      else if (picking) exitPick();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  const online = devs.filter((d) => d.online).length;
  const counts = {
    all: devs.length,
    off: devs.filter((d) => !d.online).length,
    up: devs.filter((d) => d.up).length,
    exp: devs.filter((d) => d.exp).length,
    stale: devs.filter(isStale).length,
  };
  const list = useMemo(() => devs.filter((d) =>
    filter === 'all' ? true : filter === 'off' ? !d.online : filter === 'up' ? d.up : filter === 'exp' ? !!d.exp : isStale(d),
  ), [devs, filter]);
  const pickable = list.filter((d) => !d.self);
  const selInView = pickable.filter((d) => sel.has(d.id)).length;
  const selected = devs.filter((d) => sel.has(d.id));
  const allNoExpiry = selected.length > 0 && selected.every((d) => d.noExpiry);

  function exitPick() { setPicking(false); setSel(new Set()); }
  const toggle = (id: string) => setSel((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const toggleAll = () => setSel((s) => {
    const n = new Set(s);
    if (selInView === pickable.length) pickable.forEach((d) => n.delete(d.id));
    else pickable.forEach((d) => n.add(d.id));
    return n;
  });
  const pickStale = () => { setFilter('stale'); setPicking(true); setConfirmId(null); setSel(new Set(devs.filter(isStale).map((d) => d.id))); };

  const delOne = (d: Dev) => {
    setBusyRow(true);
    timer.current.push(window.setTimeout(() => {
      setDevs((x) => x.filter((y) => y.id !== d.id));
      setConfirmId(null); setBusyRow(false); setToast(`已删除 ${d.name}`);
    }, 500));
  };

  const runBatch = () => {
    if (!batch) return;
    const ids = batch.ids;
    setBatch({ ...batch, phase: 'run' });
    ids.forEach((id, i) => {
      timer.current.push(window.setTimeout(() => {
        setBatch((b) => b && { ...b, st: { ...b.st, [id]: id === FAIL_ID ? 'fail' : 'ok' } });
        if (i === ids.length - 1) {
          const failed = ids.filter((x) => x === FAIL_ID);
          const okIds = ids.filter((x) => x !== FAIL_ID);
          timer.current.push(window.setTimeout(() => {
            setDevs((x) => x.filter((y) => !okIds.includes(y.id)));
            setSel(new Set(failed));
            if (failed.length) setBatch((b) => b && { ...b, phase: 'done' });
            else { setBatch(null); exitPick(); setToast(`已删除 ${okIds.length} 台设备`); }
          }, 380));
        }
      }, 260 * (i + 1)));
    });
  };

  const batchExpiry = () => {
    const next = !allNoExpiry;
    setDevs((x) => x.map((d) => (sel.has(d.id) ? { ...d, noExpiry: next, exp: next ? undefined : d.exp } : d)));
    setToast(`${next ? '已关闭' : '已恢复'} ${sel.size} 台的密钥过期`);
  };

  const filters: [Filter, string, number][] = [
    ['all', '全部', counts.all], ['off', '离线', counts.off], ['up', '可升级', counts.up],
    ['exp', '即将过期', counts.exp], ['stale', '离线 >30 天', counts.stale],
  ];

  const doneOk = batch ? batch.ids.filter((id) => batch.st[id] === 'ok').length : 0;
  const doneFail = batch ? batch.ids.filter((id) => batch.st[id] === 'fail').length : 0;
  const bDevs = batch ? SEED.filter((d) => batch.ids.includes(d.id)) : [];

  return (
    <div className={`cz-tn-pop cz-tn-v2 is-inline tbd-${v}`} role="region" aria-label="Tailscale">
      <div className="cz-tn-phead">
        <div className="cz-tn-phead__stat">
          <div className="cz-tn-big">{online}<small> / {devs.length} 在线</small></div>
          <div className="cz-tn-sub">tail9200c4.ts.net</div>
        </div>
        <div className="cz-tn-phead__acts">
          {!picking && (
            <button type="button" className="cz-tn-btn is-accent"><Icon name="plus" size={14} /><span>添加设备</span></button>
          )}
          <button
            type="button"
            className={`cz-tn-btn${picking ? ' is-accent' : ' is-ghost'}`}
            aria-pressed={picking}
            onClick={() => { if (picking) exitPick(); else { setPicking(true); setConfirmId(null); setMenuId(null); } }}
          >
            {picking ? '完成' : '选择'}
          </button>
          <button type="button" className="cz-tn-icon-btn" aria-label="刷新"><Icon name="refresh" size={15} /></button>
        </div>
      </div>
      <div className="cz-tn-bar" aria-hidden="true">
        <i className="is-ok" style={{ width: `${(online / devs.length) * 100}%` }} />
        <i className="is-off" style={{ width: `${((devs.length - online) / devs.length) * 100}%` }} />
      </div>

      <div className={`cz-tn-body cz-tn-v2__body${picking ? ' has-bar' : ''}`}>
        <div className="cz-tn-filters" role="group" aria-label="设备筛选">
          {filters.map(([k, label, c]) => (
            <button
              key={k} type="button" aria-pressed={filter === k}
              className={`cz-tn-fchip${filter === k ? ' is-on' : ''}${c === 0 ? ' is-dash' : ''}${k === 'up' && c > 0 ? ' is-warn' : ''}`}
              onClick={() => { setFilter(k); setMenuId(null); setConfirmId(null); }}
            >
              <span>{label}</span><span className="cz-tn-num">{c}</span>
            </button>
          ))}
        </div>
        {picking && pickable.length > 0 && (
          <div className="tbd-ftop">
            <button type="button" className="tbd-selall" onClick={toggleAll}>
              <Check on={selInView === pickable.length} part={selInView > 0 && selInView < pickable.length} />
              <span>{selInView === pickable.length ? '取消全选' : `全选当前 ${pickable.length} 台`}</span>
            </button>
          </div>
        )}

        <ul className="cz-tn-devs">
          {list.map((d, idx) => {
            const meta = [d.os, d.ip, d.online ? d.ver : offText(d)].filter(Boolean).join(' · ');
            const confirming = confirmId === d.id;
            const isMenu = menuId === d.id;
            const picked = sel.has(d.id);
            if (confirming) {
              return (
                <li key={d.id} className="cz-tn-dev is-confirm" role="alertdialog" aria-label={`删除 ${d.name}`}>
                  <div className="tbd-rowc">
                    {v === 'd1' && <Icon name="trash" size={14} className="tbd-rowc__ic" />}
                    <div className="tbd-rowc__txt">
                      <div>删除 <b>{d.name}</b>？</div>
                      <small>移出 tailnet，需重新登录才能加入</small>
                    </div>
                    <button type="button" className={`cz-tn-btn${v === 'd2' ? ' is-ghost' : ''}`} disabled={busyRow} onClick={() => setConfirmId(null)} autoFocus>取消</button>
                    {v === 'd1' ? (
                      <button type="button" className="cz-tn-btn is-danger-solid" disabled={busyRow} onClick={() => delOne(d)}>{busyRow ? '删除中…' : '删除'}</button>
                    ) : (
                      <button type="button" className="tbd-rowc__go" disabled={busyRow} onClick={() => delOne(d)}>{busyRow ? '删除中…' : '删除'}</button>
                    )}
                  </div>
                </li>
              );
            }
            return (
              <li
                key={d.id}
                className={`cz-tn-dev${d.online ? '' : ' is-off'}${isMenu ? ' is-menu-open' : ''}${picking ? ' is-pick' : ''}${picked ? ' is-picked' : ''}${d.self ? ' is-self' : ''}`}
                onClick={picking && !d.self ? () => toggle(d.id) : undefined}
                aria-selected={picking ? picked : undefined}
              >
                <span className="tbd-lead">
                  {picking ? <Check on={picked} dis={d.self} /> : <span className={`cz-tn-sdot${d.online ? ' is-ok' : ' is-off'}`} />}
                </span>
                <div className="cz-tn-dev__info">
                  <div className="cz-tn-dev__name">
                    <span className="cz-tn-dev__title">{d.name}</span>
                    {d.self && <span className="cz-tn-badge">本机</span>}
                    {d.exp && <span className="cz-tn-fchip is-warn is-mini">{d.exp}</span>}
                  </div>
                  <div className="cz-tn-dev__meta">{meta}</div>
                </div>
                {d.up && <span className="cz-tn-fchip is-warn is-mini">有新版</span>}
                {!picking && (
                  <button type="button" className="cz-tn-icon-btn cz-tn-more-btn" aria-label={`更多操作：${d.name}`} aria-expanded={isMenu}
                    onClick={() => { setMenuId(isMenu ? null : d.id); setConfirmId(null); }}>
                    <Icon name="more" size={15} />
                  </button>
                )}
                {isMenu && (
                  <div className={`cz-tn-menu${idx >= list.length - 2 && list.length >= 3 ? ' is-up' : ''}`} role="menu">
                    <button type="button" role="menuitem" onClick={() => setMenuId(null)}>改名</button>
                    <button type="button" role="menuitem" onClick={() => { setMenuId(null); setToast('已复制 IP'); }}>复制 IP</button>
                    <button type="button" role="menuitem" onClick={() => setMenuId(null)}>复制 MagicDNS 名</button>
                    <button type="button" role="menuitem" onClick={() => setMenuId(null)}>{d.noExpiry ? '恢复密钥过期' : '关闭密钥过期'}</button>
                    {!d.self && (
                      <>
                        <div className="cz-tn-menu__sep" />
                        <button type="button" role="menuitem" className="is-danger" onClick={() => { setMenuId(null); setConfirmId(d.id); }}>删除设备</button>
                      </>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        {list.length === 0 && <div className="cz-tn-empty">没有符合条件的设备</div>}
      </div>

      {picking ? (
        <div className="tbd-bar" role="toolbar" aria-label="批量操作">
          <span>已选 <span className="tbd-bar__n">{sel.size}</span> 台</span>
          <span className="tbd-bar__grow" />
          <button type="button" className="cz-tn-btn is-ghost" disabled={!sel.size} onClick={() => setToast(`已复制 ${sel.size} 个 IP`)}>
            <Icon name="copy" size={13} /><span>复制 IP</span>
          </button>
          <button type="button" className="cz-tn-btn is-ghost" disabled={!sel.size} onClick={batchExpiry}>
            {allNoExpiry ? '恢复过期' : '关闭过期'}
          </button>
          <button
            type="button" className="cz-tn-btn is-danger-solid" disabled={!sel.size}
            onClick={() => setBatch({ ids: [...sel], phase: 'ask', st: Object.fromEntries([...sel].map((id) => [id, 'wait'])) })}
          >
            <Icon name="trash" size={13} /><span>删除{sel.size ? ` ${sel.size} 台` : ''}</span>
          </button>
        </div>
      ) : (
        <div className="cz-tn-foot">
          <span className="cz-tn-foot__stat">离线超过 30 天：<span className="cz-tn-num">{counts.stale}</span> 台</span>
          <div className="cz-tn-foot__acts">
            <button type="button" className="cz-tn-btn is-ghost" disabled={!counts.stale} onClick={pickStale}>选中清理</button>
            <button type="button" className="cz-tn-btn is-ghost">凭据</button>
          </div>
        </div>
      )}

      {batch && (
        <div className="tbd-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget && batch.phase !== 'run') setBatch(null); }}>
          <div className="tbd-card" role="alertdialog" aria-modal="true" aria-label="批量删除设备">
            <span className="tbd-card__ic"><Icon name={batch.phase === 'done' ? 'alert' : 'trash'} size={17} /></span>
            <div className="tbd-card__title">
              {batch.phase === 'done' ? `已删除 ${doneOk} 台，${doneFail} 台失败` : batch.phase === 'run' ? `正在删除 ${doneOk + doneFail} / ${batch.ids.length}` : `删除 ${batch.ids.length} 台设备？`}
            </div>
            <div className="tbd-card__hint">
              {batch.phase === 'done' ? '失败的设备仍保持选中，可稍后重试。' : '这些设备会移出 tailnet，需要重新登录才能加入。此操作不可撤销。'}
            </div>
            {v === 'd1' ? (
              <ul className="tbd-card__list">
                {bDevs.map((d) => {
                  const st = batch.st[d.id];
                  return (
                    <li key={d.id} className={st === 'ok' ? 'is-done' : st === 'fail' ? 'is-fail' : ''}>
                      <span className={`tbd-card__st${st === 'ok' ? ' is-ok' : st === 'fail' ? ' is-bad' : ''}`}>
                        {st === 'ok' ? <Icon name="check" size={12} /> : st === 'fail' ? <Icon name="close" size={12} /> : '·'}
                      </span>
                      <span className="tbd-card__nm">{d.name}</span>
                      <small>{st === 'fail' ? '403 无权限' : d.ip}</small>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="tbd-chips">
                {bDevs.map((d) => {
                  const st = batch.st[d.id];
                  return <span key={d.id} className={st === 'ok' ? 'is-done' : st === 'fail' ? 'is-fail' : ''} title={st === 'fail' ? '403 无权限' : d.ip}>{d.name}</span>;
                })}
              </div>
            )}
            {batch.phase !== 'ask' && (
              <div className="tbd-card__prog"><i style={{ width: `${((doneOk + doneFail) / batch.ids.length) * 100}%` }} /></div>
            )}
            <div className="tbd-card__btns">
              {batch.phase === 'done' ? (
                <button type="button" className="cz-tn-btn" onClick={() => setBatch(null)} autoFocus>知道了</button>
              ) : (
                <>
                  <button type="button" className="cz-tn-btn" disabled={batch.phase === 'run'} onClick={() => setBatch(null)} autoFocus>取消</button>
                  <button type="button" className="cz-tn-btn is-danger-solid" disabled={batch.phase === 'run'} onClick={runBatch}>
                    {batch.phase === 'run' ? '删除中…' : `删除 ${batch.ids.length} 台`}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {toast && <div className="cz-tn-toast" role="status">{toast}</div>}
    </div>
  );
}

export default function TailnetBatchDraft() {
  const [theme, setTheme] = useTheme();
  const [k, setK] = useState(0);
  return (
    <div className="tbd">
      <header className="tbd__head">
        <div>
          <h1 className="tbd__title">Tailscale 面板 · 行内确认 + 批量操作（方向稿）</h1>
          <p className="tbd__sub">⋯ → 删除设备：行内确认；「选择」进入多选；底部「选中清理」一键选中离线 &gt;30 天；home-win 模拟删除失败</p>
        </div>
        <div className="tbd__seg">
          <button type="button" className={theme === 'dark' ? 'is-on' : ''} onClick={() => setTheme('dark')}>深色</button>
          <button type="button" className={theme === 'light' ? 'is-on' : ''} onClick={() => setTheme('light')}>浅色</button>
          <button type="button" onClick={() => setK((x) => x + 1)}>重置</button>
        </div>
      </header>
      <div className="tbd__icons">
        <span>工具栏图标：</span>
        <span className="tbd__tb" title="现在"><Icon name="tailnet" size={18} /></span><span>现在</span>
        <span className="tbd__tb"><TailscaleMark /></span><span>官方九宫格 T</span>
        <span className="tbd__tb is-on"><TailscaleMark /></span><span>按下态</span>
      </div>
      <main className="tbd__grid" key={k}>
        <section className="tbd__col">
          <div className="tbd__cap"><b>D1 稳重收束</b>淡红确认条 · 底栏批量 · 清单式确认卡</div>
          <Panel v="d1" />
        </section>
        <section className="tbd__col">
          <div className="tbd__cap"><b>D2 现代质感</b>左滑确认 · 悬浮玻璃操作栏 · 芯片确认卡</div>
          <Panel v="d2" />
        </section>
      </main>
    </div>
  );
}
