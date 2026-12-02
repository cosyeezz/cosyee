// 上下文面板折叠小节（Skills / 工具 / MCP / 子代理 / 视频 / 语音 / 自我优化）的两个改版方向静态稿，只做稿，不接正式组件：
// http://127.0.0.1:5273/?dev=folds-draft&theme=dark|light
// A「分组清单」：本会话 / 全局设置两组，行首图标，右侧用工具区同款胶囊表达状态
// B「胶囊矩阵」：七个小节本身做成工具区同款胶囊，点哪颗就在矩阵下方展开哪一节
import { useEffect, useLayoutEffect, useState } from 'react';
import { Icon, type IconName } from '../ui/icons/Icon';
import './folds-draft.css';

type Tone = 'on' | 'off' | 'warn' | 'due';

interface Part {
  /** 占比条一段 */
  n: number;
  /** 0 实色，1 半透明，2 更淡 */
  w: 0 | 1 | 2;
}

interface Sec {
  key: string;
  title: string;
  icon: IconName;
  group: 'session' | 'global';
  /** 数量（本会话三项） */
  count?: number;
  /** 胶囊里的短状态 */
  state: string;
  tone: Tone;
  /** 胶囊悬停详情 / 行内补充 */
  detail: string;
  parts?: Part[];
}

const SECS: Sec[] = [
  { key: 'skills', title: 'Skills', icon: 'tool-skill', group: 'session', count: 40, state: '9 开 · 31 手动', tone: 'on', detail: '9 开 · 31 手动 · 0 关', parts: [{ n: 9, w: 0 }, { n: 31, w: 1 }] },
  { key: 'tools', title: '工具', icon: 'tool-bash', group: 'session', count: 33, state: '16 停用', tone: 'on', detail: '17 启用 · 16 已停用', parts: [{ n: 17, w: 0 }, { n: 16, w: 2 }] },
  { key: 'mcp', title: 'MCP', icon: 'tool-mcp', group: 'session', count: 0, state: '未配置', tone: 'off', detail: '没有 MCP 服务器' },
  { key: 'agents', title: '子代理', icon: 'tool-agent', group: 'global', state: '委派 · Claude 订阅', tone: 'on', detail: '委派模式，默认走 Claude 订阅' },
  { key: 'video', title: '视频', icon: 'video', group: 'global', state: '缓存 1.2 GB', tone: 'on', detail: '无平台冷却 · 缓存 1.2 GB' },
  { key: 'speech', title: '语音', icon: 'volume', group: 'global', state: '豆包 · 爽快思思', tone: 'on', detail: '豆包云端朗读，本机兜底' },
  { key: 'evolve', title: '自我优化', icon: 'wand', group: 'global', state: '3 项待优化', tone: 'due', detail: '3 个对象达到阈值，可以优化了' },
];

