// 标题栏「服务器切换下拉」初稿 v2（方向 A：功能内容在行下展开；只做稿，不接正式组件）：
// http://127.0.0.1:5273/?dev=server-menu-draft&theme=dark|light
// 规则：选中的机器用工具箱，其他机器用行尾图标；选中行不放图标；本机行没有「远程连接」「发文件」。
// v2：默认只列在线机器；行首用连接方式标记（直连 / 中继 / 本机）替代状态点；行尾图标统一为 12×12 方形外廓的一套。
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../ui/icons/Icon';
import { Button, StatusDot, TextField } from '../ui/kit';
import { ICON_SETS } from './server-menu-icons-data';
import './server-menu-draft.css';

/* ---------- 图标：16 网格、1.5 描边、内容统一落在 2–14 的 12×12 方框里 ---------- */

type Glyph = 'remote' | 'android' | 'send' | 'more' | 'direct' | 'relay' | 'local' | 'web';

// v4：行尾四个功能图标改用 Phosphor Regular（MIT），其余仍是自绘
const PH: Partial<Record<Glyph, string>> = { remote: 'monitor', android: 'android-logo', send: 'paper-plane-tilt', more: 'dots-three' };

function G({ name, size = 16 }: { name: Glyph; size?: number }) {
  const ph = PH[name];
  if (ph) {
    const ic = (ICON_SETS.phosphor.icons as Record<string, { vb: string; inner: string }>)[ph];
    return <svg width={size} height={size} viewBox={ic.vb} fill="currentColor" aria-hidden="true" style={{ flex: 'none', display: 'block' }} dangerouslySetInnerHTML={{ __html: ic.inner }} />;
  }
  const p = { fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const };
  let body: ReactNode;
  switch (name) {
    case 'remote': // 远程连接：屏幕右下角缺口里伸进一个指针（在那台机器上操作）
      body = (
        <>
          <path d="M8 12.75H4.75a2.5 2.5 0 0 1-2.5-2.5v-5.5a2.5 2.5 0 0 1 2.5-2.5h5.5a2.5 2.5 0 0 1 2.5 2.5V8" {...p} />
          <path d="M8.6 8.6 13.9 10.5 11.6 11.6 10.5 13.9Z" {...p} strokeWidth={1.3} fill="currentColor" />
        </>
      );
      break;
    case 'android': // 安卓：通用的安卓机器人头（半圆 + 两根天线 + 两只眼睛），按 12 宽放大、垂直居中
      body = (
        <>
          <path d="M1.9 12a6.1 6.1 0 0 1 12.2 0Z" {...p} />
          <path d="M4.6 7.1 3.3 4.9M11.4 7.1 12.7 4.9" {...p} />
          <circle cx="5.5" cy="9.6" r=".9" fill="currentColor" />
          <circle cx="10.5" cy="9.6" r=".9" fill="currentColor" />
        </>
      );
      break;
    case 'more': // 更多：三点
      body = (
        <>
          <circle cx="3.5" cy="8" r="1.25" fill="currentColor" />
          <circle cx="8" cy="8" r="1.25" fill="currentColor" />
          <circle cx="12.5" cy="8" r="1.25" fill="currentColor" />
        </>
      );
      break;
    case 'send': // 发文件：纸飞机，外廓正方
      body = (
        <>
          <path d="M13.6 2.4 2.4 6.9l4.7 2 2 4.7Z" {...p} />
          <path d="M13.6 2.4 7.1 8.9" {...p} />
        </>
      );
      break;
    case 'direct': // 直连：两端点一条直线
      body = (
        <>
          <circle cx="4" cy="12" r="1.9" {...p} />
          <circle cx="12" cy="4" r="1.9" {...p} />
          <path d="M5.4 10.6 10.6 5.4" {...p} />
        </>
      );
      break;
    case 'relay': // 中继：两端点经过一个中转点绕行
      body = (
        <>
          <circle cx="4" cy="12" r="1.9" {...p} />
          <circle cx="12" cy="4" r="1.9" {...p} />
          <path d="M5.9 12H11a1 1 0 0 0 1-1V5.9" {...p} strokeDasharray="1.6 1.7" />
        </>
      );
      break;
    case 'local': // 本机：你在这里
      body = (
        <>
          <circle cx="8" cy="8" r="5.6" {...p} />
          <circle cx="8" cy="8" r="2.1" fill="currentColor" />
        </>
      );
      break;
    case 'web': // 手动添加的地址
      body = (
        <>
          <circle cx="8" cy="8" r="5.6" {...p} />
          <path d="M2.6 8h10.8M8 2.4c1.6 1.6 2.3 3.5 2.3 5.6S9.6 12 8 13.6C6.4 12 5.7 10.1 5.7 8S6.4 4 8 2.4Z" {...p} strokeWidth={1.2} />
        </>
      );
      break;
  }
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" style={{ flex: 'none', display: 'block' }}>
      {body}
    </svg>
  );
}

