// 工具箱「设计系统」两个质感方向静态稿（布局已定：浮层总览 B + 点哪改哪编辑页 C + 左侧规范分组导航）。
// 只做稿，不接正式组件：http://127.0.0.1:5273/?dev=design-system-draft&dir=1|2&view=pop|editor&theme=dark|light
// 方向 1「工作台」：实底、发丝分隔、锚定检查器，稳重收束
// 方向 2「画布」：环境光点阵画布、磨砂浮动工具条与导航、胶囊滑块、聚光单元格
// 推荐混搭（默认，dir=3）：方向 1 的停靠骨架 + 方向 2 的磨砂浮层、检查器、滑动胶囊与聚光
// 编辑器外壳用应用自己的变量；预览区（陈列页）用所选设计的变量（--p-*），两者互不影响。
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Icon, type IconName } from '../ui/icons/Icon';
import './design-system-draft.css';

type Mode = 'dark' | 'light';
type Step = 'sm' | 'md' | 'lg' | 'pill';
type PalKey = 'bg' | 'elev' | 'input' | 'hover' | 'border' | 'text' | 'text2' | 'text3' | 'accent' | 'onAccent' | 'ok' | 'warn' | 'danger';
type Pal = Record<PalKey, string>;

interface Recipe { btnR: Step; btnH: 'sm' | 'md'; chipR: Step; inputR: Step; inputH: 'sm' | 'md'; cardR: Step }
interface Design {
  id: string;
  name: string;
  note: string;
  pal: Record<Mode, Pal>;
  radius: [number, number, number];
  ctl: [number, number];
  fs: [number, number, number, number];
  recipe: Recipe;
}

const BASE_DESIGNS: Design[] = [
  {
    id: 'stone', name: '暖石墨', note: '当前 · 暖中性、磨砂', radius: [6, 10, 14], ctl: [26, 32], fs: [11, 12, 13, 16],
    recipe: { btnR: 'md', btnH: 'md', chipR: 'pill', inputR: 'md', inputH: 'md', cardR: 'lg' },
    pal: {
      dark: { bg: '#1b1916', elev: '#24221f', input: '#262320', hover: '#302d2a', border: '#2e2b28', text: '#ece9e5', text2: '#bcb8b4', text3: '#99958f', accent: '#e8e2d8', onAccent: '#1b1916', ok: '#3ddc97', warn: '#f5a524', danger: '#ff5d5d' },
      light: { bg: '#fcfcfb', elev: '#ffffff', input: '#ffffff', hover: '#efeeeb', border: '#e7e5e1', text: '#1d1c1a', text2: '#4a4845', text3: '#6b6864', accent: '#2b2723', onAccent: '#f6f2ec', ok: '#0f9d63', warn: '#c77d0a', danger: '#dc2f3f' },
    },
  },
  {
    id: 'mist', name: '冷雾', note: '冷灰蓝、直角利落', radius: [4, 6, 8], ctl: [26, 30], fs: [11, 12, 13, 16],
    recipe: { btnR: 'sm', btnH: 'md', chipR: 'sm', inputR: 'sm', inputH: 'md', cardR: 'md' },
    pal: {
      dark: { bg: '#15181c', elev: '#1d2127', input: '#20252b', hover: '#262b32', border: '#272c33', text: '#e6e9ee', text2: '#b2b8c2', text3: '#8a919c', accent: '#9db8e8', onAccent: '#10141a', ok: '#4fc99a', warn: '#e8a93a', danger: '#f06a6a' },
      light: { bg: '#f7f8fa', elev: '#ffffff', input: '#ffffff', hover: '#eceff3', border: '#e1e5ea', text: '#161a20', text2: '#444b55', text3: '#8a929c', accent: '#2f5fb3', onAccent: '#ffffff', ok: '#11935f', warn: '#b9790c', danger: '#cf3442' },
    },
  },
  {
    id: 'paper', name: '纸本', note: '暖纸色、大圆角', radius: [8, 14, 20], ctl: [28, 34], fs: [11.5, 12.5, 13.5, 17],
    recipe: { btnR: 'pill', btnH: 'md', chipR: 'pill', inputR: 'md', inputH: 'md', cardR: 'lg' },
    pal: {
      dark: { bg: '#1e1c19', elev: '#292622', input: '#2b2824', hover: '#34302b', border: '#3a3631', text: '#f1ece4', text2: '#c7c0b5', text3: '#9c958a', accent: '#e0a96d', onAccent: '#1e1c19', ok: '#8fbf7a', warn: '#e2a54a', danger: '#e46b5c' },
      light: { bg: '#f6f1e8', elev: '#fffdf8', input: '#fffdf8', hover: '#ece5d8', border: '#e2d9ca', text: '#2a241c', text2: '#5a5145', text3: '#7d7365', accent: '#b4652a', onAccent: '#ffffff', ok: '#4f8a3c', warn: '#a96d12', danger: '#c2412f' },
    },
  },
];

const PAL_META: { key: PalKey; label: string; role: string; uses: number }[] = [
  { key: 'bg', label: '画布', role: 'surface-0', uses: 41 },
  { key: 'elev', label: '浮起', role: 'surface-1', uses: 63 },
  { key: 'input', label: '输入', role: 'surface-input', uses: 18 },
  { key: 'hover', label: '悬停', role: 'surface-hover', uses: 77 },
  { key: 'border', label: '分隔', role: 'line', uses: 96 },
  { key: 'text', label: '正文', role: 'text-1', uses: 212 },
  { key: 'text2', label: '次要', role: 'text-2', uses: 148 },
  { key: 'text3', label: '弱', role: 'text-3', uses: 131 },
  { key: 'accent', label: '强调', role: 'accent', uses: 54 },
  { key: 'onAccent', label: '强调上文字', role: 'on-accent', uses: 15 },
  { key: 'ok', label: '成功', role: 'ok', uses: 22 },
  { key: 'warn', label: '警告', role: 'warn', uses: 19 },
  { key: 'danger', label: '危险', role: 'danger', uses: 27 },
];

