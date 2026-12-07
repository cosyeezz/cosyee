// 管理账号改版 + 外观入口的静态稿，只做稿，不接正式组件：
// http://127.0.0.1:5273/?dev=acctmgr-draft&theme=dark|light
// 管理账号：左侧服务商导航（数量 + 异常点），右侧账号两行列表（和额度看板 B 同一套视觉），
// 行尾「眼睛」= 在额度面板显示，「⋯」收纳全部操作；异常时行内只出一个主操作；点行展开详情。
// 外观：顶栏工具箱右侧一个图标按钮，图标随当前主题（月亮 / 太阳 / 半圆），点开三选一。
import { useEffect, useLayoutEffect, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react';
import { BrandIcon, type BrandKind } from '../ui/icons/BrandIcon';
import { Icon } from '../ui/icons/Icon';
import './quota-draft.css';
import './acctmgr-draft.css';

type Tone = 'ok' | 'warn' | 'danger';
const toneOf = (left: number): Tone => (left <= 0 ? 'danger' : left <= 20 ? 'warn' : 'ok');

interface Win { label: string; left: number; reset: string }
interface Acct {
  id: string;
  name: string;
  plan?: string;
  note?: string;
  /** 剩余百分比；undefined = 没有额度数据 */
  left?: number;
  reset?: string;
  win?: string;
  /** 金额余额（DeepSeek） */
  money?: string;
  shown: boolean;
  badges?: string[];
  /** 异常：登录失效 / 需要登录 */
  problem?: { text: string; action: string };
  disabled?: boolean;
  noQuota?: boolean;
  wins?: Win[];
  meta?: string[];
}
interface Prov { kind: BrandKind; title: string; add: string; tip: string; accts: Acct[]; engines?: { name: string; state: string; tone?: Tone }[] }

const PROVS: Prov[] = [
  {
    kind: 'claude', title: 'Claude 订阅', add: '用 claude.ai 登录', tip: 'claude.ai 订阅账号',
    accts: [
      { id: 'c1', name: 'cosyeey', plan: 'Pro', left: 29, reset: '2h29m', shown: true, badges: ['委派默认'],
        wins: [{ label: '5h', left: 29, reset: '2小时29分后' }, { label: '本周', left: 63, reset: '周二 07:59' }],
        meta: ['订阅约 12/09 到期', '登录至 12/27'] },
      { id: 'c2', name: 'cosyeex', plan: 'Pro', left: 6, reset: '49m', shown: true, meta: ['订阅约 12/15 到期', '登录 4 天后失效'] },
      { id: 'c3', name: 'team-max', plan: 'Max', note: '主力', shown: false, problem: { text: '登录已失效', action: '重新登录' } },
      { id: 'c4', name: 'backup-acct', plan: 'Pro', note: '备用', left: 95, reset: '4h50m', shown: false, disabled: true },
      { id: 'c5', name: 'someone-with-a-really-long-display-name', plan: 'Max', note: '公司', shown: false, problem: { text: '需要登录', action: '登录' } },
    ],
  },
  {
    kind: 'api', title: 'API', add: '添加 API 账号', tip: 'API Key、Kiro、CodeBuddy 主账号；类型标签用于主会话同类型自动换号分组',
    engines: [{ name: 'kiro.rs 0.9.9', state: '运行中 · 1/4 可用', tone: 'warn' }, { name: 'Kiro CLI 1.21.0', state: '已登录的 Kiro 账号可直接用作子代理' }],
    accts: [
      { id: 'a1', name: 'RS', note: '100.64.0.10:8990 · 已映射 3 个模型', shown: false, noQuota: true },
      { id: 'a2', name: 'Kiro 个人', plan: 'Kiro', left: 76, reset: '周五', shown: true, badges: ['Kiro CLI 默认'] },
      { id: 'a3', name: 'dev.team@example.com', left: 0, reset: '周三', shown: true },
    ],
  },
  { kind: 'agy', title: 'Antigravity', add: '登录', tip: '', accts: [{ id: 'g1', name: 'jiayu9016@gmail.com', plan: 'Pro', left: 47, reset: '4h57m', shown: true }, { id: 'g2', name: 'cosyee1@gmail.com', plan: 'Pro', left: 100, reset: '5h01m', shown: true }] },
  { kind: 'codex', title: 'Codex', add: '登录', tip: '', accts: [{ id: 'x1', name: 'default', plan: 'Plus', left: 81, reset: '3h12m', shown: false }] },
  { kind: 'codebuddy', title: 'CodeBuddy', add: '登录', tip: '', accts: [{ id: 'b1', name: 'Sky', plan: '个人版', left: 67, reset: '12/31', shown: true }, { id: 'b2', name: '苍松翠柏', plan: '个人版', left: 0, reset: '12/31', shown: true }] },
  { kind: 'dsh', title: 'DeepSeek', add: '登录', tip: '', accts: [{ id: 'd1', name: 'ds-main', money: '¥12.3', shown: true }] },
  { kind: 'pi', title: 'Pi', add: '登录', tip: '', accts: [{ id: 'p1', name: 'openrouter', shown: false, noQuota: true }] },
];

function useTheme() {
  useLayoutEffect(() => {
    const t = new URLSearchParams(location.search).get('theme');
    if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
  }, []);
  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (mq?.matches && !document.documentElement.dataset.motion) document.documentElement.dataset.motion = 'reduce';
  }, []);
}