/* ---------- 数据 ---------- */

type Feat = 'remote' | 'android' | 'send';
type Kind = 'local' | 'cosyee' | 'device' | 'manual';
interface Avd { name: string; running: boolean }
interface Machine {
  id: string;
  name: string;
  kind: Kind;
  link?: 'direct' | 'relay';
  online: boolean;
  feats: Feat[];
  remote?: { app: string; ready: boolean };
  avds?: Avd[];
  ip?: string;
  dns?: string;
  /** Cosyee 服务地址（标题栏服务器列表里存的那条） */
  url?: string;
  meta?: string;
  /** Tailscale 能否改名（本机，或填了 OAuth 客户端） */
  canRename?: boolean;
  /** 填了 OAuth 客户端：可关闭密钥过期、删除设备 */
  managed?: boolean;
}

const MACHINES: Machine[] = [
  { id: 'local', name: 'desktop-3q5541l', kind: 'local', online: true, ip: '100.88.4.17', dns: 'desktop-3q5541l.tail9c2e.ts.net', url: 'http://127.0.0.1:7878', meta: 'Windows 11 · Tailscale 1.80.2', canRename: true, managed: true, feats: ['android', 'remote', 'send'], avds: [{ name: 'Pixel_8_API_35', running: false }] },
  {
    id: 'mac', name: 'mac-mini', kind: 'cosyee', link: 'direct', online: true, ip: '100.101.12.34', dns: 'mac-mini.tail9c2e.ts.net', url: 'http://100.101.12.34:7878', meta: 'macOS 15.2 · 直连 12 ms', canRename: true, managed: true, feats: ['remote', 'android', 'send'],
    remote: { app: 'RustDesk', ready: true },
    avds: [{ name: 'Pixel_7_API_34', running: true }, { name: 'Pixel_Tablet_API_35', running: false }],
  },
  { id: 'office', name: 'office-pc', kind: 'cosyee', link: 'relay', online: true, ip: '100.70.221.9', dns: 'office-pc.tail9c2e.ts.net', url: 'http://100.70.221.9:7878', meta: 'Windows 11 · 中继 东京 · 86 ms', canRename: true, managed: true, feats: ['remote', 'send'], remote: { app: '远程桌面', ready: false } },
  { id: 'nas', name: 'nas', kind: 'device', link: 'direct', online: true, ip: '100.64.9.2', dns: 'nas.tail9c2e.ts.net', meta: 'Linux · 没装 Cosyee', canRename: true, managed: true, feats: ['remote'], remote: { app: 'SSH', ready: true } },
  { id: 'phone', name: 'iphone-15', kind: 'device', link: 'relay', online: false, ip: '100.90.3.44', dns: 'iphone-15.tail9c2e.ts.net', meta: 'iOS · 3 小时前在线', managed: true, feats: [] },
  { id: 'build', name: 'build-box', kind: 'cosyee', link: 'direct', online: false, ip: '100.77.5.6', dns: 'build-box.tail9c2e.ts.net', url: 'http://100.77.5.6:7878', meta: 'Linux · 2 天前在线', managed: true, feats: ['remote', 'send'] },
  { id: 'manual', name: 'office.example.com', kind: 'manual', online: true, url: 'https://office.example.com', canRename: true, feats: [] },
];

