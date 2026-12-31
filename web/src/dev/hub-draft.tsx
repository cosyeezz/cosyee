// 「管家」模式布局稿（只做稿，不接正式组件）：
// http://127.0.0.1:5273/?dev=hub-draft&theme=dark|light&mode=hub|work
// 定稿布局 A；切换放在标题栏「Cosyee」后面，View Transitions 圆形揭幕 + 管家元素依次升起。
// 布局 A：居中会话流 + 右上事项胶囊，点开右侧抽屉；布局 B：会话流 + 常驻事项栏。
// 两种布局共用：结果卡片（回复 / 详情）、派活回执、歧义选择、详情抽屉（按事项 ID 读表，不进模型上下文）。
import { useLayoutEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { Icon } from '../ui/icons/Icon';
import { Button, GhostButton, IconButton, MeterBar, SegmentedControl, StatusDot } from '../ui/kit';
import './hub-draft.css';

type Layout = 'a' | 'b';
type ItemState = 'attention' | 'running' | 'done' | 'failed';

interface Item {
  id: number;
  title: string;
  machine: string;
  state: ItemState;
  meta: string;
  parent?: string;
}

const ITEMS: Item[] = [
  { id: 12, title: '退款接口幂等', machine: '本机', state: 'attention', meta: '等你决定', parent: '支付重构' },
  { id: 9, title: '登录页重构', machine: 'mac-mini', state: 'attention', meta: '1 处偏差' },
  { id: 14, title: '退货单导出 CSV', machine: '本机', state: 'running', meta: '4 分钟' },
  { id: 15, title: 'iOS 构建签名', machine: 'mac-mini', state: 'running', meta: '11 分钟' },
  { id: 16, title: '升级 vite 到 8', machine: 'build-box', state: 'running', meta: '2 分钟' },
  { id: 17, title: '账本按周汇总', machine: '本机', state: 'running', meta: '排队中' },
  { id: 18, title: '对齐 tailscale 版本', machine: 'nas', state: 'running', meta: '机器离线 · 等待送达' },
  { id: 13, title: 'nightly 失败排查', machine: 'build-box', state: 'done', meta: '6 分钟前' },
  { id: 11, title: '设置页溢出修复', machine: '本机', state: 'done', meta: '1 小时前' },
  { id: 8, title: '翻译换号', machine: '本机', state: 'failed', meta: '测试 2 项失败' },
];

const TONE: Record<ItemState, 'accent' | 'ok' | 'warn' | 'danger' | 'muted'> = {
  attention: 'accent',
  running: 'ok',
  done: 'muted',
  failed: 'danger',
};

/** 待处理用 dot-attention（强调色在深色下是暖白，不够醒目），完成态在卡片里用 ok */
function dotProps(s: ItemState) {
  if (s === 'attention') return { color: 'var(--dot-attention)' };
  return { tone: TONE[s] };
}

function useParams() {
  const p = new URLSearchParams(location.search);
  const [layout, setLayout] = useState<Layout>(p.get('layout') === 'b' ? 'b' : 'a');
  const [theme, setTheme] = useState<'dark' | 'light'>(p.get('theme') === 'light' ? 'light' : 'dark');
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  return { layout, setLayout, theme, setTheme };
}

/* ───────── 会话流元素 ───────── */

function UserMsg({ children }: { children: React.ReactNode }) {
  return (
    <div className="hb-user">
      <div className="hb-user__bubble">{children}</div>
    </div>
  );
}

function FrontMsg({ children }: { children: React.ReactNode }) {
  return <div className="hb-front">{children}</div>;
}

/** 派活回执：一行，说明投到哪、复用还是新开 */
function Receipt({ id, title, machine, how, onOpen }: { id: number; title: string; machine: string; how: string; onOpen: (id: number) => void }) {
  return (
    <button type="button" className="hb-receipt" onClick={() => onOpen(id)}>
      <Icon name="arrow-right" size={12} className="hb-receipt__ic" />
      <span className="hb-receipt__id">#{id}</span>
      <span className="hb-receipt__title">{title}</span>
      <span className="hb-receipt__meta">{machine} · {how}</span>
    </button>
  );
}

interface CardProps {
  id: number;
  title: string;
  machine: string;
  elapsed: string;
  state: 'done' | 'attention';
  conclusion: string;
  verify: string;
  decision?: { q: string; options: string[] };
  deviation?: string;
  actions?: string;
  onOpen: (id: number) => void;
}

/** 结果卡片：结论常显；需要你决定 / 偏差 / 外部动作有才显示；回复在卡内展开，带事项 ID 直投 Worker */
function ResultCard(p: CardProps) {
  const [replying, setReplying] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  return (
    <article className={`hb-card ${p.state === 'attention' ? 'is-attention' : ''}`}>
      <header className="hb-card__head">
        <StatusDot {...(p.state === 'attention' ? dotProps('attention') : { tone: 'ok' as const })} className={p.state === 'attention' ? 'hb-breath' : ''} />
        <span className="hb-card__id">#{p.id}</span>
        <span className="hb-card__title">{p.title}</span>
        <span className="hb-card__meta">{p.machine} · {p.elapsed}</span>
      </header>
      <p className="hb-card__concl">{p.conclusion}</p>

      {p.decision && (
        <div className="hb-field hb-field--decide">
          <span className="hb-field__label">需要你决定</span>
          <p className="hb-field__text">{p.decision.q}</p>
          <div className="hb-field__opts">
            {p.decision.options.map((o) => (
              <button key={o} type="button" className={`hb-opt ${picked === o ? 'is-on' : ''}`} onClick={() => setPicked(o)}>
                {picked === o && <Icon name="check" size={12} />}
                {o}
              </button>
            ))}
          </div>
        </div>
      )}
      {p.deviation && (
        <div className="hb-field">
          <span className="hb-field__label hb-field__label--warn">和要求不一致</span>
          <p className="hb-field__text">{p.deviation}</p>
        </div>
      )}
      {p.actions && (
        <div className="hb-field">
          <span className="hb-field__label">已执行的外部动作</span>
          <p className="hb-field__text">{p.actions}</p>
        </div>
      )}

      <footer className="hb-card__foot">
        <span className="hb-verify">
          <Icon name="check" size={12} />
          {p.verify}
        </span>
        <span className="hb-grow" />
        <GhostButton onClick={() => setReplying((v) => !v)}>
          <Icon name="reply" size={13} /> 回复
        </GhostButton>
        <GhostButton onClick={() => p.onOpen(p.id)}>
          详情 <Icon name="chevron-right" size={13} />
        </GhostButton>
      </footer>

      {replying && (
        <div className="hb-card__reply">
          <span className="hb-tag">#{p.id}</span>
          <input className="hb-card__input" placeholder="重做、补充要求或提问，直接发给这件事的执行方" autoFocus />
          <IconButton aria-label="发送" size="sm" variant="neutral" onClick={() => setReplying(false)}>
            <Icon name="send" size={13} />
          </IconButton>
        </div>
      )}
    </article>
  );
}

/** 歧义：前台给候选让你点 */
function Ambiguity({ onOpen }: { onOpen: (id: number) => void }) {
  const [picked, setPicked] = useState<number | null>(null);
  return (
    <FrontMsg>
      {picked == null ? (
        <>
          <p>和两件进行中的事都沾边，指哪一件？</p>
          <div className="hb-pick">
            {[
              { id: 12, t: '退款接口幂等' },
              { id: 14, t: '退货单导出 CSV' },
            ].map((c) => (
              <button key={c.id} type="button" className="hb-opt" onClick={() => setPicked(c.id)}>
                <span className="hb-opt__id">#{c.id}</span> {c.t}
              </button>
            ))}
            <button type="button" className="hb-opt hb-opt--ghost" onClick={() => setPicked(0)}>都不是，新开一件</button>
          </div>
        </>
      ) : (
        <Receipt id={picked || 19} title={picked === 12 ? '退款接口幂等' : picked === 14 ? '退货单导出 CSV' : '推送前检查'} machine="本机" how={picked ? '已追加' : '新开'} onOpen={onOpen} />
      )}
    </FrontMsg>
  );
}

function Flow({ onOpen }: { onOpen: (id: number) => void }) {
  return (
    <div className="hb-flow">
      <div className="hb-day">今天</div>
      <UserMsg>支付服务的退款接口改成幂等；另外看看 nightly 为啥挂了</UserMsg>
      <FrontMsg>
        <p>拆成两件：</p>
        <Receipt id={12} title="退款接口幂等" machine="本机" how="接着「支付重构」做，带上 3 条历史结论" onOpen={onOpen} />
        <Receipt id={13} title="nightly 失败排查" machine="build-box" how="新开" onOpen={onOpen} />
      </FrontMsg>

      <ResultCard
        id={13}
        title="nightly 失败排查"
        machine="build-box"
        elapsed="用时 6 分钟"
        state="done"
        conclusion="Node 24 下 sqlite 模块路径变了，测试启动就崩；已在 CI 固定 Node 22，nightly 重跑通过。"
        verify="重跑 nightly 通过"
        actions="推送 ci/pin-node22 分支"
        onOpen={onOpen}
      />

      <UserMsg>退款那个顺便加个单测</UserMsg>
      <FrontMsg>
        <Receipt id={12} title="退款接口幂等" machine="本机" how="已追加到当前这一轮" onOpen={onOpen} />
      </FrontMsg>

      <ResultCard
        id={12}
        title="退款接口幂等"
        machine="本机"
        elapsed="用时 18 分钟"
        state="attention"
        conclusion="按 requestId 去重，重复请求返回首次结果；单测已补。"
        decision={{ q: '旧版客户端会重复传同一个 requestId 但金额不同，要兼容吗？', options: ['兼容 7 天后拒绝', '直接拒绝'] }}
        deviation="对账脚本没改：没有生产库只读权限。"
        verify="测试 42/42 通过"
        onOpen={onOpen}
      />

      <UserMsg>改完的推一下</UserMsg>
      <Ambiguity onOpen={onOpen} />
    </div>
  );
}

function Composer() {
  return (
    <div className="hb-composer">
      <textarea className="hb-composer__input" rows={1} placeholder="交代一件事，或者接着说…" />
      <div className="hb-composer__bar">
        <IconButton aria-label="添加附件" size="sm">
          <Icon name="plus" size={15} />
        </IconButton>
        <span className="hb-grow" />
        <span className="hb-composer__hint">前台 · Haiku 5.5</span>
        <button type="button" className="hb-send" aria-label="发送">
          <Icon name="arrow-up" size={15} />
        </button>
      </div>
    </div>
  );
}

/* ───────── 事项 ───────── */

function counts() {
  const by = (s: ItemState) => ITEMS.filter((i) => i.state === s).length;
  return { attention: by('attention'), running: by('running'), done: by('done'), failed: by('failed') };
}

function ItemsCapsule({ open, onClick }: { open: boolean; onClick: () => void }) {
  const c = counts();
  return (
    <button type="button" className={`hb-capsule ${open ? 'is-open' : ''}`} onClick={onClick} aria-expanded={open}>
      <span className="hb-capsule__part">
        <StatusDot color="var(--dot-attention)" className="hb-breath" />
        待处理 <b>{c.attention + c.failed}</b>
      </span>
      <span className="hb-capsule__sep" />
      <span className="hb-capsule__part">
        <StatusDot tone="ok" />
        进行中 <b>{c.running}</b>
      </span>
    </button>
  );
}

function ItemRow({ it, onOpen, active }: { it: Item; onOpen: (id: number) => void; active: boolean }) {
  return (
    <button type="button" className={`hb-row ${active ? 'is-active' : ''} is-${it.state}`} onClick={() => onOpen(it.id)}>
      <StatusDot {...dotProps(it.state)} className={it.state === 'attention' ? 'hb-breath' : ''} />
      <span className="hb-row__text">
        <span className="hb-row__title">
          <span className="hb-row__id">#{it.id}</span>
          {it.title}
        </span>
        <span className="hb-row__meta">{it.machine} · {it.meta}</span>
      </span>
    </button>
  );
}

function ItemsList({ onOpen, activeId }: { onOpen: (id: number) => void; activeId: number | null }) {
  const c = counts();
  const total = ITEMS.length;
  const groups: { label: string; states: ItemState[] }[] = [
    { label: '待处理', states: ['attention', 'failed'] },
    { label: '进行中', states: ['running'] },
    { label: '今天完成', states: ['done'] },
  ];
  return (
    <div className="hb-items">
      <div className="hb-items__hero">
        <div className="hb-items__num">
          <b>{c.attention + c.failed}</b>
          <span>件等你</span>
        </div>
        <div className="hb-items__sub">进行中 {c.running} · 今天完成 {c.done} · 4 台机器</div>
        <MeterBar
          className="hb-items__meter"
          ariaLabel="事项占比"
          segments={[
            { key: 'a', pct: ((c.attention + c.failed) / total) * 100, color: 'var(--dot-attention)', title: '待处理' },
            { key: 'r', pct: (c.running / total) * 100, color: 'var(--dot-running)', title: '进行中' },
            { key: 'd', pct: (c.done / total) * 100, color: 'var(--text-3)', title: '完成' },
          ]}
        />
      </div>
      {groups.map((g) => {
        const list = ITEMS.filter((i) => g.states.includes(i.state));
        return (
          <section key={g.label} className="hb-group">
            <div className="hb-group__label">
              {g.label}
              <span>{list.length}</span>
            </div>
            {list.map((it) => (
              <ItemRow key={it.id} it={it} onOpen={onOpen} active={activeId === it.id} />
            ))}
          </section>
        );
      })}
    </div>
  );
}

/** 详情：程序按事项 ID 读表，字段化渲染；过程明细默认收起 */
function ItemDetail({ id, onBack }: { id: number; onBack?: () => void }) {
  const it = ITEMS.find((i) => i.id === id) ?? ITEMS[0];
  const [more, setMore] = useState(false);
  return (
    <div className="hb-detail">
      <div className="hb-detail__head">
        {onBack && (
          <IconButton aria-label="返回事项列表" size="sm" onClick={onBack}>
            <Icon name="chevron-left" size={15} />
          </IconButton>
        )}
        <div className="hb-detail__titles">
          <span className="hb-detail__id">#{it.id}{it.parent ? ` · 属于「${it.parent}」` : ''}</span>
          <span className="hb-detail__title">{it.title}</span>
        </div>
      </div>
      <div className="hb-detail__chips">
        <span className="hb-chip"><StatusDot {...dotProps(it.state)} />{it.state === 'attention' ? '等你决定' : it.state === 'running' ? '进行中' : it.state === 'failed' ? '失败' : '已完成'}</span>
        <span className="hb-chip"><Icon name="collab-pc" size={12} />{it.machine}</span>
        <span className="hb-chip">implement · Opus 5.5</span>
        <span className="hb-chip">用时 18 分钟</span>
      </div>

      <dl className="hb-report">
        <dt>结论</dt>
        <dd>按 requestId 去重，重复请求返回首次结果；单测已补。</dd>
        <dt className="is-accent">需要你决定</dt>
        <dd>旧版客户端会重复传同一个 requestId 但金额不同，要兼容吗？</dd>
        <dt className="is-warn">和要求不一致</dt>
        <dd>对账脚本没改：没有生产库只读权限。</dd>
        <dt>验证</dt>
        <dd className="hb-mono">npm test -- refund　42/42 通过</dd>
        <dt>注入的历史</dt>
        <dd>「支付重构」#4 的 3 条结论 · 来自本机会话 a91f…</dd>
      </dl>

      <button type="button" className="hb-more" onClick={() => setMore((v) => !v)} aria-expanded={more}>
        <Icon name={more ? 'chevron-down' : 'chevron-right'} size={13} />
        过程与改动明细
        <span>6 个文件 · 31 次工具调用</span>
      </button>
      {more && (
        <ul className="hb-files">
          <li>server/src/pay/refund.ts <span>+48 −12</span></li>
          <li>server/src/pay/idempotency.ts <span>+71</span></li>
          <li>server/src/pay/refund.test.ts <span>+96</span></li>
        </ul>
      )}

      <div className="hb-detail__foot">
        <GhostButton><Icon name="open" size={13} /> 在工作台打开会话</GhostButton>
        <span className="hb-grow" />
        <Button size="sm">回复这件事</Button>
      </div>
    </div>
  );
}

/* ───────── 工作台（示意，只为演示切换） ───────── */

const SESSIONS = ['退款接口幂等', 'nightly 失败排查', '登录页重构', '翻译换号', '设置页溢出修复', 'iOS 构建签名', '账本按周汇总'];

export function WorkMock() {
  return (
    <div className="hb-work">
      <aside className="hb-work__side">
        <div className="hb-work__new"><Icon name="new-chat" size={15} /> 新建会话</div>
        <div className="hb-group__label">最近</div>
        {SESSIONS.map((t, i) => (
          <div key={t} className={`hb-work__row ${i === 0 ? 'is-on' : ''}`}>
            <StatusDot {...(i < 2 ? { tone: 'ok' as const } : { tone: 'muted' as const })} />
            {t}
          </div>
        ))}
      </aside>
      <section className="hb-work__center">
        <div className="hb-work__head">退款接口幂等 <span>F:\pay-service</span></div>
        <div className="hb-work__flow">
          <div className="hb-user"><div className="hb-user__bubble">支付服务的退款接口改成幂等</div></div>
          <div className="hb-work__tool"><Icon name="tool-read" size={13} /> Read server/src/pay/refund.ts</div>
          <div className="hb-work__tool"><Icon name="tool-edit" size={13} /> Edit server/src/pay/idempotency.ts</div>
          <div className="hb-work__tool"><Icon name="tool-bash" size={13} /> npm test -- refund</div>
          <p className="hb-work__text">按 requestId 去重，重复请求返回首次结果；单测已补，42/42 通过。</p>
        </div>
        <div className="hb-dock"><Composer /></div>
      </section>
      <aside className="hb-work__ctx">
        <div className="hb-group__label">上下文</div>
        <div className="hb-items__num"><b>38.2k</b><span>/ 200k</span></div>
        <MeterBar className="hb-items__meter" segments={[{ key: 's', pct: 12, color: 'var(--text-2)' }, { key: 'c', pct: 7, color: 'var(--text-3)' }]} />
        <div className="hb-group__label" style={{ marginTop: 'var(--sp-4)' }}>工具</div>
        <div className="hb-detail__chips">{['Read', 'Edit', 'Bash', 'Grep', 'AgentStart', 'AgentAppend'].map((t) => <span key={t} className="hb-chip"><StatusDot tone="ok" />{t}</span>)}</div>
      </aside>
    </div>
  );
}

/* ───────── 标题栏（模拟客户端标题栏，切换放在 Cosyee 后面） ───────── */

export function TitleBar({ mode, onMode }: { mode: Mode; onMode: (m: Mode, from: HTMLElement | null) => void }) {
  return (
    <div className="hb-title">
      <Icon name="sidebar-expand" size={16} className="hb-title__ic" />
      <Icon name="refresh" size={14} className="hb-title__ic" />
      <span className="hb-title__brand">Cosyee</span>
      <div className="hb-title__switch">
        <SegmentedControl size="sm" value={mode}
          onChange={(v) => onMode(v, document.querySelector(`.hb-title__switch [data-v="${v}"]`) ?? document.querySelector('.hb-title__switch'))}
          items={[{ value: 'work', label: <span data-v="work">工作台</span> }, { value: 'hub', label: <span data-v="hub">管家</span> }]} />
      </div>
      <span className="hb-title__slash">/</span>
      <Icon name="collab-pc" size={14} className="hb-title__ic" />
      <span className="hb-title__machine">home-server</span>
      <span className="hb-grow" />
    </div>
  );
}

/* ───────── 页面 ───────── */

export type Mode = 'work' | 'hub';

/** 模式切换：View Transitions 圆形揭幕（从切换按钮处展开），旧画面后退虚化；不支持或减少动效时直接换 */
function switchMode(next: Mode, from: HTMLElement | null, apply: (m: Mode) => void) {
  const root = document.documentElement;
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const vt = (document as Document & { startViewTransition?: (cb: () => void) => unknown }).startViewTransition;
  if (!vt || reduce) { apply(next); return; }
  const r = from?.getBoundingClientRect();
  const x = r ? r.left + r.width / 2 : innerWidth / 2;
  const y = r ? r.top + r.height / 2 : 0;
  const far = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  root.style.setProperty('--hb-vt-x', `${x}px`);
  root.style.setProperty('--hb-vt-y', `${y}px`);
  root.style.setProperty('--hb-vt-r', `${far}px`);
  root.dataset.hbVt = next;
  const t = vt.call(document, () => flushSync(() => apply(next))) as { finished: Promise<void> };
  t.finished.finally(() => { delete root.dataset.hbVt; });
}

export default function HubDraft() {
  const { theme, setTheme } = useParams();
  const [drawer, setDrawer] = useState<'none' | 'list' | number>('none');
  const [mode, setMode] = useState<Mode>(new URLSearchParams(location.search).get('mode') === 'work' ? 'work' : 'hub');

  const openItem = (id: number) => setDrawer(id);
  const detailId = typeof drawer === 'number' ? drawer : null;
  const onMode = (m: Mode, from: HTMLElement | null) => {
    if (m === mode) return;
    setDrawer('none');
    switchMode(m, from, setMode);
  };

  return (
    <div className="hb-dev">
      <TitleBar mode={mode} onMode={onMode} />
      <div className="hb-dev__ctl">
        <SegmentedControl size="sm" value={theme} onChange={setTheme}
          items={[{ value: 'dark', label: '深色' }, { value: 'light', label: '浅色' }]} />
      </div>

      {mode === 'work' ? (
        <div className="hb-stage hb-stage--work"><WorkMock /></div>
      ) : (
        <div className="hb-stage hb-stage--hub">
          <div className="hb-app hb-app--a">
            <header className="hb-top">
              <span className="hb-grow" />
              <ItemsCapsule open={drawer !== 'none'} onClick={() => setDrawer(drawer === 'none' ? 'list' : 'none')} />
            </header>

            <main className="hb-main">
              <div className="hb-scroll">
                <Flow onOpen={openItem} />
              </div>
              <div className="hb-dock">
                <Composer />
              </div>
            </main>

            {drawer !== 'none' && (
              <>
                <div className="hb-scrim" onClick={() => setDrawer('none')} />
                <aside className="hb-drawer">
                  {detailId != null ? (
                    <ItemDetail id={detailId} onBack={() => setDrawer('list')} />
                  ) : (
                    <ItemsList onOpen={openItem} activeId={null} />
                  )}
                </aside>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
