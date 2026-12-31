import { useEffect, useState, useRef, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { api, shouldUseLocalRemoteBridge } from '../../core/api';
import { copyText } from '../../core/browser';
import { Icon } from '../icons/Icon';
import { ServerActionIcon as G } from '../icons/ServerActionIcon';
import { SessionStatsBadge } from '../remote/SessionStatsBadge';
import { fmtMs } from '../remote/sessionStats';
import type { DirectJob, RemoteOutgoingSession } from '@cosyee/shared';
import { buildRows, groups, visibleRows, type Latency, type Machine, type Server } from './serverMenuUtil';
import { canUseLocalDirect, directRequest, type DirectRequest } from '../../core/direct';
import { DirectAction, DirectResult } from './DirectAction';
import './ServerMenu.css';
type Client = Pick<typeof api, 'tailnetDevices' | 'collabPeers' | 'tailnetCred' | 'localNetwork'> &
  Partial<Pick<typeof api, 'remoteCheck' | 'remoteConnect' | 'remoteOutgoing' | 'localNetworkProbe'>>;
/** 下拉开着时多久拉一次本机发起的远程桌面会话指标 */
const STATS_POLL_MS = 2000;
/** 探测结果超过这么久就在打开下拉时重测一次延迟 */
const LATENCY_STALE_MS = 10 * 60_000;
/** 延迟达到这个值标成警示色 */
const LATENCY_SLOW_MS = 150;
/** 切换前探活的超时 */
const REACH_TIMEOUT_MS = 3000;
/** 「连不上」提示带「仍然打开」按钮，停留得比普通提示久 */
const TOAST_MS = 3500,
  TOAST_ACTION_MS = 8000;
/** 切换前探一下目标服务器：no-cors 拿到 opaque 响应就算通，网络错误或超时算不通 */
async function reachable(url: string): Promise<boolean> {
  try {
    await fetch(url, {
      mode: 'no-cors',
      cache: 'no-store',
      signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(REACH_TIMEOUT_MS) : undefined,
    });
    return true;
  } catch {
    return false;
  }
}
interface Toast {
  text: string;
  /** 带上时提示里显示「仍然打开」，点了直接跳这个地址 */
  url?: string;
}
/** 远程连接还缺凭据、客户端或授权时交给 Tailscale 面板的远程连接卡片；guide 为 connect 返回的辅助功能引导文案 */
export interface RemoteSetup {
  nodeId: string;
  name: string;
  guide?: string;
}
interface Shell {
  __cosyeeServers?: string;
  __cosyeePeers?: unknown;
  __cosyeeGoServer?: (url: string) => void;
  __cosyeeOpenServerList?: () => void;
}
/** 上次打开时算好的行，按页面 origin 存在 localStorage：再打开时同步读出来先画，后台刷新后覆盖。 */
const CACHE = 'cz-server-menu:v1:';
function readCache(key: string | null): Machine[] {
  if (!key) return [];
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? 'null');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
function writeCache(key: string | null, rows: Machine[]) {
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify(rows.map(({ device: _device, ...m }) => m)));
  } catch {
    /* 存储满或被禁用时只是下次没有缓存 */
  }
}
function list<T>(raw: unknown): T[] {
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
function CopyLine({ k, v }: { k: string; v: string }) {
  const [ok, setOk] = useState(false);
  return (
    <div className="smd-kv">
      <span className="smd-kv__k">{k}</span>
      <span className="smd-kv__v" title={v}>
        {v}
      </span>
      <button
        type="button"
        className={`smd-kv__cp${ok ? ' is-ok' : ''}`}
        aria-label={ok ? `已复制${k}` : `复制${k} ${v}`}
        title={ok ? '已复制' : `复制${k}`}
        onClick={async () => {
          setOk(await copyText(v));
          setTimeout(() => setOk(false), 1400);
        }}
      >
        <Icon name={ok ? 'check' : 'copy'} size={13} />
      </button>
    </div>
  );
}
function InfoPanel({ m, direct, restored, onDone }: { m: Machine; direct?: DirectRequest; restored: DirectJob | null; onDone: (job: DirectJob) => void }) {
  if (!m.ip && !m.dns && !m.url) return <p className="smd-sub smd-info smd-info__meta">没有可复制的地址</p>;
  return (
    <div className="smd-sub smd-info">
      {m.ip && <CopyLine k="IP" v={m.ip} />}
      {m.dns && <CopyLine k="域名" v={m.dns} />}
      {m.url && <CopyLine k="地址" v={m.url} />}
      {m.device && m.online && m.kind !== 'local' && m.lead === '中继' && m.ip?.startsWith('100.') && (
        restored ? <div className="smd-direct"><DirectResult job={restored} /></div> : direct ? <DirectAction key={m.ip} peer={m.ip} request={direct} onDone={onDone} />
          : <span className="smd-direct">请在本机客户端打开以优化直连</span>
      )}
    </div>
  );
}
interface Props {
  anchor?: { left: number; bottom: number; right?: number; top?: number };
  onClose: () => void;
  /** 没有时行尾不显示远程连接图标 */
  onRemoteSetup?: (t: RemoteSetup) => void;
  client?: Client;
  direct?: DirectRequest;
  shell?: Shell;
  origin?: string;
  bridge?: boolean;
  /** 切换前的探活，测试和预览可替换 */
  reach?: (url: string) => Promise<boolean>;
  initial?: { open?: string; showOffline?: boolean; touch?: boolean; narrow?: boolean };
}
/** 标题栏服务器下拉：只切换服务器，行尾「⋯」展开 IP / 域名 / 地址。各机器的功能从工具箱进，工具箱始终管选中的机器。 */
export default function ServerMenu({
  anchor,
  onClose,
  onRemoteSetup,
  client = api,
  direct = client === api && canUseLocalDirect() ? directRequest : undefined,
  shell = window as Shell,
  origin = location.origin,
  bridge = shouldUseLocalRemoteBridge(),
  reach = reachable,
  initial,
}: Props) {
  const cacheKey = anchor ? CACHE + origin : null;
  const [rows, setRows] = useState<Machine[]>(() => readCache(cacheKey)),
    [loaded, setLoaded] = useState(false),
    [open, setOpen] = useState<string | null>(initial?.open ?? null);
  const [showOff, setShowOff] = useState(!!initial?.showOffline),
    [toast, setToastState] = useState<Toast | null>(null);
  const setToast = (text: string) => setToastState(text ? { text } : null);
  // 正在探活的行；ref 挡住状态还没刷新时的连点
  const [checking, setChecking] = useState<string | null>(null);
  const checkingRef = useRef<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const [revision, refresh] = useState(0);
  const [recovered, setRecovered] = useState<DirectJob | null>(null);
  const [remoting, setRemoting] = useState<string | null>(null);
  const [sessions, setSessions] = useState<RemoteOutgoingSession[]>([]);
  // 打开下拉后补测回来的延迟，按 nodeId 覆盖行里的旧值
  const [probed, setProbed] = useState<Record<string, number>>({});
  const probing = useRef(new Set<string>());
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (toast) {
      const t = window.setTimeout(() => setToastState(null), toast.url ? TOAST_ACTION_MS : TOAST_MS);
      return () => clearTimeout(t);
    }
  }, [toast]);
  useEffect(() => {
    let live = true;
    async function load() {
      const [data, cred, network, collab] = await Promise.all([
        client.tailnetDevices(revision > 0).catch((e) => {
          if (live) setToastState({ text: String(e) });
          return { devices: [], managed: false };
        }),
        client.tailnetCred().catch(() => null),
        client.localNetwork().catch(() => null),
        client.collabPeers().catch(() => null),
      ]);
      const me = list<{ me: boolean; ips: string[] }>(shell.__cosyeePeers).find((p) => p.me);
      const all = buildRows(
        data.devices,
        list<Server>(shell.__cosyeeServers),
        collab?.peers ?? [],
        me?.ips ?? (bridge ? [] : undefined),
        origin,
        new Map(network?.peers.map((p) => [p.id, p.path])),
        !!(cred?.configured || data.managed),
        new Map(
          (network?.peers ?? []).flatMap((p): Array<[string, Latency]> =>
            typeof p.probe?.latencyMs === 'number' ? [[p.id, { ms: p.probe.latencyMs, at: p.probe.at }]] : [],
          ),
        ),
      );
      if (!live) return;
      const next = visibleRows(all, shell.__cosyeeServers !== undefined);
      setRecovered(null);
      setRows(next);
      writeCache(cacheKey, next);
    }
    const reload = () => refresh((n) => n + 1);
    void load()
      .catch((e) => {
        if (live) setToastState({ text: String(e) });
      })
      .finally(() => {
        if (live) setLoaded(true);
      });
    window.addEventListener('cosyee:servers', reload);
    return () => {
      live = false;
      window.removeEventListener('cosyee:servers', reload);
    };
  }, [revision, client, shell, origin, bridge, cacheKey]);
  // 没有延迟或延迟太旧的在线远程机器：打开下拉后各 ping 一次（最多 3 台并发），每台每次打开只测一次
  useEffect(() => {
    const ping = client.localNetworkProbe;
    if (!loaded || !ping) return;
    const now = Date.now();
    const todo = rows.filter(
      (m) =>
        m.online &&
        m.kind !== 'local' &&
        m.kind !== 'manual' &&
        !!m.nodeId &&
        !probing.current.has(m.nodeId) &&
        (m.latencyMs === undefined || now - (m.latencyAt ?? 0) > LATENCY_STALE_MS),
    );
    if (!todo.length) return;
    todo.forEach((m) => probing.current.add(m.nodeId!));
    let live = true;
    let i = 0;
    const worker = async () => {
      while (i < todo.length) {
        const id = todo[i++].nodeId!;
        const res = await ping(id).catch(() => null);
        const ms = res?.peers.find((p) => p.id === id)?.probe?.latencyMs;
        if (live && typeof ms === 'number') setProbed((x) => ({ ...x, [id]: ms }));
      }
    };
    for (let k = 0; k < Math.min(3, todo.length); k++) void worker();
    return () => {
      live = false;
    };
  }, [loaded, rows, client]);
  // 本机正连着的远程桌面：下拉开着时轮询指标，行内显示徽标
  useEffect(() => {
    const get = client.remoteOutgoing;
    if (!get) return;
    let live = true;
    let timer: number | undefined;
    const tick = async () => {
      const r = await get().catch(() => null);
      if (!live) return;
      if (r) setSessions(r.sessions);
      timer = window.setTimeout(() => void tick(), STATS_POLL_MS);
    };
    void tick();
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [client]);
  useEffect(() => {
    if (!anchor) return;
    const outside = (e: PointerEvent) => {
      // 桌面按钮位于 shadow root，document 收到的是重定向后的事件目标。
      if (
        anchor.right !== undefined &&
        anchor.top !== undefined &&
        e.clientX >= anchor.left &&
        e.clientX <= anchor.right &&
        e.clientY >= anchor.top &&
        e.clientY <= anchor.bottom
      )
        return;
      if (e.target instanceof Element && !container.current?.contains(e.target) && !e.target.closest('.smd-crumb, .rss-pop'))
        onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', key);
    };
  }, [anchor, onClose]);
  // 只在第一次有行时把焦点放进去；后台刷新换掉行时不再抢焦点
  const focused = useRef(false);
  useEffect(() => {
    if (!anchor || !rows.length || focused.current) return;
    focused.current = true;
    container.current?.querySelector<HTMLButtonElement>('.smd-row__main')?.focus({ preventScroll: true });
  }, [anchor, rows]);
  const skeleton = !loaded && rows.length === 0;
  const { online, offline, manual } = groups(rows);
  const jump = (url: string) => {
    onClose();
    if (shell.__cosyeeGoServer) shell.__cosyeeGoServer(url);
    else location.href = url;
  };
  // 先探活再切：通了关下拉跳转；不通下拉留着，提示里给「仍然打开」
  const go = async (m: Machine, url: string) => {
    if (checkingRef.current) return;
    checkingRef.current = m.id;
    setChecking(m.id);
    setToastState(null);
    const ok = await reach(url).catch(() => false);
    checkingRef.current = null;
    // 探活期间下拉被关掉了就不再跳
    if (!alive.current) return;
    setChecking(null);
    if (ok) jump(url);
    else setToastState({ text: `连不上 ${m.name}`, url });
  };
  const touch = initial?.touch ?? window.matchMedia('(pointer: coarse)').matches;
  // 凭据齐了直接拉起本机客户端；缺东西时关掉下拉，到 Tailscale 面板的远程连接卡片里补
  const remote = async (m: Machine) => {
    const nodeId = m.device?.nodeId;
    if (!nodeId || !client.remoteCheck || !client.remoteConnect || !onRemoteSetup || remoting) return;
    setRemoting(m.id);
    try {
      const res = await client.remoteCheck(nodeId);
      if (!res.ready) {
        onClose();
        onRemoteSetup({ nodeId, name: m.name });
        return;
      }
      const conn = await client.remoteConnect(nodeId);
      if (conn.guide === 'accessibility') {
        onClose();
        onRemoteSetup({ nodeId, name: m.name, guide: conn.message });
        return;
      }
      setToast(conn.message);
    } catch (e) {
      setToast(e instanceof Error ? e.message : String(e));
    } finally {
      setRemoting(null);
    }
  };

  const row = (m: Machine) => {
    const cur = m.selected;
    const isOpen = open === m.id;
    const restored = recovered && recovered.peer === m.ip ? recovered : null;
    const lead = restored ? '直连' : m.lead;
    const switchable = m.online && !!m.url;
    const busy = checking === m.id;
    const label = `${m.name} 的地址`;
    const nodeId = m.nodeId ?? m.device?.nodeId;
    const canRemote =
      m.kind !== 'local' && m.online && !!nodeId && !!onRemoteSetup && !!client.remoteCheck && !!client.remoteConnect;
    const session =
      m.kind !== 'local' ? sessions.find((x) => (x.nodeId && x.nodeId === nodeId) || (!!m.ip && x.host === m.ip)) : undefined;
    const latency = restored ? restored.afterMs : m.online && m.kind !== 'local' ? ((nodeId ? probed[nodeId] : undefined) ?? m.latencyMs) : undefined;
    return (
      <div key={m.id} className={`smd-item${isOpen ? ' is-open' : ''}`}>
        <div
          className={`smd-row${cur ? ' is-cur' : ''}${!m.online ? ' is-off' : ''}${m.kind === 'device' ? ' is-dev' : ''}${busy ? ' is-busy' : ''}${touch ? ' is-touch' : ''}`}
        >
          <button
            type="button"
            className="smd-row__main"
            aria-current={cur || undefined}
            aria-disabled={!switchable}
            aria-busy={busy || undefined}
            title={
              !m.online
                ? `${m.name} 离线`
                : m.kind === 'device' && m.url && !cur
                  ? 'Cosyee 服务未响应，可能无法打开'
                  : undefined
            }
            onClick={() => {
              if (switchable && !cur && m.url) void go(m, m.url);
            }}
          >
            <span className={`smd-lead${lead === '中继' && m.online ? ' is-relay' : ''}`}>{lead}</span>
            <span className="smd-row__name">{m.name}</span>
            {busy ? (
              <span className="smd-row__tag is-busy">检查中…</span>
            ) : !session && latency !== undefined && (
              <span className={`smd-lat${latency >= LATENCY_SLOW_MS ? ' is-slow' : ''}`} title="Tailscale 延迟">
                {fmtMs(latency)}
              </span>
            )}
          </button>
          {cur && <span className="smd-beam" aria-hidden="true" />}
          <span className="smd-row__acts">
            {session && <SessionStatsBadge session={session} touch={touch} />}
            {canRemote && (
              <button
                type="button"
                className={`smd-ib${remoting === m.id ? ' is-busy' : ''}`}
                aria-label={`远程连接 ${m.name}`}
                aria-busy={remoting === m.id || undefined}
                title={remoting === m.id ? '正在连接…' : `远程连接 ${m.name}`}
                disabled={remoting !== null}
                onClick={() => void remote(m)}
              >
                <G name="remote" size={touch ? 18 : 16} />
              </button>
            )}
            <button
              type="button"
              className={`smd-ib${isOpen ? ' is-on' : ''}`}
              aria-label={label}
              aria-expanded={isOpen}
              title={label}
              onClick={() => setOpen((o) => (o === m.id ? null : m.id))}
            >
              <G name="more" size={touch ? 18 : 16} />
            </button>
          </span>
        </div>
        <div className={`smd-fold${isOpen ? ' is-open' : ''}`}>
          <div className="smd-fold__in">{isOpen && <InfoPanel m={m} direct={direct} restored={restored} onDone={setRecovered} />}</div>
        </div>
      </div>
    );
  };

  const top = anchor
    ? Math.max(
        anchor.bottom,
        parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--cosyee-titlebar-h')) || 0,
      ) + 4
    : 0;
  // 手机等窄屏放不下 340px 再贴住按钮左边，改为和顶栏按钮外沿对齐、左右等宽铺开
  const sheet = !!anchor && window.innerWidth <= 520;
  const menu = (
    <div
      ref={container}
      className={
        'smd-pop' +
        (anchor ? ' server-menu-layer' : '') +
        (initial?.narrow ? ' is-narrow' : '') +
        (sheet ? ' is-sheet' : '')
      }
      role="dialog"
      aria-label="切换服务器"
      aria-busy={skeleton || undefined}
      style={
        anchor
          ? ({
              top,
              ...(sheet
                ? {}
                : { left: Math.max(8, Math.min(anchor.left, window.innerWidth - (window.innerWidth <= 360 ? 320 : 340) - 8)) }),
              '--menu-top': top + 'px',
            } as CSSProperties)
          : undefined
      }
      onKeyDown={(e) => {
        if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
        const buttons = Array.from(container.current!.querySelectorAll<HTMLButtonElement>('.smd-row__main'));
        if (!buttons.length) return;
        e.preventDefault();
        buttons[
          (buttons.indexOf(document.activeElement as HTMLButtonElement) +
            (e.key === 'ArrowDown' ? 1 : -1) +
            buttons.length) %
            buttons.length
        ].focus();
      }}
    >
      {skeleton && (
        <div className="smd-list" aria-hidden="true">
          {Array.from({ length: Math.min(4, Math.max(2, list(shell.__cosyeeServers).length)) }, (_, i) => (
            <div key={i} className={`smd-row smd-skel${touch ? ' is-touch' : ''}`}>
              <span className="ui-skeleton smd-skel__lead" />
              <span className="ui-skeleton smd-skel__name" style={{ width: `${[46, 34, 40, 30][i]}%` }} />
            </div>
          ))}
        </div>
      )}
      <div className="smd-list">{online.map(row)}</div>
      {offline.length > 0 && (
        <>
          <button type="button" className="smd-offtoggle" aria-expanded={showOff} onClick={() => setShowOff((x) => !x)}>
            <span>离线 {offline.length} 台</span>
            <Icon name={showOff ? 'chevron-up' : 'chevron-down'} size={12} />
          </button>
          <div className={`smd-fold${showOff ? ' is-open' : ''}`}>
            <div className="smd-fold__in">
              <div className="smd-list">{showOff && offline.map(row)}</div>
            </div>
          </div>
        </>
      )}
      {manual.length > 0 && <div className="smd-label">手动添加</div>}
      <div className="smd-list">{manual.map(row)}</div>
      {shell.__cosyeeOpenServerList && shell.__cosyeeServers !== undefined && (
        <>
          <div className="smd-hr" />
          <button
            type="button"
            className="smd-foot"
            onClick={() => {
              onClose();
              shell.__cosyeeOpenServerList?.();
            }}
          >
            <Icon name="settings" size={14} />
            <span>管理服务器…</span>
            <span className="smd-kbd">Ctrl+Shift+L</span>
          </button>
        </>
      )}
      {toast && (
        <div className={`smd-toast${toast.url ? ' has-act' : ''}`} role="status">
          <span>{toast.text}</span>
          {toast.url && (
            <button
              type="button"
              className="smd-toast__act"
              onClick={() => {
                const url = toast.url!;
                setToastState(null);
                jump(url);
              }}
            >
              仍然打开
            </button>
          )}
        </div>
      )}
    </div>
  );
  return anchor ? createPortal(menu, document.body) : menu;
}
