// 保险箱整合面板布局预览（只做稿，不接正式组件、不调后端）：
// http://127.0.0.1:5273/?dev=vault-hub&v=a|b&scene=ready|locked|empty|loading&tab=account|note|otp|sessions|mail
//   &w=<模拟视口宽>&h=<模拟视口高>&mode=float|window&list=0（收起列表）&settings=1&mailview=inbox|digest|archive&bar=0（隐藏底部调试条）&theme=dark|light
// 结构：头部 48px（收起列表 + 盾牌标题 | 5 个标签 | 当前标签主操作、弹出窗口、立即上锁、设置、关闭）；
// 主体固定两栏：左列表 300px + 右详情填满。面板 1080×720，视口放不下时收到视口内，宽 < 760 时列表改成从左滑出的抽屉。
// 锁屏盖住主体，头部只留标题和关闭；自动上锁 = 数字 + 单位，输对主密码（稿里是 1234）后保存。
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react';
import { Icon, type IconName } from '../ui/icons/Icon';
import { Button, Chip, IconButton, SegmentedControl, Select, StatusDot, TextField } from '../ui/kit';
import {
  ACCOUNTS, DIGESTS, MAIL_ACCOUNTS, MAILS, NOTES, OTPS, SESSIONS, type MailCat,
  ago, clock, otpCode, until,
  type Account, type HubTab, type MailMsg, type Session, type SessionState,
} from './vault-hub-data';
import './vault-hub.css';

type Dir = 'a' | 'b';
type Scene = 'ready' | 'locked' | 'empty' | 'loading';
type MailView = 'inbox' | 'digest' | 'archive';
type Unit = 'minute' | 'hour';

const TABS: { value: HubTab; label: string }[] = [
  { value: 'account', label: '账号' },
  { value: 'note', label: '备忘' },
  { value: 'otp', label: '动态码' },
  { value: 'sessions', label: '登录态' },
  { value: 'mail', label: '邮件' },
];

const PANEL_W = 1080;
const PANEL_H = 720;
const NARROW = 760;

const q = new URLSearchParams(location.search);
const pick = <T extends string>(k: string, all: readonly T[], d: T): T => {
  const v = q.get(k) as T | null;
  return v && all.includes(v) ? v : d;
};

/* ───────────────────────── 小部件 ───────────────────────── */

function Shield({ size = 16 }: { size?: number }) {
  // 新图标 shield：twofa 的盾牌外轮廓去掉钥匙孔（正式实现时加进 Icon.tsx）
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.3} strokeLinejoin="round" aria-hidden>
      <path d="M8 2.1L3.4 4v3.5c0 3 1.9 5.2 4.6 6.2 2.7-1 4.6-3.2 4.6-6.2V4z" />
    </svg>
  );
}

function Tile({ text, hue, size = 'md' }: { text: string; hue: number; size?: 'sm' | 'md' | 'lg' }) {
  return (
    <span className={`vh-tile vh-tile--${size}`} style={{ '--hue': hue } as CSSProperties} aria-hidden>
      {text.slice(0, 1).toUpperCase()}
    </span>
  );
}

function Ring({ left, period = 30, size = 18 }: { left: number; period?: number; size?: number }) {
  const r = size / 2 - 2;
  const c = 2 * Math.PI * r;
  const warn = left <= 5;
  return (
    <svg className={`vh-ring${warn ? ' is-warn' : ''}`} width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden>
      <circle cx={size / 2} cy={size / 2} r={r} className="vh-ring__track" />
      <circle
        cx={size / 2} cy={size / 2} r={r} className="vh-ring__bar"
        strokeDasharray={c} strokeDashoffset={c * (1 - left / period)}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
      />
    </svg>
  );
}

const fmtCode = (c: string) => `${c.slice(0, 3)} ${c.slice(3)}`;

const STATE_TEXT: Record<SessionState, string> = { ok: '正常', risk: '需验证', out: '未登录', off: '已停用' };
const STATE_TONE: Record<SessionState, 'ok' | 'warn' | 'danger' | 'muted'> = { ok: 'ok', risk: 'warn', out: 'danger', off: 'muted' };

/* ───────────────────────── 页面 ───────────────────────── */