const FEAT_LABEL: Record<Feat, string> = { remote: '远程连接', android: '安卓模拟器', send: '发文件' };
const LINK_LABEL = { direct: '直连', relay: '中继' } as const;
const NO_BRIDGE = '需要在桌面客户端里使用';

interface Open { row: string; kind: 'android' | 'remote' | 'info'; renaming?: boolean }
interface Scene {
  id: string;
  cap: string;
  sel: string;
  bridge: boolean;
  touch?: boolean;
  narrow?: boolean;
  open?: Open;
  showOffline?: boolean;
  bubble?: { row: string; feat: Feat };
}

const SCENES: Scene[] = [
  { id: 'local', cap: '① 选中本机：只列在线机器，行首是连接方式', sel: 'local', bridge: true },
  { id: 'remote', cap: '② 选中远程 mac-mini：本机行只剩「安卓」', sel: 'mac', bridge: true },
  { id: 'android', cap: '③ 点 mac-mini 的「安卓」：模拟器小列表', sel: 'local', bridge: true, open: { row: 'mac', kind: 'android' } },
  { id: 'cred', cap: '④ 点 office-pc 的「远程连接」，缺凭据：补填', sel: 'local', bridge: true, open: { row: 'office', kind: 'remote' } },
  { id: 'web', cap: '⑤ 网页 / 手机浏览器（无本机桥）：远程连接、投屏置灰', sel: 'local', bridge: false, open: { row: 'mac', kind: 'android' } },
  { id: 'offline', cap: '⑥ 展开「离线 2 台」：不能切换，⋯ 仍可看信息', sel: 'local', bridge: true, showOffline: true },
  { id: 'info', cap: '⑦ 点 mac-mini 的「⋯」：IP、域名、连接地址、改名', sel: 'local', bridge: true, open: { row: 'mac', kind: 'info' } },
  { id: 'rename', cap: '⑧ 改名', sel: 'local', bridge: true, open: { row: 'office', kind: 'info', renaming: true } },
  { id: 'self', cap: '⑨ 选中行也有「⋯」：复制当前机器的地址', sel: 'mac', bridge: true, open: { row: 'mac', kind: 'info' } },
  { id: 'touch', cap: '⑩ 窄屏 + 触屏：图标放大，长按看说明', sel: 'mac', bridge: true, touch: true, narrow: true, open: { row: 'local', kind: 'android' }, bubble: { row: 'office', feat: 'remote' } },
];

function useTheme() {
  useLayoutEffect(() => {
    const t = new URLSearchParams(location.search).get('theme');
    if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
  }, []);
}

function featsFor(m: Machine, sel: string, bridge: boolean): Feat[] {
  if (m.id === sel || !m.online || m.kind === 'manual') return [];
  // 本机：不能远程连自己；发文件的发送方始终是本机
  if (m.kind === 'local' && bridge) return m.feats.filter((f) => f === 'android');
  return m.feats;
}

/** 行首连接方式（文字）：本机 / 直连 / 中继 / 离线；手动地址留空 */
function leadFor(m: Machine, bridge: boolean): string {
  if (!m.online) return '离线';
  if (m.kind === 'local' && bridge) return '本机';
  if (m.kind === 'manual') return '';
  return LINK_LABEL[m.link ?? 'direct'];
}

/* ---------- 行下内容：模拟器小列表 / 补填卡片 ---------- */