// 对比度检查：哪个颜色叠在哪个底上、门槛多少
const CONTRAST_RULES: { fg: PalKey; bg: PalKey; min: number; label: string }[] = [
  { fg: 'text', bg: 'bg', min: 4.5, label: '正文 / 画布' },
  { fg: 'text2', bg: 'elev', min: 4.5, label: '次要 / 浮起' },
  { fg: 'text3', bg: 'bg', min: 3, label: '弱 / 画布' },
  { fg: 'onAccent', bg: 'accent', min: 4.5, label: '强调上文字 / 强调' },
  { fg: 'danger', bg: 'bg', min: 3, label: '危险 / 画布' },
  { fg: 'warn', bg: 'bg', min: 3, label: '警告 / 画布' },
];

function lum(hex: string) {
  const m = hex.replace('#', '');
  const n = m.length === 3 ? m.split('').map((c) => c + c).join('') : m;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string) {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}
const isHex = (s: string) => /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(s);

function failures(d: Design) {
  const out: { mode: Mode; label: string; ratio: number; min: number }[] = [];
  (['dark', 'light'] as Mode[]).forEach((mode) => {
    CONTRAST_RULES.forEach((r) => {
      const ratio = contrast(d.pal[mode][r.fg], d.pal[mode][r.bg]);
      if (ratio < r.min) out.push({ mode, label: r.label, ratio, min: r.min });
    });
  });
  return out;
}

function vars(d: Design, mode: Mode): CSSProperties {
  const p = d.pal[mode];
  const r = (s: Step) => (s === 'pill' ? '999px' : `${d.radius[s === 'sm' ? 0 : s === 'md' ? 1 : 2]}px`);
  const h = (s: 'sm' | 'md') => `${d.ctl[s === 'sm' ? 0 : 1]}px`;
  const v: Record<string, string> = {
    '--p-bg': p.bg, '--p-elev': p.elev, '--p-input': p.input, '--p-hover': p.hover, '--p-border': p.border,
    '--p-text': p.text, '--p-text2': p.text2, '--p-text3': p.text3, '--p-accent': p.accent, '--p-on-accent': p.onAccent,
    '--p-ok': p.ok, '--p-warn': p.warn, '--p-danger': p.danger,
    '--p-r1': `${d.radius[0]}px`, '--p-r2': `${d.radius[1]}px`, '--p-r3': `${d.radius[2]}px`,
    '--p-h1': `${d.ctl[0]}px`, '--p-h2': `${d.ctl[1]}px`,
    '--p-fs1': `${d.fs[0]}px`, '--p-fs2': `${d.fs[1]}px`, '--p-fs3': `${d.fs[2]}px`, '--p-fs4': `${d.fs[3]}px`,
    '--p-btn-r': r(d.recipe.btnR), '--p-btn-h': h(d.recipe.btnH), '--p-chip-r': r(d.recipe.chipR),
    '--p-input-r': r(d.recipe.inputR), '--p-input-h': h(d.recipe.inputH), '--p-card-r': r(d.recipe.cardR),
    colorScheme: mode,
  };
  return v as CSSProperties;
}

/* ───────── 陈列页 ───────── */

type SecId = 'color' | 'type' | 'shape' | 'button' | 'chip' | 'input' | 'card' | 'menu';
const SECTIONS: { id: SecId; group: '规范' | '组件'; label: string; icon: IconName; meta: string }[] = [
  { id: 'color', group: '规范', label: '颜色', icon: 'image', meta: '13' },
  { id: 'type', group: '规范', label: '字号', icon: 'pencil', meta: '4 档' },
  { id: 'shape', group: '规范', label: '圆角与高度', icon: 'maximize', meta: '3+2' },
  { id: 'button', group: '组件', label: '按钮', icon: 'tag', meta: '4×5' },
  { id: 'chip', group: '组件', label: '芯片与徽标', icon: 'bookmark', meta: '5 种' },
  { id: 'input', group: '组件', label: '输入与开关', icon: 'key', meta: '5 种' },
  { id: 'card', group: '组件', label: '卡片与设置行', icon: 'file', meta: '2 种' },
  { id: 'menu', group: '组件', label: '菜单', icon: 'more', meta: '1 种' },
];

type Pick = (target: string, el: HTMLElement) => void;

function Cell({ id, cap, pick, sel, children, wide }: { id: string; cap: string; pick: Pick; sel: string | null; children: ReactNode; wide?: boolean }) {
  return (
    <div
      className={`ds-cell${sel === id ? ' is-sel' : ''}${wide ? ' is-wide' : ''}`}
      role="button"
      tabIndex={0}
      onClick={(e) => { e.stopPropagation(); pick(id, e.currentTarget); }}
      onKeyDown={(e) => { if (e.key === 'Enter') pick(id, e.currentTarget); }}
      onMouseMove={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        e.currentTarget.style.setProperty('--mx', `${e.clientX - r.left}px`);
        e.currentTarget.style.setProperty('--my', `${e.clientY - r.top}px`);
      }}
    >
      <div className="ds-cell__stage">{children}</div>
      <div className="ds-cell__cap">{cap}</div>
    </div>
  );
}