const spot = (e: PointerEvent<HTMLElement>) => {
  const r = e.currentTarget.getBoundingClientRect();
  e.currentTarget.style.setProperty('--qd-x', `${e.clientX - r.left}px`);
  e.currentTarget.style.setProperty('--qd-y', `${e.clientY - r.top}px`);
};

/** 眼睛：睁开 = 在额度面板显示；闭眼（带斜线）= 不显示 */
function Eye({ on }: { on: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M1.8 8s2.3-4.2 6.2-4.2S14.2 8 14.2 8 11.9 12.2 8 12.2 1.8 8 1.8 8z" />
      {on ? <circle cx="8" cy="8" r="1.9" fill="currentColor" stroke="none" /> : <path d="M3 13L13 3" />}
    </svg>
  );
}

function ThemeGlyph({ mode }: { mode: 'auto' | 'light' | 'dark' }) {
  return (
    <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden="true">
      {mode === 'dark' && <path d="M13 9.6A5.4 5.4 0 016.4 3a5.4 5.4 0 106.6 6.6z" />}
      {mode === 'light' && (<><circle cx="8" cy="8" r="2.8" /><path d="M8 1.6v1.5M8 12.9v1.5M1.6 8h1.5M12.9 8h1.5M3.5 3.5l1 1M11.5 11.5l1 1M3.5 12.5l1-1M11.5 4.5l1-1" /></>)}
      {mode === 'auto' && (<><circle cx="8" cy="8" r="5.6" /><path d="M8 2.4a5.6 5.6 0 010 11.2z" fill="currentColor" stroke="none" /></>)}
    </svg>
  );
}

function Big({ a }: { a: Acct }) {
  if (a.money) return <span className="qd-pct is-big am-money">{a.money}</span>;
  if (a.left === undefined) return <span className="qd-pct is-big is-fail">—</span>;
  return <span className="qd-pct is-big" data-tone={toneOf(a.left)}>{a.left}<small>%</small></span>;
}

function Menu() {
  return (
    <div className="am-menu" role="menu">
      <button type="button" role="menuitem">设为委派默认</button>
      <button type="button" role="menuitem">设为 Kiro CLI 默认</button>
      <button type="button" role="menuitem">改名</button>
      <button type="button" role="menuitem">类型</button>
      <button type="button" role="menuitem"><Icon name="chart" size={13} />用量</button>
      <button type="button" role="menuitem">停用</button>
      <i className="am-menu__sep" />
      <button type="button" role="menuitem" className="is-danger"><Icon name="trash" size={13} />移除</button>
    </div>
  );
}

function Row({ a, open, menu }: { a: Acct; open?: boolean; menu?: boolean }) {
  const line2: ReactNode = a.problem ? (
    <div className="am-problem"><span><i />{a.problem.text}</span><button type="button" className="am-btn">{a.problem.action}</button></div>
  ) : a.noQuota ? (
    <div className="am-sub">{a.note ?? '无额度数据'}</div>
  ) : a.money ? (
    <div className="am-sub">钱包余额</div>
  ) : (
    <div className="qd-row__meter">
      <span className="qd-bar" data-tone={toneOf(a.left ?? 0)}><span className="qd-bar__fill" style={{ '--qd-w': `${a.left ?? 0}%` } as CSSProperties} /></span>
    </div>
  );
  return (
    <div className={`am-row${open ? ' is-open' : ''}${a.disabled ? ' is-disabled' : ''}`}>
      <div className="qd-row qd-row--b am-row__head" tabIndex={0} onPointerMove={spot}>
        <div className="qd-row__main">
          <div className="qd-row__top">
            <span className="qd-name" title={a.name}>{a.name}</span>
            {a.plan && <span className="qd-plan">{a.plan}</span>}
            {a.badges?.map((b) => <span key={b} className="am-badge">{b}</span>)}
            {a.disabled && <span className="am-badge is-muted">已停用</span>}
            <span className="qd-row__end"><span className="qd-reset">{a.reset ?? ''}</span></span>
          </div>
          {line2}
        </div>
        {!a.problem && <Big a={a} />}
        <span className="am-actions">
          <button type="button" className={`am-eye${a.shown ? ' is-on' : ''}`} disabled={a.noQuota}
            aria-pressed={a.shown} aria-label="在额度面板显示"
            title={a.noQuota ? '没有额度数据，不能在额度面板显示' : a.shown ? '在额度面板显示中，点击隐藏' : '点击在额度面板显示'}>
            <Eye on={a.shown && !a.noQuota} />
          </button>
          <button type="button" className={`am-more${menu ? ' is-on' : ''}`} aria-label="更多操作"><Icon name="more" size={15} /></button>
        </span>
      </div>
      {menu && <Menu />}
      {open && (
        <div className="am-detail">
          {a.wins?.map((w) => (
            <div key={w.label} className="am-detail__win">
              <span>{w.label}</span>
              <span className="qd-bar" data-tone={toneOf(w.left)}><span className="qd-bar__fill" style={{ '--qd-w': `${w.left}%` } as CSSProperties} /></span>
              <b>{w.left}%</b>
              <em>{w.reset}</em>
            </div>
          ))}
          <div className="am-detail__meta">{a.meta?.map((m) => <span key={m}>{m}</span>)}</div>
        </div>
      )}
    </div>
  );
}

