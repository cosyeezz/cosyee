// Skill 自我优化改版方向稿（只做稿，不接正式数据）：
// http://127.0.0.1:5273/?dev=skillopt-draft&theme=dark|light&dir=a|b&w=1280|980|760
// 左：右侧栏 Skills（只展示，按来源分组，点芯片跳到面板并选中；标题栏右侧跳转图标）。
// 右：自我优化 · Skill 页（列表 + 批量、头部、5 阶段条、阶段结果 | 阶段对话、优化记录、详情抽屉）。
// 方向 A「收束」：细线步进条、平铺清单、对比全用发丝分隔；方向 B「质感」：玻璃分段阶段条 + 滑动胶囊、大数字指标、细占比条、磨砂卡。
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react';
import { Icon } from '../ui/icons/Icon';
import { Chevron } from '../ui/context/Fold';
import { Button, SegmentedControl, Switch } from '../ui/kit';
import { collapseDiff, diffLines, diffStat, wordDiff, type DiffOp } from '../ui/evolve/model';
import '../ui/context/ContextPanel.css';
import './skillopt-draft.css';

type Mode = 'on' | 'manual' | 'off';
type St = 'todo' | 'run' | 'pass' | 'issue' | 'skip' | 'stale';
type StageKey = 'struct' | 'cases' | 'effect' | 'improve' | 'trigger';
type Group = 'builtin' | 'plugin' | 'own';

const STAGES: { key: StageKey; label: string; short: string }[] = [
  { key: 'struct', label: '结构检查', short: '结构' },
  { key: 'cases', label: '准备用例', short: '用例' },
  { key: 'effect', label: '效果评估', short: '效果' },
  { key: 'improve', label: '改进正文', short: '改进' },
  { key: 'trigger', label: '触发评估', short: '触发' },
];
const ST_TEXT: Record<St, string> = { todo: '未做', run: '进行中', pass: '通过', issue: '有问题', skip: '已跳过', stale: '已过期' };
const MODE_TEXT: Record<Mode, string> = { on: '开', manual: '手动', off: '关' };
const GROUP_TEXT: Record<Group, string> = { builtin: '内置', plugin: 'skill-creator', own: '自装' };

interface Sk { name: string; short: string; group: Group; mode: Mode; tok: number; pattern: string; st: St[]; at: (string | null)[]; growth: boolean }

const S = (name: string, group: Group, mode: Mode, tok: number, pattern: string, st: St[], at: (string | null)[], growth = true): Sk => ({
  name, short: name.includes(':') ? name.split(':')[1] : name, group, mode, tok, pattern, st, at, growth,
});
const N = [null, null, null, null, null];
const SKILLS: Sk[] = [
  S('cosyee:ui-design', 'builtin', 'on', 6320, '高层指引 + 引用', ['pass', 'pass', 'pass', 'run', 'todo'], ['12-06 14:02', '12-06 14:05', '12-06 14:18', '进行中', null]),
  S('cosyee:browser', 'builtin', 'on', 4810, '高层指引 + 引用', ['issue', 'todo', 'todo', 'todo', 'todo'], ['12-05 21:40', null, null, null, null]),
  S('cosyee:hello', 'builtin', 'on', 2140, '条件细节', ['pass', 'pass', 'pass', 'pass', 'pass'], ['12-01 10:11', '12-01 10:15', '12-01 10:40', '12-01 11:02', '12-01 11:30']),
  S('cosyee:toolkit', 'builtin', 'on', 5230, '按领域组织', ['stale', 'pass', 'pass', 'skip', 'pass'], ['11-28 09:12', '11-28 09:20', '11-28 09:55', '已跳过', '11-28 10:31']),
  S('cosyee:sketch', 'builtin', 'on', 1680, '单文件', ['pass', 'skip', 'todo', 'todo', 'todo'], ['12-03 16:20', '已跳过', null, null, null]),
  S('cosyee:offices', 'builtin', 'on', 3920, '按领域组织', ['pass', 'todo', 'todo', 'todo', 'todo'], ['12-02 08:44', null, null, null, null]),
  S('cosyee:social', 'builtin', 'on', 3310, '按领域组织', ['todo', 'todo', 'todo', 'todo', 'todo'], N),
  S('cosyee:video', 'builtin', 'on', 1450, '单文件', ['todo', 'todo', 'todo', 'todo', 'todo'], N),
  S('cosyee:ship', 'builtin', 'on', 1210, '单文件', ['pass', 'pass', 'issue', 'todo', 'todo'], ['11-30 13:01', '11-30 13:04', '11-30 13:30', null, null]),
  S('cosyee:evolve', 'builtin', 'manual', 5870, '条件细节', ['todo', 'todo', 'todo', 'todo', 'todo'], N, false),
  S('cosyee:2fa', 'builtin', 'manual', 980, '单文件', ['todo', 'todo', 'todo', 'todo', 'todo'], N),
  S('cosyee:delegate-probe', 'builtin', 'manual', 1330, '单文件', ['todo', 'todo', 'todo', 'todo', 'todo'], N, false),
  S('cosyee:builtin-skill-creator', 'builtin', 'off', 2260, '高层指引 + 引用', ['todo', 'todo', 'todo', 'todo', 'todo'], N, false),
  S('skill-creator:skill-creator', 'plugin', 'off', 7900, '高层指引 + 引用', ['todo', 'todo', 'todo', 'todo', 'todo'], N, false),
  S('quant-mastery', 'own', 'on', 2780, '按领域组织', ['pass', 'todo', 'todo', 'todo', 'todo'], ['12-04 19:22', null, null, null, null]),
  S('verify', 'own', 'manual', 640, '单文件', ['todo', 'todo', 'todo', 'todo', 'todo'], N),
  S('frontend-design', 'own', 'off', 1910, '单文件', ['todo', 'todo', 'todo', 'todo', 'todo'], N),
];
const ORDER: Record<Mode, number> = { on: 0, manual: 1, off: 2 };
const sorted = (xs: Sk[]) => [...xs].sort((a, b) => ORDER[a.mode] - ORDER[b.mode]);
const fmtTok = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`);

// ───── 稿件用的样例正文 ─────
const BEFORE = `---
name: ui-design
description: 设计、实现、打磨网页或桌面应用界面与交互动效时使用。
---