function Gallery({ d, mode, pick, sel, scope, only }: { d: Design; mode: Mode; pick: Pick; sel: string | null; scope: string; only?: boolean }) {
  const p = d.pal[mode];
  const k = (s: string) => `${scope}:${s}`;
  const states = ['默认', '悬停', '按下', '禁用', '加载'] as const;
  const stCls = ['', ' is-hover', ' is-press', ' is-disabled', ' is-loading'];
  return (
    <div className="ds-gallery" style={vars(d, mode)} data-only={only ? '1' : undefined}>
      <section className="ds-sec" id={`${scope}-color`}>
        <header className="ds-sec__hd"><h3>颜色</h3><span>13 个角色 · 业务只能引用角色名</span></header>
        <div className="ds-swatches">
          {PAL_META.map((m) => (
            <Cell key={m.key} id={k(`color.${m.key}`)} cap={m.label} pick={pick} sel={sel}>
              <span className="ds-sw" style={{ background: p[m.key] }} />
              <span className="ds-sw__hex">{p[m.key]}</span>
            </Cell>
          ))}
        </div>
      </section>

      <section className="ds-sec" id={`${scope}-type`}>
        <header className="ds-sec__hd"><h3>字号</h3><span>4 档 · 不在阶梯里的字号会被程序检查拦下</span></header>
        <div className="ds-grid ds-grid--1">
          {(['xs 角标、说明', 'sm 列表、按钮', 'md 正文', 'lg 标题'] as const).map((t, i) => (
            <Cell key={t} id={k(`fs.${i}`)} cap={`${t.split(' ')[0]} · ${d.fs[i]}px`} pick={pick} sel={sel} wide>
              <span className="ds-type" style={{ fontSize: `var(--p-fs${i + 1})`, fontWeight: i === 3 ? 600 : 400 }}>{t.split(' ')[1]} · 设计系统让每一处界面都说同一种语言</span>
            </Cell>
          ))}
        </div>
      </section>

      <section className="ds-sec" id={`${scope}-shape`}>
        <header className="ds-sec__hd"><h3>圆角与高度</h3><span>圆角 3 档 + 胶囊 · 控件高度 2 档</span></header>
        <div className="ds-grid">
          {(['sm', 'md', 'lg'] as const).map((s, i) => (
            <Cell key={s} id={k(`radius.${i}`)} cap={`r-${s} · ${d.radius[i]}px`} pick={pick} sel={sel}>
              <span className="ds-shape" style={{ borderRadius: `var(--p-r${i + 1})` }} />
            </Cell>
          ))}
          {(['sm', 'md'] as const).map((s, i) => (
            <Cell key={s} id={k(`ctl.${i}`)} cap={`h-${s} · ${d.ctl[i]}px`} pick={pick} sel={sel}>
              <span className="ds-hbar" style={{ height: `var(--p-h${i + 1})` }} />
            </Cell>
          ))}
        </div>
      </section>

      <section className="ds-sec" id={`${scope}-button`}>
        <header className="ds-sec__hd"><h3>按钮</h3><span>4 变体 × 5 状态 · 点任一个改整个变体</span></header>
        <div className="ds-matrix">
          <span />
          {states.map((s) => <span key={s} className="ds-matrix__col">{s}</span>)}
          {(['neutral', 'ghost', 'primary', 'danger'] as const).map((v) => (
            <div key={v} className="ds-matrix__row">
              <span className="ds-matrix__lbl">{{ neutral: '中性', ghost: '幽灵', primary: '主要', danger: '危险' }[v]}</span>
              {states.map((s, i) => (
                <Cell key={s} id={k(`button.${v}`)} cap="" pick={pick} sel={sel}>
                  <span className={`dk-btn${stCls[i]}`} data-v={v}>{i === 4 ? <i className="dk-spin" /> : null}{v === 'danger' ? '删除' : v === 'primary' ? '应用' : '取消'}</span>
                </Cell>
              ))}
            </div>
          ))}
        </div>
      </section>

      <section className="ds-sec" id={`${scope}-chip`}>
        <header className="ds-sec__hd"><h3>芯片与徽标</h3><span>状态用语气表达，不新增颜色</span></header>
        <div className="ds-grid">
          <Cell id={k('chip.on')} cap="开启" pick={pick} sel={sel}><span className="dk-chip" data-t="on"><i className="dk-dot" />9 开</span></Cell>
          <Cell id={k('chip.off')} cap="停用" pick={pick} sel={sel}><span className="dk-chip" data-t="off">16 停用</span></Cell>
          <Cell id={k('chip.warn')} cap="提醒" pick={pick} sel={sel}><span className="dk-chip" data-t="warn"><i className="dk-dot" />3 项待优化</span></Cell>
          <Cell id={k('chip.ok')} cap="成功" pick={pick} sel={sel}><span className="dk-chip" data-t="ok"><i className="dk-dot" />已连接</span></Cell>
          <Cell id={k('chip.badge')} cap="计数徽标" pick={pick} sel={sel}><span className="dk-row">消息<span className="dk-badge">12</span></span></Cell>
        </div>
      </section>

      <section className="ds-sec" id={`${scope}-input`}>
        <header className="ds-sec__hd"><h3>输入与开关</h3><span>聚焦环统一用强调色描边</span></header>
        <div className="ds-grid">
          <Cell id={k('input.text')} cap="文本框" pick={pick} sel={sel} wide><span className="dk-input"><Icon name="search" size={13} /><span className="dk-ph">搜索组件、变量…</span></span></Cell>
          <Cell id={k('input.focus')} cap="聚焦" pick={pick} sel={sel} wide><span className="dk-input is-focus">r-md<i className="dk-caret" /></span></Cell>
          <Cell id={k('input.select')} cap="下拉" pick={pick} sel={sel}><span className="dk-input dk-select">豆包 · 小何<Icon name="chevron-down" size={12} /></span></Cell>
          <Cell id={k('input.switch')} cap="开关" pick={pick} sel={sel}><span className="dk-row"><span className="dk-sw is-on" /><span className="dk-sw" /></span></Cell>
          <Cell id={k('input.seg')} cap="分段" pick={pick} sel={sel}><span className="dk-seg"><span className="is-on">深</span><span>浅</span><span>系统</span></span></Cell>
        </div>
      </section>

      <section className="ds-sec" id={`${scope}-card`}>
        <header className="ds-sec__hd"><h3>卡片与设置行</h3><span>版式：标题 + 说明 + 右侧控件</span></header>
        <div className="ds-grid ds-grid--1">
          <Cell id={k('card.setting')} cap="设置卡片" pick={pick} sel={sel} wide>
            <div className="dk-card">
              <div className="dk-setrow"><div><div className="dk-t">自动朗读回复</div><div className="dk-d">交付后自动播放，最多 2 分钟</div></div><span className="dk-sw is-on" /></div>
              <div className="dk-setrow"><div><div className="dk-t">朗读音色</div><div className="dk-d">云端优先，本机兜底</div></div><span className="dk-chip" data-t="on">小何 3.0</span></div>
              <div className="dk-setrow"><div><div className="dk-t">用量</div><div className="dk-d">本月 1.2 万字</div></div><span className="dk-meter"><i style={{ width: '38%' }} /></span></div>
            </div>
          </Cell>
        </div>
      </section>

      <section className="ds-sec" id={`${scope}-menu`}>
        <header className="ds-sec__hd"><h3>菜单</h3><span>浮层统一材质与阴影</span></header>
        <div className="ds-grid">
          <Cell id={k('menu.pop')} cap="弹出菜单" pick={pick} sel={sel} wide>
            <div className="dk-menu">
              <div className="dk-mi"><Icon name="copy" size={13} />复制<kbd>Ctrl C</kbd></div>
              <div className="dk-mi is-hover"><Icon name="pencil" size={13} />重命名</div>
              <div className="dk-sep" />
              <div className="dk-mi is-danger"><Icon name="trash" size={13} />删除</div>
            </div>
          </Cell>
        </div>
      </section>
    </div>
  );
}