function AndroidList({ m, bridge, touch, onMore }: { m: Machine; bridge: boolean; touch?: boolean; onMore: () => void }) {
  const [avds, setAvds] = useState(m.avds ?? []);
  const [booting, setBooting] = useState<string | null>(null);
  const [mirroring, setMirroring] = useState<string | null>(null);
  const start = (name: string) => {
    setBooting(name);
    setTimeout(() => {
      setBooting(null);
      setAvds((l) => l.map((a) => (a.name === name ? { ...a, running: true } : a)));
    }, 1400);
  };
  return (
    <div className="smd-sub">
      {avds.map((a) => (
        <div key={a.name} className={`smd-avd${touch ? ' is-touch' : ''}`}>
          <StatusDot tone={a.running ? 'ok' : 'muted'} />
          <span className="smd-avd__name" title={a.name}>{a.name}</span>
          <span className="smd-avd__state">{booting === a.name ? '启动中…' : a.running ? (mirroring === a.name ? '投屏中' : '运行中') : '已停止'}</span>
          {a.running ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={!bridge}
              title={bridge ? `把 ${a.name} 的画面投到本机` : `投屏${NO_BRIDGE}`}
              onClick={() => setMirroring((x) => (x === a.name ? null : a.name))}
            >
              {mirroring === a.name ? '停止投屏' : '投屏'}
            </Button>
          ) : (
            <Button size="sm" variant="ghost" disabled={booting !== null} onClick={() => start(a.name)}>
              启动
            </Button>
          )}
        </div>
      ))}
      <button type="button" className="smd-more" onClick={onMore}>
        <span>完整安卓面板</span>
        <Icon name="chevron-right" size={13} />
      </button>
    </div>
  );
}

function CredCard({ m, onCancel, onDone }: { m: Machine; onCancel: () => void; onDone: () => void }) {
  const [user, setUser] = useState('');
  const [pass, setPass] = useState('');
  return (
    <form className="smd-sub smd-cred" onSubmit={(e) => { e.preventDefault(); onDone(); }}>
      <p className="smd-cred__hint">首次连接 {m.name} 要一次 Windows 账号密码，只存进本机系统凭据库。</p>
      <TextField size="sm" placeholder="账号" value={user} onChange={(e) => setUser(e.target.value)} autoComplete="username" />
      <TextField size="sm" type="password" placeholder="密码" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="new-password" />
      <div className="smd-cred__acts">
        <Button size="sm" variant="ghost" onClick={onCancel}>取消</Button>
        <Button size="sm" type="submit" disabled={!user || !pass}>保存并连接</Button>
      </div>
    </form>
  );
}

/* ---------- 「⋯」信息区：IP、域名、连接地址、改名 ---------- */

function CopyLine({ k, v }: { k: string; v: string }) {
  const [ok, setOk] = useState(false);
  return (
    <div className="smd-kv">
      <span className="smd-kv__k">{k}</span>
      <span className="smd-kv__v" title={v}>{v}</span>
      <button
        type="button"
        className={`smd-kv__cp${ok ? ' is-ok' : ''}`}
        aria-label={ok ? `已复制${k}` : `复制${k} ${v}`}
        title={ok ? '已复制' : `复制${k}`}
        onClick={() => { setOk(true); setTimeout(() => setOk(false), 1400); }}
      >
        <Icon name={ok ? 'check' : 'copy'} size={13} />
      </button>
    </div>
  );
}