const GROUPS = [
  { key: 'session' as const, label: '本会话' },
  { key: 'global' as const, label: '全局设置' },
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

/** 展开后的占位内容（正式实现里是原有的小节内容） */
function Body({ sec }: { sec: Sec }) {
  return (
    <div className="fd-body">
      <span className="fd-body__hint">{sec.title} 的原有内容</span>
      <span className="fd-body__line" />
      <span className="fd-body__line is-short" />
      <span className="fd-body__line" />
    </div>
  );
}

function Meter({ parts }: { parts: Part[] }) {
  return (
    <span className="fd-meter" aria-hidden="true">
      {parts.map((p, i) => (
        <i key={i} className={`fd-meter__seg is-w${p.w}`} style={{ flexGrow: p.n }} />
      ))}
    </span>
  );
}

/** 工具区同款胶囊：启用是薄玻璃 + 绿点，空 / 停用是虚线淡字，待处理是强调色呼吸点 */
function StateChip({ sec, small }: { sec: Sec; small?: boolean }) {
  return (
    <span className={`fd-chip is-${sec.tone}${small ? ' is-small' : ''}`} title={sec.detail}>
      {sec.tone !== 'off' && <span className="fd-chip__dot" aria-hidden="true" />}
      <span className="fd-chip__text">{sec.state}</span>
    </span>
  );
}

/* ───────── A：分组清单 ───────── */
function DraftA() {
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const toggle = (k: string) =>
    setOpen((s) => {
      const n = new Set(s);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });
  return (
    <section className="fd-panel fd-a">
      {GROUPS.map((g) => (
        <div key={g.key} className="fd-grp">
          <p className="fd-grp__label">{g.label}</p>
          {SECS.filter((s) => s.group === g.key).map((s) => {
            const isOpen = open.has(s.key);
            const empty = s.count === 0;
            return (
              <div key={s.key} className={`fd-a__sec${isOpen ? ' is-open' : ''}`}>
                <button
                  type="button"
                  className="fd-a__row"
                  aria-expanded={isOpen}
                  disabled={empty}
                  onClick={() => toggle(s.key)}
                >
                  <span className="fd-a__ico"><Icon name={s.icon} size={15} /></span>
                  <span className="fd-a__label">
                    <span className="fd-a__line">
                      <span className="fd-a__title">{s.title}</span>
                      {s.count !== undefined && !empty && <span className="fd-a__count">{s.count}</span>}
                    </span>
                    {s.parts && !isOpen && <Meter parts={s.parts} />}
                  </span>
                  <StateChip sec={s} small />
                  <span className={`fd-a__chev${isOpen ? ' is-open' : ''}`} aria-hidden="true">
                    <Icon name="chevron-right" size={12} />
                  </span>
                </button>
                {isOpen && <Body sec={s} />}
              </div>
            );
          })}
        </div>
      ))}
    </section>
  );
}

/* ───────── B：胶囊矩阵 ───────── */
function DraftB() {
  const [cur, setCur] = useState<string | null>(null);
  const sel = SECS.find((s) => s.key === cur) ?? null;
  return (
    <section className="fd-panel fd-b">
      {GROUPS.map((g) => (
        <div key={g.key} className="fd-grp">
          <p className="fd-grp__label">{g.label}</p>
          <div className="fd-b__chips">
            {SECS.filter((s) => s.group === g.key).map((s) => {
              const empty = s.count === 0;
              const on = cur === s.key;
              return (
                <button
                  key={s.key}
                  type="button"
                  aria-pressed={on}
                  aria-disabled={empty}
                  title={`${s.title}：${s.detail}`}
                  className={`fd-b__chip cz-spot is-${empty ? 'off' : s.tone}${on ? ' is-sel' : ''}`}
                  onClick={() => !empty && setCur(on ? null : s.key)}
                >
                  <Icon name={s.icon} size={13} />
                  <span className="fd-b__name">{s.title}</span>
                  {s.count !== undefined ? (
                    <span className="fd-b__num">{s.count}</span>
                  ) : (
                    <>
                      {s.tone !== 'off' && <span className="fd-chip__dot" aria-hidden="true" />}
                      <span className="fd-b__state">{s.state}</span>
                    </>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      ))}
      {sel && (
        <div className="fd-b__detail" key={sel.key}>
          <div className="fd-b__head">
            <span className="fd-b__head-title">{sel.title}</span>
            {sel.count !== undefined && <span className="fd-b__head-num">{sel.count}</span>}
            <span className="fd-b__head-sub">{sel.detail}</span>
            <button type="button" className="fd-b__close" aria-label="收起" onClick={() => setCur(null)}>
              <Icon name="close" size={12} />
            </button>
          </div>
          {sel.parts && <Meter parts={sel.parts} />}
          <Body sec={sel} />
        </div>
      )}
    </section>
  );
}

export default function FoldsDraft() {
  useTheme();
  return (
    <div className="fd-page">
      <div className="fd-drafts" data-block="drafts">
        <div className="fd-col" data-block="a">
          <p className="fd-col__title">A · 分组清单</p>
          <DraftA />
        </div>
        <div className="fd-col" data-block="b">
          <p className="fd-col__title">B · 胶囊矩阵</p>
          <DraftB />
        </div>
      </div>
    </div>
  );
}