/* ───────── 检查器 ───────── */

function Seg<T extends string>({ value, opts, onChange }: { value: T; opts: { v: T; l: string }[]; onChange: (v: T) => void }) {
  return (
    <span className="ds-seg">
      {opts.map((o) => (
        <button key={o.v} type="button" className={o.v === value ? 'is-on' : ''} onClick={() => onChange(o.v)}>{o.l}</button>
      ))}
    </span>
  );
}

function Stepper({ value, unit, step, onChange }: { value: number; unit: string; step: number; onChange: (n: number) => void }) {
  return (
    <span className="ds-step">
      <button type="button" onClick={() => onChange(Math.max(0, +(value - step).toFixed(1)))}><Icon name="minus" size={12} /></button>
      <span>{value}{unit}</span>
      <button type="button" onClick={() => onChange(+(value + step).toFixed(1))}><Icon name="plus" size={12} /></button>
    </span>
  );
}

const STEP_OPTS: { v: Step; l: string }[] = [{ v: 'sm', l: 'sm' }, { v: 'md', l: 'md' }, { v: 'lg', l: 'lg' }, { v: 'pill', l: '胶囊' }];
const H_OPTS: { v: 'sm' | 'md'; l: string }[] = [{ v: 'sm', l: 'sm' }, { v: 'md', l: 'md' }];