function InfoPanel({ m, renaming: r0, onRenamed }: { m: Machine; renaming?: boolean; onRenamed: (name: string) => void }) {
  const [renaming, setRenaming] = useState(!!r0);
  const [name, setName] = useState(m.name);
  const [confirmDel, setConfirmDel] = useState(false);
  const [keyOff, setKeyOff] = useState(false);
  const tailnet = m.kind !== 'manual';
  if (renaming) {
    return (
      <form className="smd-sub smd-info" onSubmit={(e) => { e.preventDefault(); onRenamed(name.trim()); setRenaming(false); }}>
        <TextField size="sm" value={name} onChange={(e) => setName(e.target.value)} aria-label="新名字" autoFocus spellCheck={false} />
        <p className="smd-cred__hint">{tailnet ? '改的是 Tailscale 机器名，域名会跟着变。' : '只改这台客户端里显示的名字。'}</p>
        <div className="smd-cred__acts">
          <Button size="sm" variant="ghost" onClick={() => { setName(m.name); setRenaming(false); }}>取消</Button>
          <Button size="sm" type="submit" disabled={!name.trim() || name.trim() === m.name}>保存</Button>
        </div>
      </form>
    );
  }
  return (
    <div className="smd-sub smd-info">
      {m.meta && <p className="smd-info__meta">{m.meta}</p>}
      {m.ip && <CopyLine k="IP" v={m.ip} />}
      {m.dns && <CopyLine k="域名" v={m.dns} />}
      {m.url && <CopyLine k="地址" v={m.url} />}
      {confirmDel ? (
        <div className="smd-info__acts">
          <span className="smd-info__warn">从 tailnet 删除 {m.name}？</span>
          <Button size="sm" variant="ghost" onClick={() => setConfirmDel(false)}>取消</Button>
          <Button size="sm" variant="danger" onClick={() => setConfirmDel(false)}>删除</Button>
        </div>
      ) : (
        <div className="smd-info__acts">
          {m.canRename && <Button size="sm" variant="ghost" onClick={() => setRenaming(true)}>改名</Button>}
          {tailnet && m.managed && (
            <Button size="sm" variant="ghost" onClick={() => setKeyOff((x) => !x)}>{keyOff ? '恢复密钥过期' : '关闭密钥过期'}</Button>
          )}
          {tailnet && m.managed && m.kind !== 'local' && (
            <Button size="sm" variant="ghost" className="smd-danger-text" onClick={() => setConfirmDel(true)}>删除设备</Button>
          )}
          {!tailnet && <Button size="sm" variant="ghost" className="smd-danger-text">移出列表</Button>}
        </div>
      )}
    </div>
  );
}

/* ---------- 下拉 ---------- */

