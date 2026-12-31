// 上下文面板「工具」区块的两个改版方向静态稿（只做稿，不接正式组件）：
// http://localhost:5273/?dev=tools-draft&theme=dark|light
// A「玻璃分段」：大数字 + 占比条 + 液态玻璃分段胶囊 + 图标行
// B「芯片矩阵」：大数字 + 分组标签 + 可点切换的胶囊芯片
import { useEffect, useLayoutEffect, useState } from 'react';
import { Icon, type IconName } from '../ui/icons/Icon';
import { LiquidCapsule } from '../ui/motion/LiquidCapsule';
import './tools-draft.css';

type Group = 'resident' | 'lazy' | 'unknown';
type Cat = 'file' | 'search' | 'web' | 'collab' | 'exec' | 'misc';

interface Tool {
  name: string;
  group: Group;
  cat: Cat;
  icon: IconName;
  /** 懒加载工具本会话已加载 */
  loaded?: boolean;
}

const TOOLS: Tool[] = [
  { name: 'Bash', group: 'resident', cat: 'exec', icon: 'tool-bash' },
  { name: 'Read', group: 'resident', cat: 'file', icon: 'tool-read' },
  { name: 'Edit', group: 'resident', cat: 'file', icon: 'tool-edit' },
  { name: 'Write', group: 'resident', cat: 'file', icon: 'file' },
  { name: 'Glob', group: 'resident', cat: 'search', icon: 'folder' },
  { name: 'Grep', group: 'resident', cat: 'search', icon: 'tool-search' },
  { name: 'TodoWrite', group: 'resident', cat: 'collab', icon: 'tool-todo' },
  { name: 'WebFetch', group: 'lazy', cat: 'web', icon: 'tool-web', loaded: true },
  { name: 'Monitor', group: 'lazy', cat: 'exec', icon: 'chart', loaded: true },
  { name: 'WebSearch', group: 'lazy', cat: 'web', icon: 'globe' },
  { name: 'mcp__cosyee__AgentAppend', group: 'lazy', cat: 'collab', icon: 'send' },
  { name: 'CustomProbe', group: 'unknown', cat: 'misc', icon: 'tool-generic' },
];

const GROUPS: { key: Group; label: string }[] = [
  { key: 'resident', label: '常驻' },
  { key: 'lazy', label: '懒加载' },
  { key: 'unknown', label: '未确定' },
];

const RESIDENT_K = 9.8;
const LAZY_K = 5.7;
const LOADS = 2;

function useTheme() {
  useLayoutEffect(() => {
    const t = new URLSearchParams(location.search).get('theme');
    if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
  }, []);
  // 系统要求减少动效时，草稿页跟随（应用本身只认 data-motion="reduce"）
  useEffect(() => {
    const mq = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    if (mq?.matches && !document.documentElement.dataset.motion) document.documentElement.dataset.motion = 'reduce';
  }, []);
}