function Inspector({ target, d, mode, update, onClose, anchor }: {
  target: string; d: Design; mode: Mode; update: (fn: (d: Design) => Design) => void; onClose: () => void; anchor: DOMRect;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; origin: string }>({ left: anchor.right + 10, top: anchor.top, origin: 'left top' });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth, h = el.offsetHeight, vw = innerWidth, vh = innerHeight;
    let left = anchor.right + 10, origin = 'left';
    if (left + w > vw - 12) { left = anchor.left - w - 10; origin = 'right'; }
    if (left < 12) { left = Math.min(vw - w - 12, Math.max(12, anchor.left)); origin = 'center'; }
    let top = anchor.top;
    if (top + h > vh - 56) top = Math.max(12, vh - 56 - h);
    setPos({ left, top, origin: `${origin} top` });
  }, [anchor, target]);

  const [, kind, key] = target.match(/^[^:]+:([a-z]+)\.?(.*)$/) ?? [];
  let title = '', sub = '', uses = 0;
  let body: ReactNode = null;
  const setRecipe = (patch: Partial<Recipe>) => update((x) => ({ ...x, recipe: { ...x.recipe, ...patch } }));

  if (kind === 'color') {
    const meta = PAL_META.find((m) => m.key === key)!;
    const val = d.pal[mode][meta.key];
    title = meta.label; sub = `${meta.role} · ${mode === 'dark' ? '深色' : '浅色'}`; uses = meta.uses;
    const related = CONTRAST_RULES.filter((r) => r.fg === meta.key || r.bg === meta.key);
    body = (
      <>
        <div className="ds-insp__row">
          <span className="ds-insp__sw" style={{ background: val }} />
          <input className="ds-insp__hex" defaultValue={val} key={val} spellCheck={false}
            onChange={(e) => { const v = e.target.value.trim(); if (isHex(v)) update((x) => ({ ...x, pal: { ...x.pal, [mode]: { ...x.pal[mode], [meta.key]: v } } })); }} />
        </div>
        {related.map((r) => {
          const ratio = contrast(d.pal[mode][r.fg], d.pal[mode][r.bg]);
          const ok = ratio >= r.min;
          return (
            <div key={r.label} className="ds-insp__row ds-insp__chk">
              <span>{r.label}</span><span className="ds-grow" />
              <b>{ratio.toFixed(1)}</b><span className={`ds-tag${ok ? ' is-ok' : ' is-bad'}`}>{ok ? '通过' : `需 ≥ ${r.min}`}</span>
            </div>
          );
        })}
      </>
    );
  } else if (kind === 'fs') {
    const i = +key;
    title = ['xs', 'sm', 'md', 'lg'][i] + ' 字号'; sub = '字号阶梯'; uses = [136, 110, 64, 12][i];
    body = <div className="ds-insp__row"><span className="ds-insp__lbl">大小</span><span className="ds-grow" /><Stepper value={d.fs[i]} unit="px" step={0.5} onChange={(n) => update((x) => { const fs = [...x.fs] as Design['fs']; fs[i] = n; return { ...x, fs }; })} /></div>;
  } else if (kind === 'radius') {
    const i = +key;
    title = `r-${['sm', 'md', 'lg'][i]} 圆角`; sub = '圆角阶梯'; uses = [44, 61, 23][i];
    body = <div className="ds-insp__row"><span className="ds-insp__lbl">半径</span><span className="ds-grow" /><Stepper value={d.radius[i]} unit="px" step={1} onChange={(n) => update((x) => { const radius = [...x.radius] as Design['radius']; radius[i] = n; return { ...x, radius }; })} /></div>;
  } else if (kind === 'ctl') {
    const i = +key;
    title = `h-${['sm', 'md'][i]} 控件高度`; sub = '高度阶梯'; uses = [38, 52][i];
    body = <div className="ds-insp__row"><span className="ds-insp__lbl">高度</span><span className="ds-grow" /><Stepper value={d.ctl[i]} unit="px" step={1} onChange={(n) => update((x) => { const ctl = [...x.ctl] as Design['ctl']; ctl[i] = n; return { ...x, ctl }; })} /></div>;
  } else if (kind === 'button') {
    title = `按钮 · ${{ neutral: '中性', ghost: '幽灵', primary: '主要', danger: '危险' }[key as 'neutral']}`; sub = 'Button 组件'; uses = { neutral: 31, ghost: 23, primary: 9, danger: 6 }[key as 'neutral'] ?? 0;
    body = (
      <>
        <div className="ds-insp__row"><span className="ds-insp__lbl">圆角</span><span className="ds-grow" /><Seg value={d.recipe.btnR} opts={STEP_OPTS} onChange={(v) => setRecipe({ btnR: v })} /></div>
        <div className="ds-insp__row"><span className="ds-insp__lbl">高度</span><span className="ds-grow" /><Seg value={d.recipe.btnH} opts={H_OPTS} onChange={(v) => setRecipe({ btnH: v })} /></div>
        <div className="ds-insp__row"><span className="ds-insp__lbl">引用</span><span className="ds-grow" /><span className="ds-tok">{key === 'primary' ? 'accent' : key === 'danger' ? 'danger' : 'surface-hover'}</span><span className="ds-tok">{key === 'primary' ? 'on-accent' : 'text-1'}</span></div>
      </>
    );
  } else if (kind === 'chip') {
    title = '芯片与徽标'; sub = 'Chip 组件 · 全部语气共用形状'; uses = 101;
    body = <div className="ds-insp__row"><span className="ds-insp__lbl">圆角</span><span className="ds-grow" /><Seg value={d.recipe.chipR} opts={STEP_OPTS} onChange={(v) => setRecipe({ chipR: v })} /></div>;
  } else if (kind === 'input') {
    title = '输入与开关'; sub = 'Input / Select / Segmented'; uses = 32;
    body = (
      <>
        <div className="ds-insp__row"><span className="ds-insp__lbl">圆角</span><span className="ds-grow" /><Seg value={d.recipe.inputR} opts={STEP_OPTS} onChange={(v) => setRecipe({ inputR: v })} /></div>
        <div className="ds-insp__row"><span className="ds-insp__lbl">高度</span><span className="ds-grow" /><Seg value={d.recipe.inputH} opts={H_OPTS} onChange={(v) => setRecipe({ inputH: v })} /></div>
      </>
    );
  } else {
    title = kind === 'menu' ? '菜单' : '卡片与设置行'; sub = kind === 'menu' ? 'Menu 组件' : 'Card · SettingRow 版式'; uses = kind === 'menu' ? 14 : 95;
    body = <div className="ds-insp__row"><span className="ds-insp__lbl">圆角</span><span className="ds-grow" /><Seg value={d.recipe.cardR} opts={STEP_OPTS.slice(0, 3)} onChange={(v) => setRecipe({ cardR: v })} /></div>;
  }

  return (
    <div ref={ref} className="ds-insp" style={{ left: pos.left, top: pos.top, transformOrigin: pos.origin }} onClick={(e) => e.stopPropagation()}>
      <div className="ds-insp__hd">
        <div><div className="ds-insp__t">{title}</div><div className="ds-insp__s">{sub}</div></div>
        <button type="button" className="ds-icon-btn" onClick={onClose} aria-label="关闭"><Icon name="close" size={13} /></button>
      </div>
      <div className="ds-insp__bd">{body}</div>
      <div className="ds-insp__ft"><span className="ds-insp__uses">{uses}</span> 处引用会跟着变 · 改动只作用于「{d.name}」</div>
    </div>
  );
}

function DesignPicker({ designs, mode, cur, cmp, cmpId, glass, onPick }: {
  designs: Design[]; mode: Mode; cur: string; cmp: boolean; cmpId: string; glass: boolean; onPick: (id: string) => void;
}) {
  const wrap = useRef<HTMLDivElement>(null);
  const [ind, setInd] = useState<{ x: number; w: number } | null>(null);
  useLayoutEffect(() => {
    const el = wrap.current?.querySelector('.is-a') as HTMLElement | null;
    if (el) setInd({ x: el.offsetLeft, w: el.offsetWidth });
  }, [cur, designs, glass, mode]);
  return (
    <div ref={wrap} className={`ds-designs${glass ? ' is-glass' : ''}`}>
      {glass && ind ? <span className="ds-designs__ind" style={{ transform: `translateX(${ind.x}px)`, width: ind.w }} /> : null}
      {designs.map((x) => {
        const isA = x.id === cur, isB = cmp && x.id === cmpId;
        return (
          <button key={x.id} type="button" className={`ds-dchip${isA ? ' is-a' : ''}${isB ? ' is-b' : ''}`} onClick={() => onPick(x.id)}>
            <span className="ds-dchip__sw">{(['bg', 'elev', 'accent', 'ok'] as PalKey[]).map((k) => <i key={k} style={{ background: x.pal[mode][k] }} />)}</span>
            {x.name}
            {isB ? <span className="ds-dchip__b">B</span> : null}
          </button>
        );
      })}
      <button type="button" className="ds-dchip is-add" title="新建设计"><Icon name="plus" size={13} /></button>
    </div>
  );
}

/* ───────── 编辑页 ───────── */

const LEGACY = [
  { file: 'ui/tailnet/TailnetPanel.css:24', msg: '写死圆角 16px', fix: '→ r-lg' },
  { file: 'ui/context/folds.css:88', msg: '字号 11.5px 不在阶梯', fix: '→ xs' },
  { file: 'ui/speech/SpeechSection.css:41', msg: '自造按钮类 .sp-btn', fix: '→ Button ghost' },
  { file: 'ui/sidebar/Sidebar.css:132', msg: '写死颜色 #ff8c42', fix: '→ 新增角色？' },
];