function Menu({ sc }: { sc: Scene }) {
  const [sel, setSel] = useState(sc.sel);
  const [open, setOpen] = useState<Open | null>(sc.open ?? null);
  const [showOff, setShowOff] = useState(!!sc.showOffline);
  const [status, setStatus] = useState<Record<string, string>>({});
  const [bubble, setBubble] = useState<{ row: string; feat: Feat } | null>(sc.bubble ?? null);
  const [toast, setToast] = useState<string | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  const pressTimer = useRef<number | undefined>(undefined);
  const longPressed = useRef(false);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 1800);
    return () => clearTimeout(t);
  }, [toast]);

  const flash = (id: string, text: string, ms = 1600) => {
    setStatus((s) => ({ ...s, [id]: text }));
    setTimeout(() => setStatus((s) => { const n = { ...s }; delete n[id]; return n; }), ms);
  };

  const act = (m: Machine, f: Feat) => {
    if (longPressed.current) { longPressed.current = false; return; }
    if (f === 'android') {
      setOpen((o) => (o?.row === m.id && o.kind === 'android' ? null : { row: m.id, kind: 'android' }));
    } else if (f === 'remote') {
      if (m.remote?.ready) { setOpen(null); flash(m.id, `正在拉起 ${m.remote.app}…`); }
      else setOpen((o) => (o?.row === m.id && o.kind === 'remote' ? null : { row: m.id, kind: 'remote' }));
    } else {
      setOpen(null);
      flash(m.id, '正在发送 2 个文件…', 1200);
      setTimeout(() => setToast(`已发到 ${m.name}：2 个文件`), 1250);
    }
  };

  const pressStart = (m: Machine, f: Feat) => {
    if (!sc.touch) return;
    clearTimeout(pressTimer.current);
    pressTimer.current = window.setTimeout(() => { longPressed.current = true; setBubble({ row: m.id, feat: f }); }, 450);
  };
  const pressEnd = () => {
    clearTimeout(pressTimer.current);
    if (bubble) setTimeout(() => setBubble(null), 1400);
  };

  const content = (m: Machine, kind: Open['kind']): ReactNode =>
    kind === 'info' ? (
      <InfoPanel m={{ ...m, name: names[m.id] ?? m.name }} renaming={open?.renaming} onRenamed={(n) => { setNames((x) => ({ ...x, [m.id]: n })); setToast(`已改名为 ${n}`); }} />
    ) : kind === 'android' ? (
      <AndroidList m={m} bridge={sc.bridge} touch={sc.touch} onMore={() => setToast(`打开完整安卓面板（${m.name}）`)} />
    ) : (
      <CredCard m={m} onCancel={() => setOpen(null)} onDone={() => { setOpen(null); flash(m.id, '正在拉起远程桌面…'); }} />
    );

  const row = (m: Machine) => {
    const feats = featsFor(m, sel, sc.bridge);
    const cur = m.id === sel;
    const isOpen = open?.row === m.id;
    const lead = leadFor(m, sc.bridge);
    const switchable = m.online && m.kind !== 'device';
    return (
      <div key={m.id} className={`smd-item${isOpen ? ' is-open' : ''}`}>
        <div className={`smd-row${cur ? ' is-cur' : ''}${!m.online ? ' is-off' : ''}${m.kind === 'device' ? ' is-dev' : ''}${sc.touch ? ' is-touch' : ''}`}>
          <button
            type="button"
            className="smd-row__main"
            aria-current={cur || undefined}
            disabled={!switchable}
            title={!m.online ? `${m.name} 离线` : cur ? '当前服务器：功能从工具箱进' : m.kind === 'device' ? `${m.name} 没装 Cosyee，不能切换` : `切换到 ${m.name}`}
            onClick={() => { if (switchable) { setSel(m.id); setOpen(null); } }}
          >
            <span className={`smd-lead${m.link === 'relay' && m.online ? ' is-relay' : ''}`}>{lead}</span>
            <span className="smd-row__name">{names[m.id] ?? m.name}</span>
            {status[m.id] && <span className="smd-row__busy">{status[m.id]}</span>}
          </button>
          {(
            (
              <span className="smd-row__acts">
                {cur && <span className="smd-row__ck" aria-hidden="true"><Icon name="check" size={14} /></span>}
                {[...feats, 'more' as const].map((f) => {
                  if (f === 'more') {
                    const on = isOpen && open?.kind === 'info';
                    const label = `${names[m.id] ?? m.name} 的地址与设置`;
                    return (
                      <span key={f} className="smd-ib-wrap">
                        <button
                          type="button"
                          className={`smd-ib${on ? ' is-on' : ''}`}
                          aria-label={label}
                          aria-expanded={on}
                          title={sc.touch ? undefined : label}
                          onClick={() => setOpen((o) => (o?.row === m.id && o.kind === 'info' ? null : { row: m.id, kind: 'info' }))}
                        >
                          <G name="more" size={sc.touch ? 18 : 16} />
                        </button>
                      </span>
                    );
                  }
                  const off = !sc.bridge && f === 'remote';
                  const on = isOpen && f === open?.kind;
                  const label = off ? `${FEAT_LABEL[f]}${NO_BRIDGE}` : `${FEAT_LABEL[f]} · ${m.name}`;
                  return (
                    <span key={f} className="smd-ib-wrap">
                      <button
                        type="button"
                        className={`smd-ib${on ? ' is-on' : ''}`}
                        aria-label={label}
                        aria-expanded={f === 'send' ? undefined : on}
                        title={sc.touch ? undefined : label}
                        aria-disabled={off || undefined}
                        data-off={off || undefined}
                        onClick={() => { if (!off) act(m, f); else setToast(`${FEAT_LABEL[f]}${NO_BRIDGE}`); }}
                        onPointerDown={() => pressStart(m, f)}
                        onPointerUp={pressEnd}
                        onPointerLeave={() => clearTimeout(pressTimer.current)}
                        onContextMenu={(e) => sc.touch && e.preventDefault()}
                      >
                        <G name={f} size={sc.touch ? 18 : 16} />
                      </button>
                      {bubble?.row === m.id && bubble.feat === f && <span className="smd-bubble" role="tooltip">{label}</span>}
                    </span>
                  );
                })}
              </span>
            )
          )}
        </div>
        <div className={`smd-fold${isOpen ? ' is-open' : ''}`}>
          <div className="smd-fold__in">{isOpen && open && content(m, open.kind)}</div>
        </div>
      </div>
    );
  };

  const online = MACHINES.filter((m) => m.kind !== 'manual' && m.online);
  const offline = MACHINES.filter((m) => m.kind !== 'manual' && !m.online);
  const manual = MACHINES.filter((m) => m.kind === 'manual');
  const selM = MACHINES.find((m) => m.id === sel)!;

  return (
    <div className="smd-stage">
      <button type="button" className="smd-crumb" aria-haspopup="menu" aria-expanded="true">
        <Icon name="tailnet" size={14} />
        <span>{selM.name}</span>
        <Icon name="chevron-down" size={12} />
      </button>
      <div className={`smd-pop${sc.narrow ? ' is-narrow' : ''}`} role="menu" aria-label="切换服务器">
        <div className="smd-list">{online.map(row)}</div>
        {offline.length > 0 && (
          <>
            <button type="button" className="smd-offtoggle" aria-expanded={showOff} onClick={() => setShowOff((x) => !x)}>
              <span>离线 {offline.length} 台</span>
              <Icon name={showOff ? 'chevron-up' : 'chevron-down'} size={12} />
            </button>
            <div className={`smd-fold${showOff ? ' is-open' : ''}`}>
              <div className="smd-fold__in"><div className="smd-list">{showOff && offline.map(row)}</div></div>
            </div>
          </>
        )}
        <div className="smd-label">手动添加</div>
        <div className="smd-list">{manual.map(row)}</div>
        {!sc.bridge && <p className="smd-note">远程连接和投屏{NO_BRIDGE}</p>}
        <div className="smd-hr" />
        <button type="button" className="smd-foot">
          <Icon name="settings" size={14} />
          <span>管理服务器…</span>
          <span className="smd-kbd">Ctrl+Shift+S</span>
        </button>
        {toast && <div className="smd-toast" role="status">{toast}</div>}
      </div>
    </div>
  );
}