function Manager({ sel }: { sel: number }) {
  const p = PROVS[sel]!;
  return (
    <div className="am-dlg">
      <header className="am-dlg__head">
        <span className="am-dlg__title">管理账号</span>
        <button type="button" className="am-btn is-ghost"><Icon name="chart" size={14} />总用量</button>
        <button type="button" className="qd-icon-btn" aria-label="关闭"><Icon name="close" size={14} /></button>
      </header>
      <div className="am-dlg__body">
        <nav className="am-nav">
          {PROVS.map((q, i) => {
            const bad = q.accts.filter((a) => a.problem || (a.left === 0)).length;
            return (
              <button key={q.kind} type="button" className={`am-nav__item${i === sel ? ' is-on' : ''}`}>
                <BrandIcon kind={q.kind} size={14} />
                <span className="am-nav__name">{q.title}</span>
                {bad > 0 && <i className="am-nav__dot" title={`${bad} 个异常`} />}
                <span className="am-nav__count">{q.accts.length}</span>
              </button>
            );
          })}
        </nav>
        <section className="am-main">
          <div className="am-main__head">
            <BrandIcon kind={p.kind} size={16} />
            <span className="am-main__title">{p.title}</span>
            <span className="am-main__count">{p.accts.length} 个 · {p.accts.filter((a) => a.shown).length} 个在额度面板</span>
            {p.tip && <span className="am-tip" title={p.tip}><Icon name="info" size={13} /></span>}
            <button type="button" className="am-btn"><Icon name="plus" size={13} />{p.add}</button>
          </div>
          {p.engines && (
            <div className="am-engines">
              {p.engines.map((e) => <span key={e.name}><b>{e.name}</b><em data-tone={e.tone}>{e.state}</em></span>)}
            </div>
          )}
          <div className="am-list">
            {p.accts.map((a, i) => <Row key={a.id} a={a} open={sel === 0 && i === 0} menu={sel === 1 && i === 1} />)}
          </div>
        </section>
      </div>
    </div>
  );
}

function TopBar() {
  const [mode, setMode] = useState<'auto' | 'light' | 'dark'>('dark');
  const opts = [{ m: 'auto' as const, l: '跟随系统' }, { m: 'light' as const, l: '浅色' }, { m: 'dark' as const, l: '深色' }];
  return (
    <div className="am-top">
      <span className="am-top__hint">顶栏右侧（示意）</span>
      <button type="button" className="am-top__btn" aria-label="工具箱" title="工具箱"><Icon name="toolbox" size={18} /></button>
      <span className="am-top__wrap">
        <button type="button" className="am-top__btn is-on" aria-label="外观" title="外观" aria-haspopup="menu" aria-expanded="true"><ThemeGlyph mode={mode} /></button>
        <div className="am-menu am-menu--theme" role="menu">
          {opts.map((o) => (
            <button key={o.m} type="button" role="menuitemradio" aria-checked={mode === o.m} className={mode === o.m ? 'is-checked' : ''} onClick={() => setMode(o.m)}>
              <ThemeGlyph mode={o.m} />{o.l}{mode === o.m && <Icon name="check" size={13} />}
            </button>
          ))}
        </div>
      </span>
    </div>
  );
}

export default function AcctMgrDraft() {
  useTheme();
  return (
    <div className="qd-page am-page">
      <div className="am-stack">
        <div>
          <p className="qd-col__title">外观入口：工具箱右侧的图标，点开三选一</p>
          <TopBar />
        </div>
        <div className="am-pair">
          <div>
            <p className="qd-col__title">Claude 订阅：首行展开详情；第 3、5 行是异常（行内只给一个主操作）；第 4 行已停用</p>
            <Manager sel={0} />
          </div>
          <div>
            <p className="qd-col__title">API：引擎状态在组标题下；第 2 行打开了「⋯」菜单；RS 没有额度，眼睛置灰</p>
            <Manager sel={1} />
          </div>
        </div>
      </div>
    </div>
  );
}