function Editor({ dir, skin, designs, setDesigns, cur, setCur, onBack, initialCmp }: {
  dir: 1 | 2; skin: 1 | 2; designs: Design[]; setDesigns: (f: (d: Design[]) => Design[]) => void; cur: string; setCur: (id: string) => void; onBack: () => void; initialCmp: boolean;
}) {
  const appTheme = (document.documentElement.dataset.theme as Mode) || 'dark';
  const [mode, setMode] = useState<Mode>(appTheme);
  const [cmp, setCmp] = useState(initialCmp);
  const [cmpId, setCmpId] = useState(() => designs.find((x) => x.id !== cur)!.id);
  const [sel, setSel] = useState<{ target: string; rect: DOMRect } | null>(null);
  const [active, setActive] = useState<SecId>('color');
  const [drawer, setDrawer] = useState(false);
  const [model, setModel] = useState<'idle' | 'run' | 'done'>('idle');
  const [apply, setApply] = useState<'idle' | 'confirm' | 'done'>('idle');
  const canvas = useRef<HTMLDivElement>(null);

  const dA = designs.find((x) => x.id === cur)!;
  const dB = designs.find((x) => x.id === cmpId)!;
  const fails = useMemo(() => failures(dA), [dA]);

  const pick = useCallback<Pick>((target, el) => setSel({ target, rect: el.getBoundingClientRect() }), []);
  const selDesign = sel ? designs.find((x) => x.id === sel.target.split(':')[0]) : null;
  const update = (fn: (d: Design) => Design) => {
    if (!selDesign) return;
    setDesigns((list) => list.map((x) => (x.id === selDesign.id ? fn(x) : x)));
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { setSel(null); setApply('idle'); } };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const onScroll = () => {
      setSel(null);
      let best: SecId = 'color';
      for (const s of SECTIONS) {
        const el = c.querySelector(`#${cur}-${s.id}`) as HTMLElement | null;
        if (el && el.offsetTop - c.scrollTop < 140) best = s.id;
      }
      setActive(best);
    };
    c.addEventListener('scroll', onScroll, { passive: true });
    return () => c.removeEventListener('scroll', onScroll);
  }, [cur]);

  const go = (id: SecId) => {
    const c = canvas.current, el = c?.querySelector(`#${cur}-${id}`) as HTMLElement | null;
    if (c && el) c.scrollTo({ top: el.offsetTop - 20, behavior: 'smooth' });
    setActive(id);
  };
  const runModel = () => { setModel('run'); setTimeout(() => setModel('done'), 1400); };

  const designPicker = <DesignPicker designs={designs} mode={mode} cur={cur} cmp={cmp} cmpId={cmpId} glass={skin === 2}
    onPick={(id) => { setSel(null); if (cmp) { if (id !== cur) setCmpId(id); } else setCur(id); }} />;

  const tools = (
    <div className="ds-tools">
      <Seg value={mode} opts={[{ v: 'dark', l: '深色' }, { v: 'light', l: '浅色' }]} onChange={(v) => { setSel(null); setMode(v); }} />
      <Seg value={cmp ? 'c' : 's'} opts={[{ v: 's', l: '单屏' }, { v: 'c', l: '对比' }]} onChange={(v) => { setSel(null); setCmp(v === 'c'); }} />
      <span className="ds-apply-wrap">
        <button type="button" className="ds-btn is-primary" onClick={() => setApply(apply === 'confirm' ? 'idle' : 'confirm')}>应用</button>
        {apply === 'confirm' ? (
          <div className="ds-confirm">
            <div className="ds-confirm__t">把「{dA.name}」应用到 Cosyee</div>
            <ul>
              <li><Icon name="check" size={12} />生成 <code>tokens.css</code> 与组件变量</li>
              <li><Icon name="check" size={12} />运行时整体换装，无需重启</li>
              <li><Icon name="undo" size={12} />可在浮层里一键撤回</li>
            </ul>
            {fails.length ? <div className="ds-confirm__warn"><Icon name="alert" size={12} />还有 {fails.length} 项对比度未过，仍可应用</div> : null}
            <div className="ds-confirm__ft">
              <button type="button" className="ds-btn" onClick={() => setApply('idle')}>取消</button>
              <button type="button" className="ds-btn is-primary" onClick={() => setApply('done')}>应用</button>
            </div>
          </div>
        ) : null}
      </span>
    </div>
  );

  const nav = (
    <nav className="ds-nav">
      {(['规范', '组件'] as const).map((g) => (
        <div key={g} className="ds-nav__grp">
          <div className="ds-nav__lbl">{g}</div>
          {SECTIONS.filter((s) => s.group === g).map((s) => (
            <button key={s.id} type="button" className={`ds-nav__it${active === s.id ? ' is-on' : ''}`} onClick={() => go(s.id)}>
              <Icon name={s.icon} size={14} />
              <span className="ds-nav__name">{s.label}</span>
              <span className="ds-nav__meta">{s.meta}</span>
              {s.id === 'color' && fails.length ? <span className="ds-nav__bad" /> : null}
            </button>
          ))}
        </div>
      ))}
    </nav>
  );

  const status = (
    <div className={`ds-status${drawer ? ' is-open' : ''}`}>
      {drawer ? (
        <div className="ds-drawer">
          <div className="ds-drawer__col">
            <div className="ds-drawer__h">程序检查 · 「{dA.name}」</div>
            {fails.length === 0 ? <div className="ds-drawer__ok"><Icon name="check" size={12} />对比度、完整性全部通过</div> : fails.map((f) => (
              <div key={f.mode + f.label} className="ds-drawer__it"><span className="ds-tag is-bad">{f.mode === 'dark' ? '深' : '浅'}</span>{f.label}<span className="ds-grow" /><b>{f.ratio.toFixed(1)}</b><span className="ds-muted">/ {f.min}</span></div>
            ))}
            <div className="ds-drawer__h" style={{ marginTop: 12 }}>存量违规 · 37 处（基线 52）</div>
            {LEGACY.map((l) => (
              <div key={l.file} className="ds-drawer__it"><code>{l.file}</code><span className="ds-muted">{l.msg}</span><span className="ds-grow" /><span className="ds-fix">{l.fix}</span></div>
            ))}
          </div>
          <div className="ds-drawer__col">
            <div className="ds-drawer__h">模型检查 · 只核对 9 条需要判断的规则</div>
            {model === 'done' ? (
              <>
                <div className="ds-drawer__it"><Icon name="check" size={12} />8 条符合</div>
                <div className="ds-drawer__it"><Icon name="alert" size={12} />设置行与卡片的内边距不一致（12 / 16）<span className="ds-grow" /><span className="ds-fix">统一到 sp-3</span></div>
              </>
            ) : <div className="ds-muted">程序检查通过后再跑，看一张总览图逐条核对。</div>}
          </div>
        </div>
      ) : null}
      <div className="ds-status__bar">
        <button type="button" className="ds-status__main" onClick={() => setDrawer(!drawer)}>
          <span className="ds-status__num">37</span>
          <span className="ds-status__txt">处存量违规<span className="ds-muted"> · 基线 52</span></span>
          <span className="ds-status__trend">↓15</span>
          <span className="ds-status__mini"><i style={{ flex: 12 }} /><i style={{ flex: 9 }} /><i style={{ flex: 7 }} /><i style={{ flex: 9 }} /></span>
        </button>
        <span className="ds-sepv" />
        <button type="button" className={`ds-pill${fails.length ? ' is-bad' : ' is-ok'}`} onClick={() => setDrawer(true)}>
          <span className="ds-pill__dot" />程序检查 {fails.length ? `${fails.length} 项未过` : '通过'}
        </button>
        <button type="button" className={`ds-pill${model === 'done' ? ' is-warn' : ''}`} onClick={() => { setDrawer(true); if (model === 'idle') runModel(); }}>
          {model === 'run' ? <i className="ds-spin" /> : <span className="ds-pill__dot" />}
          模型检查 {model === 'idle' ? '待跑' : model === 'run' ? '核对中…' : '1 条待看'}
        </button>
        <span className="ds-grow" />
        <button type="button" className="ds-icon-btn" onClick={() => setDrawer(!drawer)} aria-label="展开检查明细"><Icon name={drawer ? 'chevron-down' : 'chevron-up'} size={14} /></button>
      </div>
    </div>
  );

  return (
    <div className={`ds-editor dir-${dir} skin-${skin}`} onClick={() => { setSel(null); setApply('idle'); }}>
      {dir === 1 ? (
        <header className="ds-top">
          <button type="button" className="ds-icon-btn" onClick={onBack} aria-label="返回"><Icon name="arrow-left" size={15} /></button>
          <span className="ds-top__t">设计系统</span>
          <span className="ds-proj">Cosyee<Icon name="chevron-down" size={11} /></span>
          <span className="ds-top__sep" />
          {designPicker}
          <span className="ds-grow" />
          {tools}
        </header>
      ) : (
        <>
          <div className="ds-float ds-float--l">
            <button type="button" className="ds-icon-btn" onClick={onBack} aria-label="返回"><Icon name="arrow-left" size={15} /></button>
            <span className="ds-top__t">设计系统</span>
            <span className="ds-proj">Cosyee<Icon name="chevron-down" size={11} /></span>
          </div>
          <div className="ds-float ds-float--c">{designPicker}</div>
          <div className="ds-float ds-float--r">{tools}</div>
        </>
      )}
      <div className="ds-body">
        {nav}
        <div className="ds-canvas" ref={canvas}>
          <div className={`ds-cols${cmp ? ' is-cmp' : ''}`}>
            <div className="ds-col">
              {cmp ? <div className="ds-col__hd"><span className="ds-col__tag">A</span>{dA.name}<span className="ds-muted">{dA.note}</span></div> : null}
              <Gallery d={dA} mode={mode} pick={pick} sel={sel?.target ?? null} scope={dA.id} />
            </div>
            {cmp ? (
              <div className="ds-col">
                <div className="ds-col__hd"><span className="ds-col__tag is-b">B</span>{dB.name}<span className="ds-muted">{dB.note}</span></div>
                <Gallery d={dB} mode={mode} pick={pick} sel={sel?.target ?? null} scope={dB.id} />
              </div>
            ) : null}
          </div>
        </div>
      </div>
      {status}
      {sel && selDesign ? <Inspector target={sel.target} d={selDesign} mode={mode} update={update} onClose={() => setSel(null)} anchor={sel.rect} /> : null}
      {apply === 'done' ? <div className="ds-toast"><Icon name="check" size={13} />已应用「{dA.name}」<button type="button" onClick={(e) => { e.stopPropagation(); setApply('idle'); }}>撤回</button></div> : null}
    </div>
  );
}