/* ---------- 图标检查表：放大看外廓是否一致 ---------- */

function IconSheet() {
  const items: { g: Glyph; label: string }[] = [
    { g: 'remote', label: '远程连接' },
    { g: 'android', label: '安卓' },
    { g: 'send', label: '发文件' },
    { g: 'more', label: '地址与设置' },
  ];
  return (
    <section className="smd-sheet" aria-label="图标">
      <div className="smd-dev__cap">图标：16 网格、1.5 描边，内容都落在虚线标出的 12×12 方框里</div>
      <div className="smd-sheet__row">
        {items.map((it) => (
          <figure key={it.g} className="smd-sheet__cell">
            <span className="smd-sheet__big"><G name={it.g} size={64} /></span>
            <span className="smd-sheet__small"><G name={it.g} size={16} /><G name={it.g} size={14} /></span>
            <figcaption>{it.label}</figcaption>
          </figure>
        ))}
      </div>
    </section>
  );
}

export default function ServerMenuDraft() {
  useTheme();
  const q = new URLSearchParams(location.search);
  const only = q.get('scene');
  const scenes = only ? SCENES.filter((s) => s.id === only) : SCENES;
  const theme = document.documentElement.dataset.theme ?? 'dark';
  return (
    <div className="smd-dev">
      <header className="smd-dev__head">
        <div>
          <h1 className="smd-dev__title">服务器下拉 · 方向 A（v3）</h1>
          <p className="smd-dev__sub">点行 = 切换；行尾图标操作那台机器；选中行的功能从工具箱进。每格都能点着试。</p>
        </div>
        <nav className="smd-dev__seg">
          <a href={`?dev=server-menu-draft&theme=${theme === 'dark' ? 'light' : 'dark'}`}>{theme === 'dark' ? '浅色' : '深色'}</a>
        </nav>
      </header>
      {!only && <IconSheet />}
      <div className="smd-dev__grid">
        {scenes.map((s) => (
          <section key={s.id} className={`smd-scene${s.narrow ? ' is-narrow' : ''}`} data-scene={s.id}>
            <div className="smd-dev__cap">{s.cap}</div>
            <Menu sc={s} />
          </section>
        ))}
      </div>
    </div>
  );
}