export default function VaultHubDraft() {
  const theme = q.get('theme');
  const simW = Number(q.get('w')) || 0;
  const simH = Number(q.get('h')) || (simW ? 900 : 0);
  const showBar = q.get('bar') !== '0';

  useLayoutEffect(() => {
    if (theme) document.documentElement.setAttribute('data-theme', theme === 'light' ? 'light' : 'dark');
  }, [theme]);

  const [dir, setDir] = useState<Dir>(pick('v', ['a', 'b'] as const, 'b'));
  const [scene, setScene] = useState<Scene>(pick('scene', ['ready', 'locked', 'empty', 'loading'] as const, 'ready'));
  const [tab, setTab] = useState<HubTab>(pick('tab', TABS.map((t) => t.value), 'account'));
  const [mode, setMode] = useState<'float' | 'window'>(pick('mode', ['float', 'window'] as const, 'float'));
  const [open, setOpen] = useState(true);

  const stageRef = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState({ w: 1280, h: 900 });
  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setStage({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const pw = mode === 'window' ? stage.w : Math.min(PANEL_W, stage.w - 32);
  const ph = mode === 'window' ? stage.h : Math.min(PANEL_H, stage.h - 40 - 32);

  return (
    <div className="vh-page">
      <div
        ref={stageRef}
        className={`vh-stage${simW ? ' is-sim' : ''}${mode === 'window' ? ' is-window' : ''}`}
        style={simW ? { width: simW, height: simH } : undefined}
      >
        {mode === 'float' && <FakeApp hubOpen={open} onToggle={() => setOpen((o) => !o)} />}
        {open && (
          <Hub
            key={`${scene}`}
            dir={dir} scene={scene} setScene={setScene} tab={tab} setTab={setTab}
            mode={mode} setMode={setMode} width={pw} height={ph}
            onClose={() => (mode === 'window' ? setMode('float') : setOpen(false))}
          />
        )}
      </div>
      {showBar && (
        <div className="vh-devbar" role="toolbar" aria-label="预览开关">
          <span>质感</span>
          <SegmentedControl size="sm" value={dir} onChange={setDir} items={[{ value: 'a', label: 'A 稳重' }, { value: 'b', label: 'B 玻璃' }]} />
          <span>场景</span>
          <SegmentedControl size="sm" value={scene} onChange={(s) => { setScene(s); setOpen(true); }} items={[
            { value: 'ready', label: '正常' }, { value: 'locked', label: '上锁' }, { value: 'empty', label: '空' }, { value: 'loading', label: '加载' },
          ]} />
          <span>窗口</span>
          <SegmentedControl size="sm" value={mode} onChange={setMode} items={[{ value: 'float', label: '浮层' }, { value: 'window', label: '独立窗口' }]} />
          <Button size="sm" variant="ghost" onClick={() => {
            const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
            document.documentElement.setAttribute('data-theme', next);
          }}>切换主题</Button>
        </div>
      )}
    </div>
  );
}

/** 浮层背后的假主界面：顶栏里只剩一个「保险箱」入口。 */
function FakeApp({ hubOpen, onToggle }: { hubOpen: boolean; onToggle: () => void }) {
  return (
    <div className="vh-app" aria-hidden={hubOpen}>
      <div className="vh-app__top">
        <span className="vh-app__brand">Cosyee</span>
        <span className="vh-app__spacer" />
        <button type="button" className={`vh-app__tool${hubOpen ? ' is-on' : ''}`} onClick={onToggle} title="保险箱">
          <Shield size={16} />
        </button>
        <button type="button" className="vh-app__tool" title="内置浏览器"><Icon name="globe" size={16} /></button>
        <button type="button" className="vh-app__tool" title="语音"><Icon name="mic" size={16} /></button>
        <button type="button" className="vh-app__tool" title="工具箱"><Icon name="toolbox" size={16} /></button>
      </div>
      <div className="vh-app__body">
        <div className="vh-app__side">{Array.from({ length: 9 }, (_, i) => <i key={i} style={{ width: `${50 + ((i * 37) % 40)}%` }} />)}</div>
        <div className="vh-app__main">{Array.from({ length: 12 }, (_, i) => <i key={i} style={{ width: `${40 + ((i * 29) % 55)}%` }} />)}</div>
      </div>
    </div>
  );
}

/* ───────────────────────── 面板 ───────────────────────── */

interface HubProps {
  dir: Dir;
  scene: Scene;
  setScene: (s: Scene) => void;
  tab: HubTab;
  setTab: (t: HubTab) => void;
  mode: 'float' | 'window';
  setMode: (m: 'float' | 'window') => void;
  width: number;
  height: number;
  onClose: () => void;
}

function Hub({ dir, scene, setScene, tab, setTab, mode, setMode, width, height, onClose }: HubProps) {
  const narrow = width < NARROW;
  const locked = scene === 'locked';
  const empty = scene === 'empty';
  const loading = scene === 'loading';

  const [collapsed, setCollapsed] = useState(q.get('list') === '0');
  const [drawer, setDrawer] = useState(false);
  const [settings, setSettings] = useState(q.get('settings') === '1');
  const [mailView, setMailView] = useState<MailView>(pick('mailview', ['inbox', 'digest', 'archive'] as const, 'inbox'));
  const [mailAcct, setMailAcct] = useState('all');
  const [mailCat, setMailCat] = useState<MailCat | 'all'>('all');
  const [sel, setSel] = useState<Record<HubTab, string | null>>({
    account: 'a-gh', note: 'n-wifi', otp: 'o-gh', sessions: 's-douyin', mail: 'm1',
  });
  const [digestSel, setDigestSel] = useState('d1');
  const [search, setSearch] = useState('');
  const [copied, setCopied] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const [readIds, setReadIds] = useState<Set<string>>(() => new Set());
  const [autoLock, setAutoLock] = useState<{ value: number; unit: Unit }>({ value: 15, unit: 'minute' });
  const [unlockedAt, setUnlockedAt] = useState(() => Date.now());

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => setSearch(''), [tab]);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(null), 1200);
    return () => clearTimeout(t);
  }, [copied]);
  useEffect(() => { if (!narrow) setDrawer(false); }, [narrow]);

  const lockMs = autoLock.value * (autoLock.unit === 'hour' ? 3_600_000 : 60_000);
  const lockLeft = Math.max(0, unlockedAt + lockMs - now);
  const lockLeftText = lockLeft >= 3_600_000 ? `${Math.ceil(lockLeft / 3_600_000)} 小时` : `${Math.ceil(lockLeft / 60_000)} 分钟`;

  const go = (t: HubTab, id: string) => {
    setTab(t);
    setSettings(false);
    if (t === 'mail') { setMailView('inbox'); setMailAcct('all'); setMailCat('all'); }
    setSel((s) => ({ ...s, [t]: id }));
  };
  const choose = (id: string) => {
    setSel((s) => ({ ...s, [tab]: id }));
    setSettings(false);
    if (tab === 'mail') setReadIds((r) => new Set(r).add(id));
    if (narrow) setDrawer(false);
  };
  const copy = (key: string) => setCopied(key);

  const listShown = narrow ? drawer : !collapsed;
  const toggleList = () => (narrow ? setDrawer((d) => !d) : setCollapsed((c) => !c));

  const primary: Record<HubTab, { icon: IconName; label: string }> = {
    account: { icon: 'plus', label: '新建账号' },
    note: { icon: 'plus', label: '新建备忘' },
    otp: { icon: 'plus', label: '添加动态码' },
    sessions: { icon: 'plus', label: '添加登录态' },
    mail: { icon: 'refresh', label: '收信' },
  };
  const unread = MAILS.filter((m) => m.unread && !readIds.has(m.id) && !m.archived).length;

  return (
    <section
      className={`vh vh--${dir}${mode === 'window' ? ' vh--window' : ''}${narrow ? ' is-narrow' : ''}`}
      style={{ width, height }}
      role="dialog"
      aria-label="保险箱"
    >
      <header className="vh-head">
        <div className="vh-head__start">
          {!locked && (
            <IconButton size="sm" aria-label={listShown ? '收起列表' : '展开列表'} onClick={toggleList}>
              <Icon name={listShown ? 'sidebar-collapse' : 'sidebar-expand'} size={16} />
            </IconButton>
          )}
          <span className="vh-head__title"><Shield size={16} /><span>保险箱</span></span>
        </div>
        {locked ? <span /> : (
          <SegmentedControl
            className="vh-tabs"
            size="md"
            value={tab}
            onChange={(t) => { setTab(t); setSettings(false); }}
            items={TABS.map((t) => ({
              value: t.value,
              label: t.value === 'mail' && unread > 0 && !empty ? <span className="vh-tabs__mail">{t.label}<i aria-label={`${unread} 封未读`} /></span> : t.label,
            }))}
          />
        )}
        <div className="vh-head__end">
          {!locked && (
            <>
              <IconButton size="sm" aria-label={primary[tab].label}><Icon name={primary[tab].icon} size={16} /></IconButton>
              <span className="vh-head__sep" />
              <IconButton size="sm" aria-label={mode === 'window' ? '停靠回主窗口' : '弹出为独立窗口'} onClick={() => setMode(mode === 'window' ? 'float' : 'window')}>
                <Icon name={mode === 'window' ? 'dock-in' : 'pop-out'} size={16} />
              </IconButton>
              <IconButton size="sm" aria-label={`立即上锁（${lockLeftText}后自动上锁）`} onClick={() => setScene('locked')}>
                <Icon name="lock" size={16} />
              </IconButton>
              <IconButton size="sm" aria-label="设置" aria-pressed={settings} className={settings ? 'is-on' : ''} onClick={() => setSettings((s) => !s)}>
                <Icon name="settings" size={16} />
              </IconButton>
            </>
          )}
          <IconButton size="sm" aria-label="关闭" onClick={onClose}><Icon name="close" size={16} /></IconButton>
        </div>
      </header>

      {locked ? (
        <LockScreen
          autoLock={autoLock}
          onUnlock={(al) => { setAutoLock(al); setUnlockedAt(Date.now()); setScene('ready'); }}
        />
      ) : (
        <div className={`vh-body${tab === 'mail' ? ' vh-body--mail' : ''}${listShown ? '' : ' is-collapsed'}`}>
          {narrow && drawer && <button type="button" className="vh-scrim" aria-label="收起列表" onClick={() => setDrawer(false)} />}
          <aside className={`vh-list${tab === 'mail' ? ' vh-list--mail' : ''}${narrow ? ' is-drawer' : ''}${listShown ? ' is-open' : ''}`} aria-hidden={!listShown}>
            {tab === 'mail' && (
              <MailRail
                view={mailView} setView={(v) => { setMailView(v); setSettings(false); }}
                acct={mailAcct} setAcct={setMailAcct} cat={mailCat} setCat={setMailCat}
                readIds={readIds} empty={empty} settings={settings} openSettings={() => { setSettings(true); if (narrow) setDrawer(false); }}
              />
            )}
            <ListPane
              tab={tab} sel={sel[tab]} onPick={choose} search={search} setSearch={setSearch}
              empty={empty} loading={loading} now={now} copied={copied} copy={copy}
              mailView={mailView} setMailView={setMailView} digestSel={digestSel}
              setDigest={(id) => { setDigestSel(id); setSettings(false); if (narrow) setDrawer(false); }}
              readIds={readIds} mailAcct={mailAcct} mailCat={mailCat}
            />
          </aside>
          <main className="vh-detail">
            {settings ? (
              <SettingsPane tab={tab} autoLock={autoLock} />
            ) : loading ? (
              <DetailSkeleton />
            ) : empty ? (
              <EmptyDetail tab={tab} />
            ) : (
              <DetailPane
                tab={tab} id={sel[tab]} now={now} copied={copied} copy={copy} go={go}
                mailView={mailView} digestSel={digestSel} mailAcct={mailAcct} mailCat={mailCat}
              />
            )}
          </main>
        </div>
      )}
    </section>
  );
}