# 界面设计与动效

凡改界面，交付时都要附前后对比图。

## 必走闭环

0. 读规范：先读 references/taste.md。
1. 布局：用草图定布局。
2. 方向稿：出 1–2 种质感。
3. 照稿实现：变量优先复用。
4. 验收：拍 shot --sheet 并加 --check。
5. 沉淀：登记到 docs/ui-gallery/。`;
const AFTER = `---
name: ui-design
description: Designs, implements and polishes web or desktop UI and motion. Use when building or restyling pages, fixing overflow or alignment, or when the user says the UI looks off.
---

# 界面设计与动效

凡改界面，交付时都要附前后对比图或总览图。

## 必走闭环

0. 读规范：先读 references/taste.md 与 references/static-ui.md。
1. 布局：有设计规范时用画板拼真实组件；否则用草图定布局。
2. 方向稿：出 1–2 种质感，让用户在内置浏览器点着试。
3. 照稿实现：变量优先复用，改版可新增并列出。
4. 验收：拍 shot --sheet 并加 --check，成片改动跑 diff。
5. 沉淀：登记到 docs/ui-gallery/。`;
const REF_BEFORE = `# 效果目录

## 选中
液态玻璃选中（滑动胶囊）……

## 展开
点击展开放大（FLIP）……`;
const REF_AFTER = `# 效果目录

## 目录
- 选中
- 展开

## 选中
液态玻璃选中（滑动胶囊）……