/* ───────── 浮层总览 ───────── */

function MiniApp({ d, mode }: { d: Design; mode: Mode }) {
  return (
    <div className="ds-mini" style={vars(d, mode)}>
      <div className="ds-mini__side">{[0, 1, 2, 3, 4].map((i) => <i key={i} className={i === 1 ? 'is-on' : ''} />)}</div>
      <div className="ds-mini__main">
        <div className="ds-mini__top"><span /><span className="ds-grow" /><b className="is-act" /></div>
        <div className="ds-mini__msg"><i /><i /><i style={{ width: '46%' }} /></div>
        <div className="ds-mini__msg is-me"><i style={{ width: '60%' }} /></div>
        <div className="ds-mini__card"><span className="dk-chip" data-t="on"><i className="dk-dot" />运行中</span><span className="dk-btn" data-v="neutral">停止</span></div>
        <div className="ds-mini__composer"><span>输入消息…</span><span className="dk-btn" data-v="primary">发送</span></div>
      </div>
    </div>
  );
}

function Thumb({ d, mode }: { d: Design; mode: Mode }) {
  return (
    <span className="ds-thumb" style={vars(d, mode)}>
      <span className="ds-thumb__card"><span className="ds-thumb__line" /><span className="ds-thumb__row"><span className="dk-chip" data-t="on">开</span><span className="ds-thumb__btn" /></span></span>
    </span>
  );
}