/* ───────────────────────── 锁屏 ───────────────────────── */

function LockScreen({ autoLock, onUnlock }: { autoLock: { value: number; unit: Unit }; onUnlock: (a: { value: number; unit: Unit }) => void }) {
  const [pw, setPw] = useState('');
  const [bad, setBad] = useState(false);
  const [shake, setShake] = useState(0);
  const [num, setNum] = useState(String(autoLock.value));
  const [unit, setUnit] = useState<Unit>(autoLock.unit);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => inputRef.current?.focus(), []);

  const n = Number(num);
  const rangeOk = Number.isInteger(n) && n >= 1 && (unit === 'minute' ? n <= 1440 : n <= 24);

  const submit = () => {
    if (!rangeOk) return;
    if (pw !== '1234') {
      setBad(true);
      setShake((s) => s + 1);
      inputRef.current?.select();
      return;
    }
    onUnlock({ value: n, unit });
  };

  return (
    <div className="vh-lock">
      <form className="vh-lock__card" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <span className="vh-lock__badge"><Shield size={26} /></span>
        <h2 className="vh-lock__title">保险箱已上锁</h2>
        <p className="vh-lock__sub">输入主密码查看账号、备忘、动态码、登录态和邮件</p>
        <div key={shake} className={`vh-lock__row${shake ? ' is-shake' : ''}`}>
          <TextField
            ref={inputRef}
            type="password"
            placeholder="主密码"
            aria-label="主密码"
            value={pw}
            invalid={bad}
            onChange={(e) => { setPw(e.target.value); setBad(false); }}
            autoComplete="current-password"
          />
          <Button type="submit" variant="neutral" disabled={!pw || !rangeOk}>解锁</Button>
        </div>
        <p className={`vh-lock__err${bad ? ' is-on' : ''}`} role="alert">{bad ? '主密码不对，再试一次' : ' '}</p>
        <div className="vh-lock__auto">
          <label htmlFor="vh-autolock">自动上锁</label>
          <TextField
            id="vh-autolock"
            className="vh-lock__num"
            size="sm"
            inputMode="numeric"
            value={num}
            invalid={!rangeOk}
            onChange={(e) => setNum(e.target.value.replace(/[^\d]/g, '').slice(0, 4))}
            aria-describedby="vh-autolock-cap"
          />
          <Select<Unit>
            size="sm"
            className="vh-lock__unit"
            value={unit}
            onValueChange={setUnit}
            options={[{ value: 'minute', label: '分钟' }, { value: 'hour', label: '小时' }]}
          />
          <span>后</span>
        </div>
        <p id="vh-autolock-cap" className={`vh-lock__cap${rangeOk ? '' : ' is-bad'}`}>
          {rangeOk ? '输对主密码后保存，所有窗口一起生效' : '可设 1 分钟到 24 小时'}
        </p>
      </form>
    </div>
  );
}

/* ───────────────────────── 列表 ───────────────────────── */

interface ListProps {
  tab: HubTab;
  sel: string | null;
  onPick: (id: string) => void;
  search: string;
  setSearch: (s: string) => void;
  empty: boolean;
  loading: boolean;
  now: number;
  copied: string | null;
  copy: (k: string) => void;
  mailView: MailView;
  setMailView: (v: MailView) => void;
  digestSel: string;
  setDigest: (id: string) => void;
  readIds: Set<string>;
  mailAcct: string;
  mailCat: MailCat | 'all';
}

const PLACEHOLDER: Record<HubTab, string> = {
  account: '搜索网站、用户名、拼音首字母',
  note: '搜索标题和正文',
  otp: '搜索服务、账号',
  sessions: '搜索网站、账号',
  mail: '搜索发件人、主题',
};

function ListPane(p: ListProps) {
  const spotRef = useRef<HTMLDivElement>(null);
  const onMove = (e: PointerEvent) => {
    const el = spotRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    el.style.setProperty('--mx', `${e.clientX - r.left}px`);
    el.style.setProperty('--my', `${e.clientY - r.top + el.scrollTop}px`);
  };

  return (
    <div className="vh-list__inner">
      <div className="vh-list__tools">
        <TextField
          size="sm"
          prefix={<Icon name="search" size={14} />}
          placeholder={PLACEHOLDER[p.tab]}
          value={p.search}
          onChange={(e) => p.setSearch(e.target.value)}
          aria-label="搜索"
        />
        <Filters {...p} />
      </div>
      <div className="vh-list__scroll" ref={spotRef} onPointerMove={onMove}>
        {p.loading ? <ListSkeleton /> : p.empty ? <EmptyList tab={p.tab} /> : <Rows {...p} />}
      </div>
      <ListFoot {...p} />
    </div>
  );
}