## 展开
点击展开放大（FLIP）……`;
const FILES = [
  { path: 'SKILL.md', before: BEFORE, after: AFTER },
  { path: 'references/effect-catalog.md', before: REF_BEFORE, after: REF_AFTER },
];
const tokOf = (s: string) => Math.round(s.length * 0.9);

const CHECKS: { rule: string; by: '程序' | '模型'; ok: boolean | 'warn'; val: string; doc?: string }[] = [
  { rule: 'name 格式', by: '程序', ok: true, val: 'ui-design' },
  { rule: 'description ≤ 1024 字符', by: '程序', ok: true, val: '612' },
  { rule: '正文 ≤ 500 行', by: '程序', ok: true, val: '186 行' },
  { rule: '引用只深一层', by: '程序', ok: true, val: '12 个引用' },
  { rule: '超过 100 行的引用带目录', by: '程序', ok: false, val: 'effect-catalog.md 214 行', doc: REF_BEFORE },
  { rule: '路径用正斜杠', by: '程序', ok: true, val: '—' },
  { rule: '脚本放在 scripts/', by: '程序', ok: true, val: '0 个脚本' },
  { rule: 'MCP 工具写全名', by: '程序', ok: true, val: '—' },
  { rule: '至少 3 个用例', by: '程序', ok: true, val: '5 个' },
  { rule: 'description 第三人称', by: '模型', ok: false, val: '「…时使用」缺主语与触发词' },
  { rule: '术语前后一致', by: '模型', ok: 'warn', val: '「总览图 / sheet」混用' },
  { rule: '没有过时信息', by: '模型', ok: true, val: '—' },
];
const CASES = [
  { id: 1, src: '上报', prompt: '侧栏账号卡在 760 宽下名字被截断，修一下', exp: 3, doc: 'exec_issue · 12-02\n现象：账号卡名字截断…\n期望：\n- 先派 verify 拍基线\n- 修复后 check 无截断\n- 附前后对比图' },
  { id: 2, src: '上报', prompt: '做一个下拉摘要组件，展开要有动效', exp: 4, doc: 'exec_issue · 11-29\n…' },
  { id: 3, src: '上报', prompt: '额度面板太丑了，重新设计', exp: 4, doc: 'exec_issue · 11-27\n…' },
  { id: 4, src: '官方补', prompt: '把设置页的原生 select 换成项目组件', exp: 2, doc: '按 skill-creator 补充：\n…' },
  { id: 5, src: '官方补', prompt: '给列表加骨架屏加载', exp: 3, doc: '按 skill-creator 补充：\n…' },
];
const RUNS = [
  { id: 1, w: 3, b: 1, of: 3 }, { id: 2, w: 4, b: 3, of: 4 }, { id: 3, w: 4, b: 2, of: 4 }, { id: 4, w: 2, b: 2, of: 2 }, { id: 5, w: 2, b: 1, of: 3 },
];
const HISTORY = [
  { at: '12-06 14:18', stage: '效果评估', text: '迭代 2 · 通过率 64% → 87%', delta: '+5.9k tok/次' },
  { at: '12-06 14:10', stage: '改进正文', text: '迭代 2 · 2 个文件 +14 −5', delta: '6.1k → 6.3k' },
  { at: '12-06 14:05', stage: '准备用例', text: '3 个来自上报，2 个按官方补', delta: '' },
  { at: '12-06 14:02', stage: '结构检查', text: '12 项 · 2 项问题 · 1 项提醒', delta: '' },
  { at: '11-20 09:31', stage: '改进正文', text: '迭代 1 · SKILL.md +6 −2', delta: '5.8k → 6.1k' },
];

function useParams() {
  const q = new URLSearchParams(location.search);
  useLayoutEffect(() => {
    const t = q.get('theme');
    if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
  }, []);
  return q;
}

const reduced = () => document.documentElement.dataset.motion === 'reduce' || matchMedia('(prefers-reduced-motion: reduce)').matches;
/** 数据唤醒：首次挂载 / key 变化时从 0 滚到目标值（easeOutCubic），之后改值从当前值平滑过渡 */
function useCountUp(target: number, ms = 700) {
  const [v, setV] = useState(reduced() ? target : 0);
  const cur = useRef(reduced() ? target : 0);
  useEffect(() => {
    if (reduced()) { cur.current = target; setV(target); return; }
    const from = cur.current; const t0 = performance.now(); let raf = 0;
    const tick = (now: number) => {
      const p = Math.min(1, (now - t0) / ms);
      const x = from + (target - from) * (1 - (1 - p) ** 3);
      cur.current = x; setV(x);
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return v;
}
function Num({ value, digits = 0 }: { value: number; digits?: number }) {
  const v = useCountUp(value);
  return <>{v.toFixed(digits)}</>;
}
const vars = (o: Record<string, string | number>) => o as CSSProperties;
/** 阶段硬依赖：效果评估需先准备用例；改进正文需结构检查做过或效果评估有问题 */
const DONE: St[] = ['pass', 'issue', 'stale'];
function lockOf(st: St[], i: number): string | null {
  if (i === 2 && !['pass', 'stale'].includes(st[1])) return '需先准备用例';
  if (i === 3 && !DONE.includes(st[0]) && st[2] !== 'issue') return '需先结构检查';
  return null;
}

const spot = (e: PointerEvent<HTMLElement>) => {
  const r = e.currentTarget.getBoundingClientRect();
  e.currentTarget.style.setProperty('--spot-x', `${e.clientX - r.left}px`);
  e.currentTarget.style.setProperty('--spot-y', `${e.clientY - r.top}px`);
};

// ═════════════════ 右侧栏 Skills ═════════════════
function SidebarSkills({ skills, onJump }: { skills: Sk[]; onJump: (name?: string) => void }) {
  const [open, setOpen] = useState(true);
  const on = skills.filter((s) => s.mode === 'on').length;
  const manual = skills.filter((s) => s.mode === 'manual').length;
  const off = skills.length - on - manual;
  const groups: Group[] = ['builtin', 'plugin', 'own'];
  const totalTok = skills.filter((s) => s.mode === 'on').reduce((a, s) => a + s.tok, 0);
  return (
    <div className="cz-ctx so-side">
      <div className="cz-ctx__body so-side__body">
        <p className="cz-ctx__fgroup-label" aria-hidden="true">本会话</p>
        <section className={`cz-ctx__section cz-ctx__section--fold cz-ctx__section--skills${open ? ' is-open' : ''}`}>
          <div className="so-foldbar">
            <button type="button" className="cz-ctx__fold cz-spot so-foldbar__btn" aria-expanded={open} onClick={() => setOpen(!open)}>
              <span className="cz-ctx__fold-ico" aria-hidden="true"><Icon name="tool-skill" size={14} /></span>
              <span className="cz-ctx__fold-label"><span className="cz-ctx__fold-line"><span className="cz-ctx__fold-title">Skills</span></span></span>
              {!open && <span className="cz-ctx__fold-extra is-on"><span className="cz-ctx__fold-text">{on} 开</span></span>}
            </button>
            <button type="button" className="cz-ctx__icon-btn so-foldbar__jump" title="在自我优化中管理 Skills" aria-label="在自我优化中管理 Skills" onClick={() => onJump()}>
              <Icon name="wand" size={14} />
            </button>
            {/* 箭头在跳转图标右边：整条标题栏都能点开合，箭头本身只是视觉，点它同样开合 */}
            <span className="so-foldbar__chev" aria-hidden="true" onClick={() => setOpen(!open)}><Chevron open={open} size={12} /></span>
          </div>
          {open && (
            <div className="so-side__in">
              <div className="cz-ctx__thero cz-ctx__shero">
                <div className="cz-ctx__thero-top">
                  <span className="cz-ctx__thero-num">{skills.length}</span>
                  <span className="cz-ctx__thero-sub">个 Skill · <em>{on} 个模型可见</em></span>
                </div>
                <div className="cz-ctx__tmeter cz-ctx__smeter" role="img" aria-label={`开 ${on}，手动 ${manual}，关 ${off}`}>
                  <span className="cz-ctx__tmeter-seg" style={{ flexGrow: on }} />
                  <span className="cz-ctx__tmeter-seg is-lazy" style={{ flexGrow: manual }} />
                  <span className="cz-ctx__tmeter-seg is-off" style={{ flexGrow: off }} />
                </div>
                <p className="cz-ctx__tool-stats">
                  <span className="cz-ctx__tool-stats-grp">开 {on}<span className="cz-ctx__tool-stats-sep">·</span>手动 {manual}<span className="cz-ctx__tool-stats-sep">·</span>关 {off}</span>
                  <span className="cz-ctx__tool-stats-grp">常驻 {fmtTok(totalTok)} tok</span>
                </p>
              </div>
              {groups.map((g) => {
                const xs = sorted(skills.filter((s) => s.group === g));
                if (!xs.length) return null;
                return (
                  <div key={g} className="cz-ctx__tgrp is-open so-side__grp">
                    <div className="cz-ctx__tgrp-head so-side__ghead">
                      <span className="cz-ctx__tgrp-title">{GROUP_TEXT[g]}</span>
                      <span className="cz-ctx__tgrp-sep" aria-hidden="true">·</span>
                      <span className="cz-ctx__tgrp-tok">{xs.length}</span>
                    </div>
                    <div className="cz-ctx__tchips">
                      {xs.map((s) => (
                        <button
                          key={s.name}
                          type="button"
                          title={`${s.name} · ${MODE_TEXT[s.mode]} · ${fmtTok(s.tok)} tok\n点击在自我优化中打开`}
                          className={`cz-ctx__tchip cz-ctx__skill cz-ctx__schip cz-spot is-${s.mode === 'on' ? 'on' : s.mode === 'manual' ? 'on is-manual' : 'off'}`}
                          onClick={() => onJump(s.name)}
                        >
                          {s.mode !== 'off' && <span className="cz-ctx__tchip-dot" aria-hidden="true" />}
                          <span className="cz-ctx__tchip-name">{s.short}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

// ═════════════════ 自我优化 · Skill 页 ═════════════════
function Pips({ st, compact }: { st: St[]; compact?: boolean }) {
  return (
    <span className={`so-pips${compact ? ' is-compact' : ''}`} aria-label={st.map((x, i) => `${STAGES[i].short}${ST_TEXT[x]}`).join('，')}>
      {st.map((x, i) => <i key={i} className={`so-pip is-${x}`} />)}
    </span>
  );
}

function ModeDot({ mode }: { mode: Mode }) {
  return <span className={`so-mdot is-${mode}`} aria-label={MODE_TEXT[mode]} />;
}

function SkillList({ skills, sel, onSel, selecting, setSelecting, checked, setChecked, onBatch }: {
  skills: Sk[]; sel: string; onSel: (n: string) => void;
  selecting: boolean; setSelecting: (v: boolean) => void;
  checked: Set<string>; setChecked: (s: Set<string>) => void; onBatch: (m: Mode) => void;
}) {
  const groups: Group[] = ['builtin', 'plugin', 'own'];
  return (
    <aside className="so-list">
      <div className="so-list__head">
        <span className="so-list__title">Skills</span>
        <span className="so-list__count">{skills.length}</span>
        <button type="button" className="so-textbtn" onClick={() => { setSelecting(!selecting); setChecked(new Set()); }}>
          {selecting ? '完成' : '选择'}
        </button>
      </div>
      <div className="so-list__scroll">
        {groups.map((g) => {
          const xs = sorted(skills.filter((s) => s.group === g));
          if (!xs.length) return null;
          return (
            <div key={g} className="so-list__grp">
              <div className="so-list__glabel">{GROUP_TEXT[g]}</div>
              {xs.map((s) => {
                const on = s.name === sel;
                const ck = checked.has(s.name);
                return (
                  <button
                    key={s.name}
                    type="button"
                    className={`so-row cz-spot${on && !selecting ? ' is-on' : ''}${ck ? ' is-checked' : ''}${s.mode === 'off' ? ' is-off' : ''}`}
                    onPointerMove={spot}
                    onClick={() => {
                      if (!selecting) return onSel(s.name);
                      const n = new Set(checked);
                      if (ck) n.delete(s.name); else n.add(s.name);
                      setChecked(n);
                    }}
                    aria-pressed={selecting ? ck : on}
                  >
                    {selecting ? <span className={`so-check${ck ? ' is-on' : ''}`} aria-hidden="true">{ck && <Icon name="check" size={10} />}</span> : <ModeDot mode={s.mode} />}
                    <span className="so-row__name">{s.short}</span>
                    <Pips st={s.st} compact />
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>
      {selecting && (
        <div className="so-batch" role="toolbar" aria-label="批量设置">
          <span className="so-batch__n">已选 <b>{checked.size}</b></span>
          <span className="so-batch__acts">
            {(['on', 'manual', 'off'] as Mode[]).map((m) => (
              <button key={m} type="button" className="so-batch__btn" disabled={!checked.size} onClick={() => onBatch(m)}>
                <ModeDot mode={m} />{MODE_TEXT[m]}
              </button>
            ))}
          </span>
        </div>
      )}
    </aside>
  );
}

function Rail({ sk, stage, setStage, dir }: { sk: Sk; stage: number; setStage: (i: number) => void; dir: 'a' | 'b' }) {
  const ref = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLSpanElement>(null);
  const prevX = useRef<number | null>(null);
  const [, bump] = useState(0);
  // 液态胶囊：只动 transform；切换时沿移动方向拉长到 ≤1.4× 再回弹落位；容器尺寸变化直接对齐不播动画
  useLayoutEffect(() => {
    const box = ref.current; const pill = pillRef.current;
    const el = box?.querySelectorAll<HTMLElement>('.so-step')[stage];
    if (!box || !el || !pill) return;
    const x = el.offsetLeft;
    pill.style.width = `${el.offsetWidth}px`;
    pill.style.transform = `translateX(${x}px)`;
    const from = prevX.current;
    prevX.current = x;
    if (from === null || from === x || reduced()) return;
    const d = Math.abs(x - from);
    const s = Math.min(1.4, 1 + d / el.offsetWidth / 4);
    pill.getAnimations().forEach((a) => a.cancel());
    pill.animate([
      { transform: `translateX(${from}px) scaleX(1)` },
      { transform: `translateX(${(from + x) / 2}px) scaleX(${s})`, offset: 0.42 },
      { transform: `translateX(${x + (x > from ? 3 : -3)}px) scaleX(.97)`, offset: 0.78 },
      { transform: `translateX(${x}px) scaleX(1)` },
    ], { duration: 440, easing: 'cubic-bezier(.3,.7,.2,1)' });
  }, [stage, dir, sk.name]);
  useEffect(() => {
    const f = () => { prevX.current = null; bump((n) => n + 1); };
    window.addEventListener('resize', f);
    return () => window.removeEventListener('resize', f);
  }, []);
  const done = sk.st.filter((x) => x === 'pass' || x === 'skip').length;
  return (
    <div ref={ref} className="so-rail" role="tablist" aria-label={`优化阶段，已完成 ${done}/5`}>
      {dir === 'b' && <span ref={pillRef} className="so-rail__pill" aria-hidden="true" />}
      {STAGES.map((s, i) => {
        const st = sk.st[i];
        const at = sk.at[i];
        const lock = st === 'todo' ? lockOf(sk.st, i) : null;
        return (
          <Fragment key={s.key}>
            {dir === 'a' && i > 0 && <span className={`so-rail__line${sk.st[i - 1] === 'pass' ? ' is-done' : ''}`} aria-hidden="true" />}
            <button type="button" role="tab" aria-selected={i === stage} style={vars({ '--i': i })}
              className={`so-step cz-spot is-${st}${i === stage ? ' is-cur' : ''}${lock ? ' is-locked' : ''}`} onClick={() => setStage(i)} onPointerMove={spot}>
              {st === 'run' && dir === 'b' && <span className="cz-beam is-on so-step__beam" aria-hidden="true" />}
              <span className="so-step__top">
                <i className={`so-step__dot is-${st}`} aria-hidden="true">
                  {st === 'pass' && <Icon name="check" size={9} />}
                  {st === 'issue' && '!'}
                  {lock && <Icon name="lock" size={8} />}
                </i>
                <span className="so-step__label">{s.label}</span>
              </span>
              <span className="so-step__meta">{lock ?? (st === 'todo' ? '未做' : st === 'run' ? '进行中…' : `${ST_TEXT[st]}${at && st !== 'skip' ? ` · ${at}` : ''}`)}</span>
              {dir === 'b' && <span className={`so-step__bar is-${st}`} aria-hidden="true"><i /></span>}
            </button>
          </Fragment>
        );
      })}
    </div>
  );
}

/** 左右并排 diff：删除段与新增段逐行配对，配对行做词级高亮 */
type Pair = { l?: string; r?: string; kind: 'same' | 'mod' | 'del' | 'add' } | { gap: number };
function pairRows(ops: DiffOp[]): Pair[] {
  const rows = collapseDiff(ops, 2);
  const out: Pair[] = [];
  let i = 0;
  while (i < rows.length) {
    const r = rows[i];
    if (r.t === 'gap') { out.push({ gap: r.n }); i++; continue; }
    if (r.t === 'same') { out.push({ l: r.text, r: r.text, kind: 'same' }); i++; continue; }
    const dels: string[] = []; const adds: string[] = [];
    while (i < rows.length && rows[i].t === 'del') dels.push((rows[i++] as DiffOp).text);
    while (i < rows.length && rows[i].t === 'add') adds.push((rows[i++] as DiffOp).text);
    for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
      const l = dels[k]; const rr = adds[k];
      out.push({ l, r: rr, kind: l !== undefined && rr !== undefined ? 'mod' : l !== undefined ? 'del' : 'add' });
    }
  }
  return out;
}
function Words({ segs }: { segs: { text: string; changed: boolean }[] }) {
  return <>{segs.map((s, i) => (s.changed ? <mark key={i}>{s.text}</mark> : <Fragment key={i}>{s.text}</Fragment>))}</>;
}
function SideDiff({ before, after }: { before: string; after: string }) {
  const pairs = useMemo(() => pairRows(diffLines(before, after)), [before, after]);
  let ln = 0; let rn = 0;
  return (
    <div className="so-sdiff" role="table" aria-label="左右对比">
      <div className="so-sdiff__hd" role="row"><span role="columnheader">改前</span><span role="columnheader">改后</span></div>
      {pairs.map((p, i) => {
        if ('gap' in p) {
          ln += p.gap; rn += p.gap;
          return <div key={i} className="so-sdiff__gap" role="row"><span>⋯ 未改动 {p.gap} 行</span></div>;
        }
        const w = p.kind === 'mod' ? wordDiff(p.l!, p.r!) : null;
        const lno = p.l !== undefined ? ++ln : null;
        const rno = p.r !== undefined ? ++rn : null;
        return (
          <div key={i} className={`so-sdiff__row is-${p.kind}`} role="row">
            <span className={`so-sdiff__cell is-l${p.l === undefined ? ' is-empty' : ''}`} role="cell">
              <i className="so-sdiff__no">{lno ?? ''}</i>
              <span className="so-sdiff__txt">{w ? <Words segs={w.a} /> : p.l}</span>
            </span>
            <span className={`so-sdiff__cell is-r${p.r === undefined ? ' is-empty' : ''}`} role="cell">
              <i className="so-sdiff__no">{rno ?? ''}</i>
              <span className="so-sdiff__txt">{w ? <Words segs={w.b} /> : p.r}</span>
            </span>
          </div>
        );
      })}
    </div>
  );
}

type Drawer = { title: string; sub: string; tok: number; body: string } | null;

function StageResult({ sk, stage, dir, openDrawer, blind, setBlind }: {
  sk: Sk; stage: number; dir: 'a' | 'b'; openDrawer: (d: Drawer) => void; blind: boolean; setBlind: (v: boolean) => void;
}) {
  const [file, setFile] = useState(0);
  const key = STAGES[stage].key;
  const st = sk.st[stage];
  const lock = st === 'todo' ? lockOf(sk.st, stage) : null;

  const head = (summary: ReactNode, actions: ReactNode) => (
    <div className="so-res__head">
      <span className={`so-res__state is-${st}`}><i />{ST_TEXT[st]}</span>
      <span className="so-res__sum">{summary}</span>
      <span className="so-res__acts">{actions}</span>
    </div>
  );

  if (lock) {
    const need = lock.includes('用例') ? 1 : 0;
    return (
      <div className="so-res">
        {head(<>{lock}：{STAGES[stage].label}要用到「{STAGES[need].label}」的结果</>, null)}
        <div className="so-locked">
          <span className="so-locked__ic"><Icon name="lock" size={16} /></span>
          <p>完成「{STAGES[need].label}」后自动解锁。也可以把它标成「已跳过」，但这一阶段仍需要前一阶段的产物。</p>
          <Button size="sm" variant="primary">去{STAGES[need].label}</Button>
        </div>
      </div>
    );
  }
  if (key === 'struct') {
    const bad = CHECKS.filter((c) => c.ok === false).length;
    const warn = CHECKS.filter((c) => c.ok === 'warn').length;
    return (
      <div className="so-res">
        {head(<>官方清单 {CHECKS.length} 项 · <em className="is-bad">{bad} 项问题</em> · {warn} 项提醒</>, <Button size="sm" variant="ghost">重新检查</Button>)}
        <div className="so-pattern">
          <span className="so-pattern__k">结构模式</span>
          <span className="so-pattern__v">{sk.pattern}</span>
          <span className="so-pattern__note">官方 Pattern 1 · 首次由模型判定</span>
        </div>
        <ul className="so-checks">
          {CHECKS.map((c, i) => (
            <li key={c.rule} style={vars({ '--i': i })}>
              <button type="button" className={`so-check-row is-${c.ok === true ? 'ok' : c.ok === false ? 'bad' : 'warn'}`} onPointerMove={spot}
                onClick={() => c.doc && openDrawer({ title: 'references/effect-catalog.md', sub: '214 行 · 没有目录', tok: 4020, body: c.doc })}>
                <i className="so-check-row__ic">{c.ok === true ? <Icon name="check" size={10} /> : '!'}</i>
                <span className="so-check-row__rule">{c.rule}</span>
                <span className="so-check-row__by">{c.by}</span>
                <span className="so-check-row__val">{c.val}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    );
  }
  if (key === 'cases') {
    return (
      <div className="so-res">
        {head(<>{CASES.length} 个用例 · 3 个来自历史上报 · 2 个按官方补</>, <><Button size="sm" variant="ghost">补用例</Button><Button size="sm" variant="ghost">跳过</Button></>)}
        <ul className="so-cases">
          {CASES.map((c, i) => (
            <li key={c.id} style={vars({ '--i': i })}>
              <button type="button" className="so-case" onPointerMove={spot} onClick={() => openDrawer({ title: `用例 ${c.id}`, sub: `${c.src} · ${c.exp} 条期望`, tok: 380, body: `${c.prompt}\n\n${c.doc}` })}>
                <span className="so-case__id">{c.id}</span>
                <span className="so-case__p">{c.prompt}</span>
                <span className={`so-case__src is-${c.src === '上报' ? 'rep' : 'off'}`}>{c.src}</span>
                <span className="so-case__exp">{c.exp} 条期望</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    );
  }
  if (key === 'effect') {
    const w = RUNS.reduce((a, r) => a + r.w, 0); const b = RUNS.reduce((a, r) => a + r.b, 0); const of = RUNS.reduce((a, r) => a + r.of, 0);
    const pw = Math.round((w / of) * 100); const pb = Math.round((b / of) * 100);
    return (
      <div className="so-res">
        {head(<>Opus 5.5 · 每个用例 3 次 · 对照：不带 skill</>, <>
          <label className="so-inline-switch"><Switch size="sm" checked={blind} onCheckedChange={setBlind} aria-label="盲评" />盲评</label>
          <Button size="sm" variant="ghost">重新评估</Button>
        </>)}
        <div className={`so-kpis${dir === 'b' ? ' is-hero' : ''}`}>
          <div className="so-kpi" style={vars({ '--i': 0 })}>
            <span className="so-kpi__k">通过率</span>
            <span className="so-kpi__v"><Num value={pw} /><small>%</small></span>
            <span className="so-kpi__d is-up">对照 {pb}% · +{pw - pb}</span>
          </div>
          <div className="so-kpi" style={vars({ '--i': 1 })}>
            <span className="so-kpi__k">用量</span>
            <span className="so-kpi__v"><Num value={18.2} digits={1} /><small>k tok</small></span>
            <span className="so-kpi__d is-down">对照 12.3k · +48%</span>
          </div>
          <div className="so-kpi" style={vars({ '--i': 2 })}>
            <span className="so-kpi__k">耗时</span>
            <span className="so-kpi__v"><Num value={41} /><small>s</small></span>
            <span className="so-kpi__d">对照 33s · +8s</span>
          </div>
          {blind && (
            <div className="so-kpi">
              <span className="so-kpi__k">盲评</span>
              <span className="so-kpi__v"><Num value={4} /><small> 胜</small></span>
              <span className="so-kpi__d">1 平 · 0 负</span>
            </div>
          )}
        </div>
        <ul className="so-bars">
          {RUNS.map((r, i) => (
            <li key={r.id} style={vars({ '--i': i })}>
              <button type="button" className="so-bar" onPointerMove={spot} onClick={() => openDrawer({ title: `用例 ${r.id} · 评分`, sub: `带 skill ${r.w}/${r.of} · 对照 ${r.b}/${r.of}`, tok: 1240, body: 'grading.json\n\n✓ 先派 verify 拍基线\n✓ 修复后 check 无截断\n✗ 附前后对比图（只给了单张总览图）' })}>
                <span className="so-bar__id">用例 {r.id}</span>
                <span className="so-bar__track">
                  <i className="is-with" style={vars({ '--p': r.w / r.of })} />
                  <i className="is-base" style={{ left: `${(r.b / r.of) * 100}%` }} />
                </span>
                <span className="so-bar__v">{r.w}/{r.of}<small> · {r.b}</small></span>
              </button>
            </li>
          ))}
        </ul>
        <p className="so-legend"><i className="is-with" />带 skill<i className="is-base" />不带 skill · 点一行看 grader 逐条判定</p>
      </div>
    );
  }
  if (key === 'improve') {
    const f = FILES[file];
    return (
      <div className="so-res">
        {head(<>迭代 3 · 根据效果评估的 2 处失败改写 · 完成后自动回到效果评估复测</>, <>
          <Button size="sm" variant="ghost">放弃</Button><Button size="sm" variant="primary">采用改动</Button>
        </>)}
        <div className="so-files" role="tablist" aria-label="改动文件">
          {FILES.map((x, i) => {
            const s = diffStat(diffLines(x.before, x.after));
            return (
              <button key={x.path} type="button" role="tab" aria-selected={i === file} className={`so-file${i === file ? ' is-on' : ''}`} onClick={() => setFile(i)}>
                <span className="so-file__p">{x.path}</span>
                <span className="so-file__s"><b className="is-add">+{s.add}</b><b className="is-del">−{s.del}</b></span>
                <span className="so-file__t">{fmtTok(tokOf(x.before))} → {fmtTok(tokOf(x.after))}</span>
              </button>
            );
          })}
          <button type="button" className="so-textbtn so-files__full" onClick={() => openDrawer({ title: f.path, sub: '改后全文', tok: tokOf(f.after), body: f.after })}>看全文</button>
        </div>
        <SideDiff before={f.before} after={f.after} />
      </div>
    );
  }
  return (
    <div className="so-res">
      {head(<>20 条查询 · 训练 12 / 测试 8 · 每条 3 次 · 阈值 0.5</>, <Button size="sm" variant="primary">开始</Button>)}
      <div className={`so-kpis${dir === 'b' ? ' is-hero' : ''}`}>
        <div className="so-kpi"><span className="so-kpi__k">上次测试集准确率</span><span className="so-kpi__v">—</span><span className="so-kpi__d">还没跑过</span></div>
      </div>
      <p className="so-empty">触发评估只在主会话里测：用当前 description 跑 should / should-not 查询，最多 5 轮改写 description，选测试集分数最高的一版，左右对比后再决定是否采用。</p>
    </div>
  );
}

function Talk({ sk, stage }: { sk: Sk; stage: number }) {
  const running = sk.st[stage] === 'run';
  return (
    <section className="so-talk" aria-label="阶段对话">
      <div className="so-talk__head">
        <span className="so-talk__title">阶段对话</span>
        <span className="so-talk__meta">{running ? <><i className="so-live" />进行中 · 12.4k tok</> : '已结束 · 9.8k tok'}</span>
      </div>
      <div className="so-talk__flow">
        <div className="so-msg is-user"><code>/cosyee:evolve skill:{sk.short} stage:{STAGES[stage].key}</code></div>
        <div className="so-msg">先读效果评估里的 2 处失败：用例 1 没附前后对比图，用例 5 漏了骨架屏的 reduce 分支。</div>
        <div className="so-tool"><Icon name="tool-read" size={12} />读取 <code>SKILL.md</code><span>186 行</span></div>
        <div className="so-tool"><Icon name="tool-read" size={12} />读取 <code>references/effect-catalog.md</code><span>214 行</span></div>
        <div className="so-tool"><Icon name="tool-edit" size={12} />编辑 <code>SKILL.md</code><span className="is-add">+6</span><span className="is-del">−3</span></div>
        <div className="so-msg">验收一步把「附对比图」写成硬要求；引用超过 100 行补了目录。改动见左侧对比，采用后会回到「效果评估」复测。</div>
        {running && <div className="so-msg is-typing"><i /><i /><i /></div>}
      </div>
      <div className="so-talk__input">
        <input type="text" placeholder={running ? '补充要求，回车发给这次优化…' : '继续追问这次结果…'} aria-label="发消息" />
        {running ? <button type="button" className="so-talk__send is-stop" aria-label="停止"><Icon name="stop" size={12} /></button>
          : <button type="button" className="so-talk__send" aria-label="发送"><Icon name="send" size={12} /></button>}
      </div>
    </section>
  );
}

function SkillPage({ dir, skills, setSkills, sel, setSel }: { dir: 'a' | 'b'; skills: Sk[]; setSkills: (s: Sk[]) => void; sel: string; setSel: (n: string) => void }) {
  const sk = skills.find((s) => s.name === sel) ?? skills[0];
  const firstOpen = Math.max(0, sk.st.findIndex((x) => x === 'run' || x === 'todo' || x === 'issue'));
  const [stage, setStage] = useState(firstOpen);
  useEffect(() => setStage(Math.max(0, sk.st.findIndex((x) => x === 'run' || x === 'issue' || x === 'todo'))), [sk.name]);
  const [selecting, setSelecting] = useState(false);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [drawer, setDrawer] = useState<Drawer>(null);
  const [blind, setBlind] = useState(false);
  const [hist, setHist] = useState(dir === 'a');
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && setDrawer(null);
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);
  const setMode = (names: Set<string> | string[], m: Mode) => {
    const ns = new Set(names);
    setSkills(skills.map((s) => (ns.has(s.name) ? { ...s, mode: m } : s)));
  };
  const showTalk = (sk.st[stage] !== 'todo' || stage === 3) && !lockOf(sk.st, stage);
  // 切阶段的方向：往后走结果从右滑入，往回走从左滑入
  const prevStage = useRef(stage);
  const dx = stage === prevStage.current ? 0 : stage > prevStage.current ? 1 : -1;
  useEffect(() => { prevStage.current = stage; }, [stage]);

  return (
    <div className={`so-page so--${dir}`}>
      <SkillList skills={skills} sel={sk.name} onSel={setSel} selecting={selecting} setSelecting={setSelecting} checked={checked} setChecked={setChecked}
        onBatch={(m) => { setMode(checked, m); }} />
      <div className="so-main">
        <header className="so-head">
          <div className="so-head__id">
            <span className="so-head__name">{sk.short}</span>
            <span className="so-head__full">{sk.group === 'own' ? '自装' : sk.name} · {sk.pattern}</span>
          </div>
          <div className="so-head__tok"><b><Num value={sk.tok / 1000} digits={1} />k</b><span>tok</span></div>
          <SegmentedControl size="sm" aria-label="模式" items={[{ value: 'on', label: '开' }, { value: 'manual', label: '手动' }, { value: 'off', label: '关' }]} value={sk.mode} onChange={(m) => setMode([sk.name], m as Mode)} />
          <label className="so-inline-switch" title="纳入成长：每轮汇报带上报点与成长页脚"><Switch size="sm" checked={sk.growth} onCheckedChange={(v) => setSkills(skills.map((s) => (s.name === sk.name ? { ...s, growth: v } : s)))} aria-label="纳入成长" />纳入成长</label>
        </header>
        <Rail sk={sk} stage={stage} setStage={setStage} dir={dir} />
        <div className={`so-work${showTalk ? '' : ' is-solo'}`}>
          <div key={`res-${sk.name}-${stage}`} className="so-swap" style={vars({ '--so-dx': dx })}>
            <StageResult sk={sk} stage={stage} dir={dir} openDrawer={setDrawer} blind={blind} setBlind={setBlind} />
          </div>
          {showTalk && <Talk key={`talk-${sk.name}-${stage}`} sk={sk} stage={stage} />}
        </div>
        <section className={`so-hist${hist ? ' is-open' : ''}`}>
          <button type="button" className="so-hist__head" aria-expanded={hist} onClick={() => setHist(!hist)}>
            <span className="so-hist__title">优化记录</span>
            <span className="so-hist__n">{HISTORY.length}</span>
            <span className="so-hist__last">最近 {HISTORY[0].at} · {HISTORY[0].stage}</span>
            <Chevron open={hist} size={11} />
          </button>
          {hist && (
            <ol className="so-hist__list">
              {HISTORY.map((h, i) => (
                <li key={i}>
                  <button type="button" className="so-hrow" onPointerMove={spot} onClick={() => setDrawer({ title: `${h.stage} · ${h.at}`, sub: h.text, tok: 9800, body: '完整对话与改动快照（只读回看）\n\n…' })}>
                    <span className="so-hrow__at">{h.at}</span>
                    <span className="so-hrow__st">{h.stage}</span>
                    <span className="so-hrow__t">{h.text}</span>
                    <span className="so-hrow__d">{h.delta}</span>
                  </button>
                </li>
              ))}
            </ol>
          )}
        </section>
      </div>
      <div className={`so-drawer-scrim${drawer ? ' is-on' : ''}`} onClick={() => setDrawer(null)} aria-hidden="true" />
      <aside className={`so-drawer${drawer ? ' is-on' : ''}`} aria-hidden={!drawer} aria-label="详情">
        {drawer && (
          <>
            <div className="so-drawer__head">
              <div className="so-drawer__id">
                <span className="so-drawer__title">{drawer.title}</span>
                <span className="so-drawer__sub">{drawer.sub}</span>
              </div>
              <span className="so-drawer__tok"><b>{fmtTok(drawer.tok)}</b> tok</span>
              <button type="button" className="cz-ctx__icon-btn" aria-label="关闭" onClick={() => setDrawer(null)}><Icon name="close" size={14} /></button>
            </div>
            <pre className="so-drawer__body">{drawer.body}</pre>
          </>
        )}
      </aside>
    </div>
  );
}

export default function SkillOptDraft() {
  const q = useParams();
  const [dir, setDir] = useState<'a' | 'b'>(q.get('dir') === 'a' ? 'a' : 'b');
  const [w, setW] = useState(Number(q.get('w')) || 1280);
  const [skills, setSkills] = useState(SKILLS);
  const [sel, setSel] = useState('cosyee:ui-design');
  const [flash, setFlash] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const jump = (name?: string) => {
    if (name) setSel(name);
    setFlash(true);
    panel.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    setTimeout(() => setFlash(false), 700);
  };
  return (
    <div className="so-stage">
      <div className="so-bar-top">
        <span className="so-bar-top__k">方向</span>
        <SegmentedControl size="sm" aria-label="方向" items={[{ value: 'a', label: 'A 收束' }, { value: 'b', label: 'B 质感' }]} value={dir} onChange={(v) => setDir(v as 'a' | 'b')} />
        <span className="so-bar-top__k">面板宽</span>
        <SegmentedControl size="sm" aria-label="面板宽" items={[{ value: '1280', label: '1280' }, { value: '980', label: '980' }, { value: '760', label: '760' }]} value={String(w)} onChange={(v) => setW(Number(v))} />
        <span className="so-bar-top__hint">点右侧栏芯片 = 跳到面板并选中；≥1100 结果与对话并排</span>
      </div>
      <div className="so-canvas">
        <SidebarSkills skills={skills} onJump={jump} />
        <div ref={panel} className={`so-panel${flash ? ' is-flash' : ''}`} style={{ width: w }} data-dir={dir}>
          <div className="so-panel__top">
            <span className="so-panel__title"><Icon name="wand" size={14} />自我优化</span>
            <nav className="so-panel__tabs" aria-label="分页">
              <span>总览</span><span className="is-on">Skill</span><span>记忆</span><span>问题</span>
            </nav>
            <span className="so-panel__up" title="官方 skill-creator b0cbd3d · 12-06 09:00 检查">官方 b0cbd3d · 今天已检查</span>
          </div>
          <SkillPage key={dir} dir={dir} skills={skills} setSkills={setSkills} sel={sel} setSel={setSel} />
        </div>
      </div>
    </div>
  );
}