function useToolState() {
  const [off, setOff] = useState<Set<string>>(() => new Set(['WebSearch']));
  const toggle = (name: string) =>
    setOff((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  return { off, toggle };
}

function MiniSwitch({ on, label, onChange }: { on: boolean; label: string; onChange: () => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} className={`td-sw${on ? ' is-on' : ''}`} onClick={onChange}>
      <span className="td-sw__knob" />
    </button>
  );
}

/* ───────── 方向 A：玻璃分段 ───────── */
function DraftA() {
  const { off, toggle } = useToolState();
  const [group, setGroup] = useState<Group>('resident');
  const total = RESIDENT_K + LAZY_K;
  const rows = TOOLS.filter((t) => t.group === group);

  return (
    <section className="td-card td-a" data-block="draft-a" aria-label="方向 A 玻璃分段">
      <header className="td-a__head">
        <div className="td-hero">
          <span className="td-hero__num">{TOOLS.length}</span>
          <span className="td-hero__sub">
            个工具{off.size > 0 && <> · <em>{off.size} 已停用</em></>}
          </span>
        </div>
        <div className="td-meter" role="img" aria-label={`常驻 ${RESIDENT_K}k，懒加载 ${LAZY_K}k`}>
          <span className="td-meter__seg is-resident" style={{ flexGrow: RESIDENT_K / total }} />
          <span className="td-meter__seg is-lazy" style={{ flexGrow: LAZY_K / total }} />
        </div>
        <p className="td-meter__cap">
          常驻 {RESIDENT_K}k · 懒加载 {LAZY_K}k · 本会话 {LOADS} 次
        </p>
      </header>

      <div className="td-seg" role="tablist" aria-label="工具分组">
        <LiquidCapsule activeKey={group} selector=".td-seg__btn.is-active" axis="x" />
        {GROUPS.map((g) => {
          const n = TOOLS.filter((t) => t.group === g.key).length;
          const active = g.key === group;
          return (
            <button
              key={g.key}
              type="button"
              role="tab"
              aria-selected={active}
              data-group={g.key}
              className={`td-seg__btn${active ? ' is-active' : ''}`}
              onClick={() => setGroup(g.key)}
            >
              {g.label}
              <span className="td-seg__n">{n}</span>
            </button>
          );
        })}
      </div>

      <ul className="td-rows" key={group}>
        {rows.map((t, i) => {
          const on = !off.has(t.name);
          return (
            <li
              key={t.name}
              data-tool={t.name}
              className={`td-row cz-spot${on ? '' : ' is-off'}`}
              style={{ ['--i' as string]: i }}
            >
              <span className={`td-tile td-cat-${t.cat}`} aria-hidden="true">
                <Icon name={t.icon} size={13} />
              </span>
              <span className="td-row__name">
                {t.name}
                {t.loaded && <span className="td-row__lit" title="本会话已加载" />}
              </span>
              <MiniSwitch on={on} label={`${on ? '停用' : '启用'} ${t.name}`} onChange={() => toggle(t.name)} />
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/* ───────── 方向 B：芯片矩阵 ───────── */
function DraftB() {
  const { off, toggle } = useToolState();
  const loaded = TOOLS.filter((t) => t.loaded).length;
  const label: Record<Group, string> = {
    resident: `常驻 · ~${RESIDENT_K}k`,
    lazy: `懒加载 · ~${LAZY_K}k · 已加载 ${loaded}`,
    unknown: '未确定',
  };

  return (
    <section className="td-card td-b" data-block="draft-b" aria-label="方向 B 芯片矩阵">
      <header className="td-hero td-hero--compact">
        <span className="td-hero__num">{TOOLS.length}</span>
        <span className="td-hero__sub">
          个工具{off.size > 0 && <> · <em>{off.size} 已停用</em></>} · 本会话加载 {LOADS} 次
        </span>
      </header>

      {GROUPS.map((g) => (
        <div key={g.key} className="td-b__group">
          <p className="td-b__label">{label[g.key]}</p>
          <div className="td-chips">
            {TOOLS.filter((t) => t.group === g.key).map((t) => {
              const on = !off.has(t.name);
              return (
                <button
                  key={t.name}
                  type="button"
                  aria-pressed={on}
                  data-tool={t.name}
                  title={on ? `点击停用 ${t.name}` : `点击启用 ${t.name}`}
                  className={`td-chip cz-spot${on ? ' is-on' : ' is-off'}${t.loaded ? ' is-loaded' : ''}`}
                  onClick={() => toggle(t.name)}
                >
                  {on && <span className="td-chip__dot" aria-hidden="true" />}
                  {t.name}
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </section>
  );
}

export default function ToolsDraft() {
  useTheme();
  return (
    <div className="td-page">
      <div className="td-drafts" data-block="drafts">
        <div className="td-col">
          <p className="td-col__title">A · 玻璃分段</p>
          <DraftA />
        </div>
        <div className="td-col">
          <p className="td-col__title">B · 芯片矩阵</p>
          <DraftB />
        </div>
      </div>
    </div>
  );
}