function Filters(p: ListProps) {
  const [chip, setChip] = useState('全部');
  const [state, setState] = useState<'all' | 'ok' | 'bad' | 'off'>('all');
  if (p.tab === 'account' || p.tab === 'note') {
    const tags = p.tab === 'account' ? ['全部', '工作', '个人', '金融'] : ['全部', '工作', '家'];
    return (
      <div className="vh-chips" role="group" aria-label="标签">
        {tags.map((t) => <Chip key={t} size="sm" selected={chip === t} onClick={() => setChip(t)}>{t}</Chip>)}
      </div>
    );
  }
  if (p.tab === 'otp') {
    return (
      <div className="vh-chips" role="group" aria-label="分组">
        {['全部', '常用', '工作', '个人'].map((t) => <Chip key={t} size="sm" selected={chip === t} onClick={() => setChip(t)}>{t}</Chip>)}
      </div>
    );
  }
  if (p.tab === 'sessions') {
    const n = (f: (s: Session) => boolean) => (p.empty ? 0 : SESSIONS.filter(f).length);
    return (
      <SegmentedControl
        size="sm"
        className="vh-fill"
        value={state}
        onChange={setState}
        items={[
          { value: 'all', label: <span className="vh-seg-n">全部<em>{n(() => true)}</em></span> },
          { value: 'ok', label: <span className="vh-seg-n"><StatusDot tone="ok" />正常<em>{n((s) => s.state === 'ok')}</em></span> },
          { value: 'bad', label: <span className="vh-seg-n"><StatusDot tone="warn" />需处理<em>{n((s) => s.state === 'risk' || s.state === 'out')}</em></span> },
          { value: 'off', label: <span className="vh-seg-n">停用<em>{n((s) => s.state === 'off')}</em></span> },
        ]}
      />
    );
  }
  return null;
}

/* ───────────────────────── 邮件：左侧邮箱栏 ───────────────────────── */

const MAIL_CATS: { value: MailCat | 'all'; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'important', label: '重要' },
  { value: 'code', label: '验证码' },
  { value: 'bill', label: '账单' },
  { value: 'sub', label: '订阅' },
];

function inMailView(m: MailMsg, view: MailView, acct: string, cat: MailCat | 'all') {
  if (acct !== 'all' && m.acct !== acct) return false;
  if (view === 'archive') return !!m.archived;
  if (m.archived) return false;
  return cat === 'all' || m.cat === cat;
}

interface RailProps {
  view: MailView;
  setView: (v: MailView) => void;
  acct: string;
  setAcct: (a: string) => void;
  cat: MailCat | 'all';
  setCat: (c: MailCat | 'all') => void;
  readIds: Set<string>;
  empty: boolean;
  settings: boolean;
  openSettings: () => void;
}

function RailItem({ on, onClick, icon, lead, label, count, strong, warn }: {
  on: boolean; onClick: () => void; icon?: IconName; lead?: ReactNode; label: string; count?: number; strong?: boolean; warn?: boolean;
}) {
  return (
    <button type="button" className={`vh-rail__item${on ? ' is-on' : ''}`} aria-current={on ? 'true' : undefined} onClick={onClick}>
      {icon ? <Icon name={icon} size={14} /> : lead}
      <span className="vh-ellip">{label}</span>
      {warn && <StatusDot tone="warn" aria-label="连不上" />}
      {count ? <em className={strong ? 'is-strong' : ''}>{count}</em> : null}
    </button>
  );
}

function MailRail(p: RailProps) {
  const live = p.empty ? [] : MAILS.filter((m) => !m.archived);
  const isUnread = (m: MailMsg) => m.unread && !p.readIds.has(m.id);
  const scoped = live.filter((m) => p.acct === 'all' || m.acct === p.acct);
  const onView = (v: MailView) => !p.settings && p.view === v;
  return (
    <nav className="vh-rail" aria-label="邮箱">
      <div className="vh-rail__scroll">
        <div className="vh-rail__group">
          <RailItem icon="inbox" label="收件箱" on={onView('inbox')} onClick={() => p.setView('inbox')} count={live.filter(isUnread).length} strong />
          <RailItem icon="wand" label="整理" on={onView('digest')} onClick={() => p.setView('digest')} count={p.empty ? 0 : DIGESTS.length} />
          <RailItem icon="download" label="归档" on={onView('archive')} onClick={() => p.setView('archive')} />
        </div>
        {p.view === 'inbox' && !p.settings && (
          <div className="vh-rail__group" role="group" aria-label="分类">
            <h3 className="vh-rail__cap">分类</h3>
            {MAIL_CATS.map((c) => (
              <RailItem
                key={c.value}
                label={c.label}
                lead={<i className={`vh-rail__cat vh-rail__cat--${c.value}`} />}
                on={p.cat === c.value}
                onClick={() => p.setCat(c.value)}
                count={c.value === 'all' ? undefined : scoped.filter((m) => m.cat === c.value).length}
              />
            ))}
          </div>
        )}
        {p.view !== 'digest' && !p.settings && (
          <div className="vh-rail__group" role="group" aria-label="邮箱">
            <h3 className="vh-rail__cap">邮箱</h3>
            <RailItem icon="mail" label="所有邮箱" on={p.acct === 'all'} onClick={() => p.setAcct('all')} />
            {(p.empty ? [] : MAIL_ACCOUNTS).map((a) => (
              <RailItem
                key={a.id}
                label={a.label}
                lead={<span className="vh-acct-dot" style={{ '--hue': a.hue } as CSSProperties} />}
                on={p.acct === a.id}
                onClick={() => p.setAcct(a.id)}
                warn={a.state === 'error'}
                count={live.filter((m) => m.acct === a.id && isUnread(m)).length}
              />
            ))}
          </div>
        )}
      </div>
      <div className="vh-rail__foot">
        <RailItem icon="settings" label="管理邮箱" on={p.settings} onClick={p.openSettings} />
      </div>
    </nav>
  );
}

