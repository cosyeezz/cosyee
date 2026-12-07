// 账号弹层改成只读额度看板的两个方向静态稿，只做稿，不接正式组件：
// http://127.0.0.1:5273/?dev=quota-draft&theme=dark|light
// 结构（两版共用）：标题栏「额度 · 更新时间 · 刷新」→ 按服务商分组 → 每个账号两行 → 底部「管理账号」
// 每行第一行：名字 + 套餐（没有不显示）……右端重置倒计时；第二行细条
// A「细条清单」：第二行细条 + 剩余百分比
// B「大数字」：右侧剩余百分比放大、跨两行，第二行只有细条
import { useEffect, useLayoutEffect, type CSSProperties, type PointerEvent } from 'react';
import { BrandIcon, type BrandKind } from '../ui/icons/BrandIcon';
import { Icon } from '../ui/icons/Icon';
import './quota-draft.css';

interface Row {
  name: string;
  /** 套餐，没有就不显示 */
  plan?: string;
  /** 剩余百分比；null = 加载中 */
  left: number | null;
  /** 重置倒计时；没有就不显示 */
  reset?: string;
  /** 最紧张的窗口和组默认窗口不同时标出来 */
  win?: string;
  /** 异常标签 */
  issue?: string;
  /** 查询失败 */
  fail?: boolean;
}

interface Group {
  kind: BrandKind;
  title: string;
  /** 组默认窗口 / 单位 */
  unit: string;
  rows: Row[];
}

const GROUPS: Group[] = [
  {
    kind: 'claude', title: 'Claude 订阅', unit: '5h',
    rows: [
      { name: 'cosyeey', plan: 'Pro', left: 94, reset: '4h09m' },
      { name: 'cosyeex', plan: 'Max', left: 18, reset: '2d03h', win: '7d' },
    ],
  },
  {
    kind: 'agy', title: 'Antigravity', unit: '5h',
    rows: [
      { name: 'jiayu9016@gmail.com', plan: 'Pro', left: 47, reset: '4h57m' },
      { name: 'a-very-long-account-name-for-testing@gmail.com', left: 100, reset: '5h01m' },
    ],
  },
  {
    kind: 'codebuddy', title: 'CodeBuddy', unit: '积分',
    rows: [
      { name: 'Sky', plan: '个人版', left: 67, reset: '12/31' },
      { name: '拾年', plan: '个人版', left: 20, reset: '12/31' },
      { name: '苍松翠柏', plan: '个人版', left: 0, issue: '已用完', reset: '12/31' },
      { name: '欢乐', left: null },
    ],
  },
  {
    kind: 'kiro', title: 'Kiro', unit: '额度',
    rows: [{ name: 'kiro', left: null, fail: true }],
  },
];

type Tone = 'ok' | 'warn' | 'danger';
const toneOf = (left: number): Tone => (left <= 0 ? 'danger' : left <= 20 ? 'warn' : 'ok');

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

/** 悬停聚光：把指针位置写进 CSS 变量 */
const spot = (e: PointerEvent<HTMLElement>) => {
  const r = e.currentTarget.getBoundingClientRect();
  e.currentTarget.style.setProperty('--qd-x', `${e.clientX - r.left}px`);
  e.currentTarget.style.setProperty('--qd-y', `${e.clientY - r.top}px`);
};

function Bar({ left }: { left: number | null }) {
  if (left === null) return <span className="qd-bar is-loading" />;
  return (
    <span className="qd-bar" data-tone={toneOf(left)}>
      <span className="qd-bar__fill" style={{ '--qd-w': `${left}%` } as CSSProperties} />
    </span>
  );
}

function Pct({ row, big }: { row: Row; big?: boolean }) {
  if (row.fail) return <span className={`qd-pct is-fail${big ? ' is-big' : ''}`}>—</span>;
  if (row.left === null) return <span className={`qd-pct is-loading${big ? ' is-big' : ''}`}><span className="qd-skel" /></span>;
  return (
    <span className={`qd-pct${big ? ' is-big' : ''}`} data-tone={toneOf(row.left)}>
      {row.left}<small>%</small>
    </span>
  );
}

function Issue({ row }: { row: Row }) {
  if (row.fail) return <span className="qd-issue is-muted">查询失败</span>;
  if (!row.issue) return null;
  return <span className="qd-issue"><i />{row.issue}</span>;
}

function Reset({ row }: { row: Row }) {
  return (
    <span className="qd-reset">
      {row.win && <span className="qd-win">{row.win}</span>}
      {row.reset ?? ''}
    </span>
  );
}

/** 第一行：名字 + 套餐紧随其后，右端是异常标签和重置倒计时 */
function Top({ row }: { row: Row }) {
  return (
    <div className="qd-row__top">
      <span className="qd-name" title={row.name}>{row.name}</span>
      {row.plan && <span className="qd-plan">{row.plan}</span>}
      <span className="qd-row__end">
        <Issue row={row} />
        <Reset row={row} />
      </span>
    </div>
  );
}

function RowA({ row }: { row: Row }) {
  return (
    <div className="qd-row qd-row--a" tabIndex={0} onPointerMove={spot}>
      <Top row={row} />
      <div className="qd-row__meter">
        <Bar left={row.fail ? 0 : row.left} />
        <Pct row={row} />
      </div>
    </div>
  );
}

function RowB({ row }: { row: Row }) {
  return (
    <div className="qd-row qd-row--b" tabIndex={0} onPointerMove={spot}>
      <div className="qd-row__main">
        <Top row={row} />
        <div className="qd-row__meter">
          <Bar left={row.fail ? 0 : row.left} />
        </div>
      </div>
      <Pct row={row} big />
    </div>
  );
}

function Panel({ variant, empty }: { variant: 'a' | 'b'; empty?: boolean }) {
  const RowC = variant === 'a' ? RowA : RowB;
  return (
    <div className={`qd-pop qd-pop--${variant}`}>
      <header className="qd-head">
        <span className="qd-head__title">额度</span>
        <span className="qd-head__time">1 分钟前更新</span>
        <button type="button" className="qd-icon-btn" aria-label="刷新额度" title="刷新额度"><Icon name="refresh" size={14} /></button>
      </header>
      {empty ? (
        <div className="qd-empty">
          <span className="qd-empty__title">还没有选择要显示的账号</span>
          <span className="qd-empty__desc">在管理账号里打开「在额度面板显示」</span>
        </div>
      ) : (
        <div className="qd-list">
          {GROUPS.map((g) => (
            <section key={g.kind} className="qd-grp">
              <div className="qd-grp__label">
                <BrandIcon kind={g.kind} size={13} />
                <span>{g.title}</span>
                <span className="qd-grp__unit">{g.unit}</span>
              </div>
              {g.rows.map((r) => <RowC key={r.name} row={r} />)}
            </section>
          ))}
        </div>
      )}
      <button type="button" className="qd-foot" onPointerMove={spot}>
        <Icon name="users" size={15} />
        <span>管理账号</span>
        <Icon name="chevron-right" size={14} />
      </button>
    </div>
  );
}

export default function QuotaDraft() {
  useTheme();
  return (
    <div className="qd-page">
      <div className="qd-drafts">
        <div className="qd-col">
          <p className="qd-col__title">A · 细条清单</p>
          <Panel variant="a" />
        </div>
        <div className="qd-col">
          <p className="qd-col__title">B · 大数字</p>
          <Panel variant="b" />
        </div>
        <div className="qd-col">
          <p className="qd-col__title">空状态（两版相同）</p>
          <Panel variant="a" empty />
        </div>
      </div>
    </div>
  );
}