function Popover({ dir, designs, cur, trying, setTrying, onEdit, mode }: {
  dir: 1 | 2; designs: Design[]; cur: string; trying: string | null; setTrying: (id: string | null) => void; onEdit: () => void; mode: Mode;
}) {
  const [menu, setMenu] = useState(false);
  const mods = [
    { name: '侧栏', n: 12, c: 'var(--ctx-1)' },
    { name: '上下文', n: 9, c: 'var(--ctx-2)' },
    { name: 'Tailscale', n: 7, c: 'var(--ctx-3)' },
    { name: '其他', n: 9, c: 'var(--ctx-other)' },
  ];
  return (
    <div className={`ds-pop skin-${dir}`}>
      <div className="ds-pop__hd">
        <span className="ds-pop__t">设计系统</span>
        <span className="ds-proj">Cosyee<Icon name="chevron-down" size={11} /></span>
        <span className="ds-grow" />
        <button type="button" className="ds-icon-btn" aria-label="关闭"><Icon name="close" size={13} /></button>
      </div>
      <div className="ds-pop__hero">
        <div className="ds-pop__num">37<span>处违规</span></div>
        <div className="ds-pop__base"><span className="ds-pop__trend">↓15</span>基线 52 · 新代码 0 处</div>
        <div className="ds-pop__bar">{mods.map((m) => <i key={m.name} style={{ flex: m.n, background: m.c }} />)}</div>
        <div className="ds-pop__legend">{mods.map((m) => <span key={m.name}><i style={{ background: m.c }} />{m.name} {m.n}</span>)}</div>
      </div>
      <div className="ds-pop__lbl">设计</div>
      <div className="ds-pop__list">
        {designs.map((x) => {
          const isCur = x.id === cur, isTry = trying === x.id;
          return (
            <div key={x.id} className={`ds-dcard${isCur ? ' is-cur' : ''}${isTry ? ' is-try' : ''}`}>
              <Thumb d={x} mode={mode} />
              <div className="ds-dcard__txt">
                <div className="ds-dcard__name">{x.name}{isCur ? <span className="ds-tag">当前</span> : null}</div>
                <div className="ds-dcard__note">{x.note}</div>
              </div>
              {isCur ? null : isTry ? (
                <button type="button" className="ds-btn is-sm" onClick={() => setTrying(null)}>还原</button>
              ) : (
                <button type="button" className="ds-btn is-sm is-ghost" onClick={() => setTrying(x.id)}>试穿</button>
              )}
            </div>
          );
        })}
      </div>
      <div className="ds-pop__ft">
        <span className="ds-new">
          <button type="button" className="ds-btn is-ghost" onClick={() => setMenu(!menu)}><Icon name="plus" size={13} />新建</button>
          {menu ? (
            <div className="ds-newmenu" onClick={() => setMenu(false)}>
              <div className="dk-mi-app"><Icon name="pencil" size={13} />从当前复制后手动调整</div>
              <div className="dk-mi-app"><Icon name="wand" size={13} />用一句话描述生成</div>
              <div className="dk-mi-app"><Icon name="image" size={13} />参考截图生成</div>
            </div>
          ) : null}
        </span>
        <span className="ds-grow" />
        <button type="button" className="ds-btn is-primary" onClick={onEdit}>编辑<Icon name="open-external" size={12} /></button>
      </div>
    </div>
  );
}

/* ───────── 页面 ───────── */

export default function DesignSystemDraft() {
  const q = new URLSearchParams(location.search);
  const [variant, setVariant] = useState<1 | 2 | 3>(q.get('dir') === '1' ? 1 : q.get('dir') === '2' ? 2 : 3);
  // 3 = 推荐混搭：编辑页用方向 1 的停靠骨架，浮层、检查器、设计切换、聚光用方向 2 的质感
  const dir: 1 | 2 = variant === 2 ? 2 : 1;
  const skin: 1 | 2 = variant === 1 ? 1 : 2;
  const [view, setView] = useState<'pop' | 'editor'>(q.get('view') === 'editor' ? 'editor' : 'pop');
  const [designs, setDesigns] = useState(BASE_DESIGNS);
  const [cur, setCur] = useState('stone');
  const [trying, setTrying] = useState<string | null>(q.get('try'));
  const [mode, setMode] = useState<Mode>('dark');

  useLayoutEffect(() => {
    const t = q.get('theme');
    if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
    setMode((document.documentElement.dataset.theme as Mode) || 'dark');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const shown = designs.find((x) => x.id === (trying ?? cur))!;
  return (
    <div className={`ds-page dir-${dir} skin-${skin}`}>
      {view === 'pop' ? (
        <>
          <MiniApp d={shown} mode={mode} />
          {trying ? <div className="ds-trying">试穿中：{shown.name} · 只影响预览，关掉浮层自动还原</div> : null}
          <Popover dir={skin} designs={designs} cur={cur} trying={trying} setTrying={setTrying} onEdit={() => setView('editor')} mode={mode} />
        </>
      ) : (
        <Editor key={variant} dir={dir} skin={skin} designs={designs} setDesigns={setDesigns} cur={cur} setCur={setCur} onBack={() => setView('pop')} initialCmp={q.get('cmp') === '1'} />
      )}
      <div className="ds-devbar">
        <span className="ds-seg">
          <button type="button" className={variant === 1 ? 'is-on' : ''} onClick={() => setVariant(1)}>方向 1 工作台</button>
          <button type="button" className={variant === 2 ? 'is-on' : ''} onClick={() => setVariant(2)}>方向 2 画布</button>
          <button type="button" className={variant === 3 ? 'is-on' : ''} onClick={() => setVariant(3)}>推荐混搭</button>
        </span>
        <span className="ds-seg">
          <button type="button" className={view === 'pop' ? 'is-on' : ''} onClick={() => setView('pop')}>浮层</button>
          <button type="button" className={view === 'editor' ? 'is-on' : ''} onClick={() => setView('editor')}>编辑页</button>
        </span>
      </div>
    </div>
  );
}