function Rows(p: ListProps) {
  const s = p.search.trim().toLowerCase();
  const hit = (...xs: string[]) => !s || xs.some((x) => x.toLowerCase().includes(s));

  if (p.tab === 'account') {
    return (
      <ul className="vh-rows" role="listbox" aria-label="账号">
        {ACCOUNTS.filter((a) => hit(a.title, a.user, a.url)).map((a) => (
          <li key={a.id} role="option" aria-selected={p.sel === a.id} className={`vh-row${p.sel === a.id ? ' is-sel' : ''}`} onClick={() => p.onPick(a.id)}>
            <Tile text={a.title} hue={a.hue} />
            <span className="vh-row__main">
              <span className="vh-row__title">{a.title}{a.otpId && <Icon name="twofa" size={12} />}</span>
              <span className="vh-row__sub">{a.user}</span>
            </span>
            <span className="vh-row__end">
              <button type="button" className="vh-mini" aria-label={`复制 ${a.title} 的密码`} onClick={(e) => { e.stopPropagation(); p.copy(`pw-${a.id}`); }}>
                <Icon name={p.copied === `pw-${a.id}` ? 'check' : 'key'} size={14} />
              </button>
            </span>
          </li>
        ))}
      </ul>
    );
  }
  if (p.tab === 'note') {
    return (
      <ul className="vh-rows" role="listbox" aria-label="备忘">
        {NOTES.filter((n) => hit(n.title, n.body)).map((n) => (
          <li key={n.id} role="option" aria-selected={p.sel === n.id} className={`vh-row vh-row--note${p.sel === n.id ? ' is-sel' : ''}`} onClick={() => p.onPick(n.id)}>
            <span className="vh-row__main">
              <span className="vh-row__title">{n.title}<time>{ago(n.updated, p.now)}</time></span>
              <span className="vh-row__sub vh-row__sub--2">{n.body.replace(/\s+/g, ' ')}</span>
            </span>
          </li>
        ))}
      </ul>
    );
  }
  if (p.tab === 'otp') {
    const left = 30 - (Math.floor(p.now / 1000) % 30);
    return (
      <ul className="vh-rows" role="listbox" aria-label="动态码">
        {OTPS.filter((o) => hit(o.issuer, o.account)).map((o) => {
          const done = p.copied === `otp-${o.id}`;
          return (
            <li
              key={o.id} role="option" aria-selected={p.sel === o.id}
              className={`vh-row vh-row--otp${p.sel === o.id ? ' is-sel' : ''}${done ? ' is-copied' : ''}`}
              onClick={() => p.copy(`otp-${o.id}`)}
              title="点击复制动态码"
            >
              <Tile text={o.issuer} hue={o.hue} />
              <span className="vh-row__main">
                <span className="vh-row__title">{o.issuer}</span>
                <span className="vh-row__sub">{o.account}</span>
              </span>
              <span className="vh-otp" aria-live="polite">
                {done ? <span className="vh-otp__done"><Icon name="check" size={13} />已复制</span> : <span className={`vh-otp__code${left <= 5 ? ' is-warn' : ''}`}>{fmtCode(otpCode(o.seed, p.now))}</span>}
                <Ring left={left} size={16} />
              </span>
              <button type="button" className="vh-mini vh-mini--go" aria-label={`查看 ${o.issuer} 详情`} onClick={(e) => { e.stopPropagation(); p.onPick(o.id); }}>
                <Icon name="chevron-right" size={14} />
              </button>
            </li>
          );
        })}
      </ul>
    );
  }
  if (p.tab === 'sessions') {
    const groups: { name: string; items: Session[] }[] = [
      { name: '社交站点', items: SESSIONS.filter((x) => x.source === '社交') },
      { name: '我的账号', items: SESSIONS.filter((x) => x.source !== '社交') },
    ];
    return (
      <div className="vh-groups">
        {groups.map((g) => (
          <div key={g.name}>
            <div className="vh-group">{g.name}</div>
            <ul className="vh-rows" role="listbox" aria-label={g.name}>
              {g.items.filter((x) => hit(x.site, x.account)).map((x) => (
                <li key={x.id} role="option" aria-selected={p.sel === x.id} className={`vh-row${p.sel === x.id ? ' is-sel' : ''}${x.state === 'off' ? ' is-off' : ''}`} onClick={() => p.onPick(x.id)}>
                  <Tile text={x.site} hue={x.hue} />
                  <span className="vh-row__main">
                    <span className="vh-row__title">{x.site}</span>
                    <span className="vh-row__sub">
                      <StatusDot tone={STATE_TONE[x.state]} className={x.state === 'risk' ? 'vh-breathe' : ''} />
                      {x.state === 'ok' ? `${until(x.nextDue!, p.now)}续期` : x.error ?? STATE_TEXT[x.state]}
                    </span>
                  </span>
                  <span className={`vh-row__meta${x.expires && x.expires - p.now < 86_400_000 ? ' is-warn' : ''}`}>
                    {x.expires ? until(x.expires, p.now).replace('后', '') : '—'}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    );
  }
  // mail
  if (p.mailView === 'digest') {
    return (
      <ul className="vh-rows" role="listbox" aria-label="整理">
        {DIGESTS.map((d) => (
          <li key={d.id} role="option" aria-selected={p.digestSel === d.id} className={`vh-row vh-row--note${p.digestSel === d.id ? ' is-sel' : ''}`} onClick={() => p.setDigest(d.id)}>
            <span className="vh-row__main">
              <span className="vh-row__title">{d.title}<time>{clock(d.at, p.now)}</time></span>
              <span className="vh-row__sub">{d.count} 封 · {d.groups.map((g) => g.name).join(' / ')}</span>
            </span>
          </li>
        ))}
      </ul>
    );
  }
  const list = MAILS.filter((m) => inMailView(m, p.mailView, p.mailAcct, p.mailCat) && hit(m.from, m.subject));
  if (!list.length) return <p className="vh-none">这里没有邮件</p>;
  return (
    <ul className="vh-rows vh-rows--mail" role="listbox" aria-label="邮件">
      {list.map((m) => {
        const acct = MAIL_ACCOUNTS.find((a) => a.id === m.acct)!;
        const unread = m.unread && !p.readIds.has(m.id);
        return (
          <li key={m.id} role="option" aria-selected={p.sel === m.id} className={`vh-row vh-row--mail${p.sel === m.id ? ' is-sel' : ''}${unread ? ' is-unread' : ''}`} onClick={() => p.onPick(m.id)}>
            <span className="vh-mailbar" style={{ '--hue': acct.hue } as CSSProperties} aria-label={acct.label} />
            <span className="vh-row__main">
              <span className="vh-row__title">
                {unread && <i className="vh-unread" aria-label="未读" />}
                <span className="vh-ellip">{m.from}</span>
                {m.attach && <Icon name="paperclip" size={12} />}
                <time>{clock(m.at, p.now)}</time>
              </span>
              <span className="vh-row__subject">{m.subject}</span>
              <span className="vh-row__sub">
                {m.code && <span className="vh-code-chip">{m.code}</span>}
                {m.snippet}
              </span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function ListFoot(p: ListProps) {
  if (p.loading) return <div className="vh-list__foot"><span className="vh-sk vh-sk--text" style={{ width: 120 }} /></div>;
  const n = p.empty ? 0 : { account: ACCOUNTS.length, note: NOTES.length, otp: OTPS.length, sessions: SESSIONS.length, mail: MAILS.length }[p.tab];
  const text: Record<HubTab, string> = {
    account: `${n} 个账号 · 已同步 GitHub 私有仓库`,
    note: `${n} 条备忘 · 已同步`,
    otp: `${n} 个动态码 · 已同步`,
    sessions: `${n} 个站点 · 后台每小时检查`,
    mail: `${MAIL_ACCOUNTS.length} 个邮箱 · 2 分钟前收信`,
  };
  return (
    <div className="vh-list__foot">
      <StatusDot tone={p.tab === 'mail' ? 'warn' : 'ok'} />
      <span>{p.empty ? '还没有内容' : text[p.tab]}</span>
    </div>
  );
}

function ListSkeleton() {
  return (
    <ul className="vh-rows" aria-busy="true" aria-label="加载中">
      {Array.from({ length: 8 }, (_, i) => (
        <li key={i} className="vh-row vh-row--sk">
          <span className="vh-sk vh-sk--tile" />
          <span className="vh-row__main">
            <span className="vh-sk vh-sk--text" style={{ width: `${48 + ((i * 17) % 30)}%` }} />
            <span className="vh-sk vh-sk--text vh-sk--sm" style={{ width: `${30 + ((i * 23) % 35)}%` }} />
          </span>
        </li>
      ))}
    </ul>
  );
}

const EMPTY: Record<HubTab, { icon: IconName; title: string; text: string; action: string }> = {
  account: { icon: 'key', title: '还没有账号', text: '保存网站的用户名和密码，填表时一键取用', action: '新建账号' },
  note: { icon: 'note', title: '还没有备忘', text: 'Wi-Fi 密码、恢复码、证件号都可以记在这里', action: '新建备忘' },
  otp: { icon: 'twofa', title: '还没有动态码', text: '扫码或粘贴 otpauth 链接添加两步验证', action: '添加动态码' },
  sessions: { icon: 'globe', title: '还没有登录态', text: '添加网站后会在后台定时检查和续期', action: '添加登录态' },
  mail: { icon: 'mail', title: '还没有邮箱', text: '添加 Gmail、QQ、163、Outlook 或自定义 IMAP', action: '添加邮箱' },
};

function EmptyList({ tab }: { tab: HubTab }) {
  const e = EMPTY[tab];
  return (
    <div className="vh-empty">
      <span className="vh-empty__icon"><Icon name={e.icon} size={20} /></span>
      <strong>{e.title}</strong>
      <p>{e.text}</p>
      <Button size="sm" variant="neutral"><Icon name="plus" size={14} />{e.action}</Button>
    </div>
  );
}

/* ───────────────────────── 详情 ───────────────────────── */

interface DetailProps {
  tab: HubTab;
  id: string | null;
  now: number;
  copied: string | null;
  copy: (k: string) => void;
  go: (t: HubTab, id: string) => void;
  mailView: MailView;
  digestSel: string;
  mailAcct: string;
  mailCat: MailCat | 'all';
}

function DetailPane(p: DetailProps) {
  if (p.tab === 'account') return <AccountDetail a={ACCOUNTS.find((x) => x.id === p.id) ?? ACCOUNTS[0]} {...p} />;
  if (p.tab === 'note') return <NoteDetail {...p} />;
  if (p.tab === 'otp') return <OtpDetail {...p} />;
  if (p.tab === 'sessions') return <SessionDetail s={SESSIONS.find((x) => x.id === p.id) ?? SESSIONS[0]} {...p} />;
  if (p.mailView === 'digest') return <DigestDetail {...p} />;
  const pool = MAILS.filter((m) => inMailView(m, p.mailView, p.mailAcct, p.mailCat));
  const m = pool.find((x) => x.id === p.id) ?? pool[0];
  if (!m) return <p className="vh-none vh-none--detail">这里没有邮件</p>;
  return <MailDetail m={m} {...p} />;
}

function DetailHead({ tile, title, sub, actions }: { tile?: ReactNode; title: ReactNode; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="vh-dhead">
      {tile}
      <div className="vh-dhead__text">
        <h2>{title}</h2>
        {sub && <p>{sub}</p>}
      </div>
      {actions && <div className="vh-dhead__actions">{actions}</div>}
    </div>
  );
}

function Field({ label, children, wide, actions }: { label: string; children: ReactNode; wide?: boolean; actions?: ReactNode }) {
  return (
    <div className={`vh-field${wide ? ' is-wide' : ''}`}>
      <span className="vh-field__label">{label}</span>
      <span className="vh-field__value">{children}</span>
      {actions && <span className="vh-field__actions">{actions}</span>}
    </div>
  );
}

function CopyBtn({ k, p, label = '复制' }: { k: string; p: Pick<DetailProps, 'copied' | 'copy'>; label?: string }) {
  const done = p.copied === k;
  return (
    <button type="button" className={`vh-mini${done ? ' is-done' : ''}`} aria-label={done ? '已复制' : label} title={done ? '已复制' : label} onClick={() => p.copy(k)}>
      <Icon name={done ? 'check' : 'copy'} size={14} />
    </button>
  );
}

function AccountDetail({ a, ...p }: DetailProps & { a: Account }) {
  const [reveal, setReveal] = useState(false);
  const otp = OTPS.find((o) => o.id === a.otpId);
  const left = 30 - (Math.floor(p.now / 1000) % 30);
  const sess = SESSIONS.find((s) => s.url.includes(a.url.split('.').slice(-2, -1)[0] ?? '§'));
  return (
    <div className="vh-dscroll">
      <DetailHead
        tile={<Tile text={a.title} hue={a.hue} size="lg" />}
        title={a.title}
        sub={<><span>{a.url}</span><span>·</span><span>{a.tag}</span><span>·</span><span>{ago(a.updated, p.now)}更新</span></>}
        actions={<>
          <Button size="sm" variant="neutral"><Icon name="open-external" size={14} />打开网站</Button>
          <Button size="sm" variant="ghost"><Icon name="pencil" size={14} />编辑</Button>
          <IconButton size="sm" aria-label="更多"><Icon name="more" size={16} /></IconButton>
        </>}
      />
      <div className="vh-fields">
        <Field label="用户名" actions={<CopyBtn k={`u-${a.id}`} p={p} label="复制用户名" />}>{a.user}</Field>
        <Field label="密码" actions={<>
          <button type="button" className="vh-mini" aria-label={reveal ? '隐藏密码' : '显示密码'} onClick={() => setReveal((r) => !r)}><Icon name={reveal ? 'eye-off' : 'eye'} size={14} /></button>
          <CopyBtn k={`pw-${a.id}`} p={p} label="复制密码（30 秒后清空剪贴板）" />
        </>}>
          <span className="vh-mono">{reveal ? a.password : '••••••••••'}</span>
        </Field>
        <Field label="网址" actions={<button type="button" className="vh-mini" aria-label="打开网址"><Icon name="open-external" size={14} /></button>}>
          <a className="vh-link" href={`https://${a.url}`} onClick={(e) => e.preventDefault()}>https://{a.url}</a>
        </Field>
        {otp ? (
          <Field label="动态码" actions={<CopyBtn k={`otp-${otp.id}`} p={p} label="复制动态码" />}>
            <span className="vh-inline-otp">
              <span className="vh-mono vh-inline-otp__code">{fmtCode(otpCode(otp.seed, p.now))}</span>
              <Ring left={left} size={16} />
              <button type="button" className="vh-link vh-link--btn" onClick={() => p.go('otp', otp.id)}>查看</button>
            </span>
          </Field>
        ) : (
          <Field label="动态码"><button type="button" className="vh-link vh-link--btn vh-dim">＋ 关联两步验证</button></Field>
        )}
        {a.note && <Field label="备注" wide>{a.note}</Field>}
        {a.recovery && <Field label="恢复码">{a.recovery}</Field>}
        <Field label="使用次数">本月 18 次 · 上次 2 小时前</Field>
      </div>
      {(sess || a.mailId) && (
        <div className="vh-section">
          <h3>关联</h3>
          <div className="vh-links">
            {sess && (
              <button type="button" className="vh-linkrow" onClick={() => p.go('sessions', sess.id)}>
                <StatusDot tone={STATE_TONE[sess.state]} />
                <span>登录态 · {sess.site}</span>
                <em>{STATE_TEXT[sess.state]}</em>
                <Icon name="chevron-right" size={14} />
              </button>
            )}
            {a.mailId && (
              <button type="button" className="vh-linkrow" onClick={() => p.go('mail', 'm1')}>
                <Icon name="mail" size={14} />
                <span>邮箱 · {MAIL_ACCOUNTS.find((m) => m.id === a.mailId)?.address}</span>
                <em>1 封未读</em>
                <Icon name="chevron-right" size={14} />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function NoteDetail(p: DetailProps) {
  const n = NOTES.find((x) => x.id === p.id) ?? NOTES[0];
  return (
    <div className="vh-dscroll">
      <DetailHead
        title={n.title}
        sub={<><span>{n.tag}</span><span>·</span><span>{ago(n.updated, p.now)}更新</span></>}
        actions={<>
          <Button size="sm" variant="neutral" onClick={() => p.copy(`note-${n.id}`)}>
            <Icon name={p.copied === `note-${n.id}` ? 'check' : 'copy'} size={14} />{p.copied === `note-${n.id}` ? '已复制' : '复制全文'}
          </Button>
          <Button size="sm" variant="ghost"><Icon name="pencil" size={14} />编辑</Button>
          <IconButton size="sm" aria-label="更多"><Icon name="more" size={16} /></IconButton>
        </>}
      />
      <div className="vh-notebody">{n.body}</div>
    </div>
  );
}

function OtpDetail(p: DetailProps) {
  const o = OTPS.find((x) => x.id === p.id) ?? OTPS[0];
  const left = 30 - (Math.floor(p.now / 1000) % 30);
  const code = otpCode(o.seed, p.now);
  const next = otpCode(o.seed, p.now + 30_000);
  const acct = ACCOUNTS.find((a) => a.id === o.accountId);
  const mail = MAIL_ACCOUNTS.find((m) => m.id === o.mailId);
  const done = p.copied === `otp-${o.id}`;
  return (
    <div className="vh-dscroll">
      <DetailHead
        tile={<Tile text={o.issuer} hue={o.hue} size="lg" />}
        title={o.issuer}
        sub={<span>{o.account}</span>}
        actions={<>
          <Button size="sm" variant="ghost"><Icon name="pencil" size={14} />编辑</Button>
          <IconButton size="sm" aria-label="更多"><Icon name="more" size={16} /></IconButton>
        </>}
      />
      <div className="vh-otphero">
        <button type="button" className={`vh-otphero__main${done ? ' is-copied' : ''}`} onClick={() => p.copy(`otp-${o.id}`)} aria-label="复制动态码">
          <span className={`vh-otphero__code${left <= 5 ? ' is-warn' : ''}`}>{fmtCode(code)}</span>
          <span className="vh-otphero__ring">
            <Ring left={left} size={52} />
            <b>{left}</b>
          </span>
          <span className="vh-otphero__hint">{done ? <><Icon name="check" size={13} />已复制</> : <>点击复制 · 下一个 <span className="vh-mono">{fmtCode(next)}</span></>}</span>
        </button>
        <div className="vh-otphero__side">
          <h3>关联</h3>
          {acct ? (
            <button type="button" className="vh-linkrow" onClick={() => p.go('account', acct.id)}>
              <Icon name="key" size={14} /><span>账号 · {acct.title}</span><em>{acct.user}</em><Icon name="chevron-right" size={14} />
            </button>
          ) : <button type="button" className="vh-linkrow vh-dim"><Icon name="plus" size={14} /><span>关联账号</span></button>}
          {mail ? (
            <button type="button" className="vh-linkrow" onClick={() => p.go('mail', 'm1')}>
              <Icon name="mail" size={14} /><span>邮箱 · {mail.label}</span><em>{mail.address}</em><Icon name="chevron-right" size={14} />
            </button>
          ) : <button type="button" className="vh-linkrow vh-dim"><Icon name="plus" size={14} /><span>关联邮箱</span></button>}
        </div>
      </div>
      <div className="vh-fields">
        <Field label="服务">{o.issuer}</Field>
        <Field label="账号" actions={<CopyBtn k={`oa-${o.id}`} p={p} label="复制账号" />}>{o.account}</Field>
        <Field label="参数">SHA1 · 6 位 · 每 30 秒</Field>
        <Field label="添加于">{ago(o.added, p.now)}</Field>
        <Field label="标签" wide><span className="vh-tags"><Chip size="sm">工作</Chip><Chip size="sm">常用</Chip></span></Field>
      </div>
    </div>
  );
}

function SessionDetail({ s, ...p }: DetailProps & { s: Session }) {
  const expLeft = s.expires ? s.expires - p.now : 0;
  const expPct = s.expires ? Math.min(1, expLeft / (180 * 86_400_000)) : 0;
  return (
    <div className="vh-dscroll">
      <DetailHead
        tile={<Tile text={s.site} hue={s.hue} size="lg" />}
        title={s.site}
        sub={<><StatusDot tone={STATE_TONE[s.state]} className={s.state === 'risk' ? 'vh-breathe' : ''} /><span>{STATE_TEXT[s.state]}</span><span>·</span><span>{s.url}</span></>}
        actions={<>
          <Button size="sm" variant="neutral">{s.state === 'ok' ? <><Icon name="refresh" size={14} />立即续期</> : <><Icon name="globe" size={14} />一键登录</>}</Button>
          <Button size="sm" variant="ghost"><Icon name="open-external" size={14} />打开浏览器</Button>
          <IconButton size="sm" aria-label="更多（暂停 / 删除）"><Icon name="more" size={16} /></IconButton>
        </>}
      />
      {s.error && (
        <p className="vh-note-line"><StatusDot tone={STATE_TONE[s.state]} />{s.error}</p>
      )}
      <div className="vh-stats">
        <div className="vh-stat">
          <span className="vh-stat__label">登录剩余</span>
          <b className={expLeft && expLeft < 86_400_000 ? 'is-warn' : ''}>{s.expires ? until(s.expires, p.now).replace('后', '') : '—'}</b>
          <span className="vh-bar"><i style={{ width: `${expPct * 100}%` }} /></span>
        </div>
        <div className="vh-stat">
          <span className="vh-stat__label">下次续期</span>
          <b>{s.nextDue ? until(s.nextDue, p.now) : '—'}</b>
          <span className="vh-stat__sub">每 {s.interval} 小时</span>
        </div>
        <div className="vh-stat">
          <span className="vh-stat__label">上次检查</span>
          <b>{ago(s.lastCheck, p.now)}</b>
          <span className="vh-stat__sub">{s.runs[0]?.ok ? '成功' : '失败'}</span>
        </div>
      </div>
      <div className="vh-fields">
        <Field label="账号">{s.account}</Field>
        <Field label="浏览器配置">{s.profile}</Field>
        <Field label="登录凭据" actions={<button type="button" className="vh-link vh-link--btn">更换</button>}>
          {s.source === '邮箱' ? '保险箱 · Google（含动态码）' : '未关联，登录时手动输入'}
        </Field>
        <Field label="来源">{s.source}</Field>
      </div>
      <div className="vh-section">
        <h3>登录 cookie <span className="vh-dim">按 {s.cookies[0]?.name ?? '—'} 判断 · 自动识别</span></h3>
        {s.cookies.length ? (
          <table className="vh-table">
            <tbody>
              {s.cookies.map((c) => (
                <tr key={c.name}>
                  <td className="vh-mono">{c.name}</td>
                  <td className="vh-dim">{c.domain}</td>
                  <td className="vh-num">{until(c.expires, p.now)}过期</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <p className="vh-dim">登录后自动识别</p>}
      </div>
      <div className="vh-section">
        <h3>续期记录</h3>
        <ul className="vh-runs">
          {s.runs.map((r) => (
            <li key={r.at}><StatusDot tone={r.ok ? 'ok' : 'warn'} /><span>{r.text}</span><time>{ago(r.at, p.now)}</time></li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function MailDetail({ m, ...p }: DetailProps & { m: MailMsg }) {
  const acct = MAIL_ACCOUNTS.find((a) => a.id === m.acct)!;
  return (
    <div className="vh-dscroll vh-dscroll--mail">
      <div className="vh-mailhead">
        <h2>{m.subject}</h2>
        <div className="vh-mailmeta">
          <Tile text={m.from} hue={(m.from.charCodeAt(0) * 37) % 360} size="sm" />
          <span className="vh-mailmeta__from"><b>{m.from}</b><span className="vh-dim">{m.addr}</span></span>
          <span className="vh-mailmeta__to"><span className="vh-acct-dot" style={{ '--hue': acct.hue } as CSSProperties} />{acct.address}</span>
          <time className="vh-dim">{new Date(m.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</time>
          <span className="vh-mailmeta__actions">
            <IconButton size="sm" aria-label={m.archived ? '移回收件箱' : '归档'}><Icon name={m.archived ? 'restore' : 'inbox'} size={15} /></IconButton>
            <IconButton size="sm" aria-label="标为未读"><Icon name="mail" size={15} /></IconButton>
            <IconButton size="sm" aria-label="在网页邮箱打开"><Icon name="open-external" size={15} /></IconButton>
          </span>
        </div>
      </div>
      {m.code && (
        <div className="vh-mailcode">
          <span className="vh-dim">验证码</span>
          <b className="vh-mono">{m.code}</b>
          <Button size="sm" variant="neutral" onClick={() => p.copy(`mc-${m.id}`)}>
            <Icon name={p.copied === `mc-${m.id}` ? 'check' : 'copy'} size={14} />{p.copied === `mc-${m.id}` ? '已复制' : '复制'}
          </Button>
        </div>
      )}
      <div className="vh-mailbody">{m.body}</div>
      {m.attach && (
        <div className="vh-attach">
          {m.attach.map((f) => (
            <button key={f.name} type="button" className="vh-file">
              <Icon name="file" size={16} />
              <span><b>{f.name}</b><em>{f.size}</em></span>
              <Icon name="download" size={14} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function DigestDetail(p: DetailProps) {
  const d = DIGESTS.find((x) => x.id === p.digestSel) ?? DIGESTS[0];
  return (
    <div className="vh-dscroll">
      <DetailHead
        title={d.title}
        sub={<><span>{d.count} 封邮件</span><span>·</span><span>{clock(d.at, p.now)} 生成</span></>}
        actions={<Button size="sm" variant="ghost"><Icon name="refresh" size={14} />重新整理</Button>}
      />
      {d.groups.map((g) => (
        <div key={g.name} className="vh-section">
          <h3>{g.name}</h3>
          <ul className="vh-digest">
            {g.items.map((it) => (
              <li key={it.text}>
                {it.msgId ? (
                  <button type="button" className="vh-linkrow" onClick={() => p.go('mail', it.msgId!)}>
                    <span>{it.text}</span><Icon name="chevron-right" size={14} />
                  </button>
                ) : <span className="vh-linkrow is-static"><span>{it.text}</span></span>}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

function EmptyDetail({ tab }: { tab: HubTab }) {
  return (
    <div className="vh-dempty">
      <span className="vh-empty__icon"><Icon name={EMPTY[tab].icon} size={22} /></span>
      <p>新建后在这里查看详情</p>
    </div>
  );
}

function DetailSkeleton() {
  return (
    <div className="vh-dscroll" aria-busy="true">
      <div className="vh-dhead">
        <span className="vh-sk vh-sk--tile-lg" />
        <div className="vh-dhead__text">
          <span className="vh-sk vh-sk--text" style={{ width: 180, height: 18 }} />
          <span className="vh-sk vh-sk--text vh-sk--sm" style={{ width: 240 }} />
        </div>
      </div>
      <div className="vh-fields">
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className="vh-field">
            <span className="vh-sk vh-sk--text vh-sk--sm" style={{ width: 48 }} />
            <span className="vh-sk vh-sk--text" style={{ width: `${40 + ((i * 19) % 45)}%` }} />
          </div>
        ))}
      </div>
    </div>
  );
}

/* ───────────────────────── 设置 ───────────────────────── */

function SettingsPane({ tab, autoLock }: { tab: HubTab; autoLock: { value: number; unit: Unit } }) {
  const lockText = `${autoLock.value} ${autoLock.unit === 'hour' ? '小时' : '分钟'}`;
  if (tab === 'mail') {
    return (
      <div className="vh-dscroll">
        <DetailHead title="邮件设置" sub="邮箱账号、收信和 AI 整理" actions={<Button size="sm" variant="neutral"><Icon name="plus" size={14} />添加邮箱</Button>} />
        <div className="vh-section">
          <h3>邮箱</h3>
          <div className="vh-links">
            {MAIL_ACCOUNTS.map((a) => (
              <button key={a.id} type="button" className="vh-linkrow">
                <span className="vh-acct-dot" style={{ '--hue': a.hue } as CSSProperties} />
                <span>{a.label} · {a.address}</span>
                <em>{a.state === 'error' ? <><StatusDot tone="warn" />连不上，重新登录</> : `${ago(a.synced)}收信`}</em>
                <Icon name="chevron-right" size={14} />
              </button>
            ))}
          </div>
        </div>
        <div className="vh-section">
          <h3>收信与整理</h3>
          <SetRow label="收信间隔" value="每 5 分钟" />
          <SetRow label="远程图片" value="只对已信任的发件人显示" />
          <SetRow label="AI 整理" value="每天 12:00、18:00" />
        </div>
      </div>
    );
  }
  if (tab === 'sessions') {
    return (
      <div className="vh-dscroll">
        <DetailHead title="登录态设置" sub="后台检查与续期" />
        <div className="vh-section">
          <SetRow label="默认续期间隔" value="每 24 小时" />
          <SetRow label="遇到验证码" value="暂停 6 小时后重试" />
          <SetRow label="浏览器配置" value="default、work" />
        </div>
      </div>
    );
  }
  return (
    <div className="vh-dscroll">
      <DetailHead title="保险箱设置" sub="主密码、同步与 AI 整理" />
      <div className="vh-section">
        <h3>安全</h3>
        <SetRow label="主密码" value="已设置" action="修改" />
        <SetRow label="自动上锁" value={`解锁后 ${lockText}`} hint="在锁屏页修改" />
      </div>
      <div className="vh-section">
        <h3>同步</h3>
        <SetRow label="GitHub 私有仓库" value="dane-dev/vault-sync · 2 分钟前" action="立即同步" />
        <SetRow label="Chrome 扩展" value="已配对 1 台" action="管理" />
      </div>
      <div className="vh-section">
        <h3>AI</h3>
        <SetRow label="整理与搜索模型" value="跟随主会话" action="更换" />
      </div>
    </div>
  );
}

function SetRow({ label, value, action, hint }: { label: string; value: string; action?: string; hint?: string }) {
  return (
    <div className="vh-setrow">
      <span className="vh-setrow__label">{label}</span>
      <span className="vh-setrow__value">{value}{hint && <em>{hint}</em>}</span>
      {action && <Button size="sm" variant="ghost">{action}</Button>}
    </div>
  );
}
