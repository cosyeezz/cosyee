// 内置浏览器画面：连 /api/browser/stream（服务端直连 Chrome 推流），把 JPEG 帧画到 canvas，每画完一帧回 ack。
// 推流消息：tabs（标签页，可带 favicon / loading）、url（主框架跳转）、frame（base64 JPEG + 页面尺寸）、
// cosyee_titles（服务端取的真标题）、cosyee_tabs（全量页签与归属/暂停/AI 活跃态）、cosyee_error（服务端错误）、
// cosyee_state（窗口显示状态 / 当前查看页签与暂停态 / AI 是否在操作 / 本机抓取）、cosyee_picked（本机抓取结果），
// 以及远程画面里看不到的 Chrome 原生界面：cosyee_dialog / cosyee_select / cosyee_file / cosyee_auth，cosyee_dismiss 按 id 收起。
// view=state 不推画面（本机窄栏）。断线自动重连：1、2、4、8 秒，之后每 15 秒。
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { api } from '../../core/api';
import type { BrowserAuthMsg, BrowserDialogMsg, BrowserFileMsg, BrowserPickResult, BrowserSelectMsg, BrowserStateMsg, BrowserTabOwner } from '@cosyee/shared';
import type { PageSize } from './input';

/** reconnecting = 断线后在等下一次自动重连 */
export type StreamState = 'connecting' | 'open' | 'reconnecting';

/** 等用户回答的原生界面（远程画面里看不到 Chrome 自己画的） */
export type BrowserOverlay = BrowserDialogMsg | BrowserSelectMsg | BrowserFileMsg | BrowserAuthMsg;

const RETRY_MS = [1000, 2000, 4000, 8000, 15000];

/** 推流里的一个标签页（只留页面） */
export interface StreamTab {
  targetId: string;
  url: string;
  title: string;
  active: boolean;
  /** 网站图标（地址或 data URL） */
  favicon?: string;
  /** 正在加载 */
  loading?: boolean;
  /** 页签归属（用户 / 主会话 / 子代理） */
  owner?: BrowserTabOwner;
  /** 该页签是否正被用户暂停 */
  paused?: boolean;
  /** 该页签 3 秒内是否有 AI 指令 */
  ai?: boolean;
  /** 非用户页签的来源摘要（供现有标签栏区分样式） */
  child?: { session: string; caller: string };
}

/** 服务端 cosyee_tabs 消息：全部可见页签与当前查看页签 */
export interface ServerTabsState {
  viewing: string | null;
  tabs: StreamTab[];
}

const NO_SERVER_TABS: ServerTabsState = { viewing: null, tabs: [] };

function parseOwner(raw: unknown): BrowserTabOwner | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  if (o.kind !== 'user' && o.kind !== 'session' && o.kind !== 'delegate') return undefined;
  if (typeof o.caller !== 'string' || typeof o.label !== 'string') return undefined;
  return {
    kind: o.kind,
    caller: o.caller,
    label: o.label,
    ...(typeof o.sessionId === 'string' ? { sessionId: o.sessionId } : {}),
  };
}

export function parseServerTabs(m: Record<string, unknown>): ServerTabsState {
  const tabs = Array.isArray(m.tabs)
    ? (m.tabs as Record<string, unknown>[]).flatMap((t) => {
        if (!t || typeof t.targetId !== 'string' || !TARGET_ID.test(t.targetId)) return [];
        const base = parseTabs([t])[0];
        if (!base) return [];
        const owner = parseOwner(t.owner);
        const child = owner && owner.kind !== 'user' ? { session: owner.caller, caller: owner.caller } : undefined;
        return [
          {
            ...base,
            ...(owner ? { owner } : {}),
            paused: t.paused === true,
            ai: t.ai === true,
            ...(child ? { child } : {}),
          },
        ];
      })
    : [];
  return { viewing: typeof m.viewing === 'string' ? m.viewing : null, tabs };
}

/** 把 cosyee_tabs 全量列表与推流 tabs 的 favicon/loading 合并 */
export function mergeServerTabs(main: StreamTab[], s: ServerTabsState): StreamTab[] {
  if (!s.tabs.length) return main;
  const byId = new Map(main.map((t) => [t.targetId, t]));
  return s.tabs.map((t) => {
    const extra = byId.get(t.targetId);
    if (!extra) return t;
    return {
      ...t,
      ...(t.favicon ?? extra.favicon ? { favicon: t.favicon ?? extra.favicon } : {}),
      ...(extra.loading ? { loading: true } : {}),
    };
  });
}

const TARGET_ID = /^[0-9A-F]{32}$/i;

export function parseTabs(raw: unknown[]): StreamTab[] {
  return (raw as Record<string, unknown>[])
    .filter((t) => t && (t.type === undefined || t.type === 'page') && typeof t.targetId === 'string' && TARGET_ID.test(t.targetId))
    .map((t) => ({
      targetId: String(t.targetId),
      url: typeof t.url === 'string' ? t.url : '',
      title: typeof t.title === 'string' ? t.title : '',
      active: t.active === true,
      ...(typeof t.favicon === 'string' && t.favicon ? { favicon: t.favicon } : {}),
      ...(t.loading === true ? { loading: true } : {}),
    }));
}

export type TitleMap = Map<string, { url: string; title: string; favicon?: string }>;

/** 用服务端取到的真标题盖掉占位标题；地址变了的说明跳走了，不用旧标题 */
export function applyTitles(list: StreamTab[], titles: TitleMap): StreamTab[] {
  let changed = false;
  const out = list.map((t) => {
    const k = titles.get(t.targetId);
    if (!k || k.url !== t.url) return t;
    const title = k.title || t.title;
    const favicon = t.favicon ?? k.favicon;
    if (title === t.title && favicon === t.favicon) return t;
    changed = true;
    return { ...t, title, ...(favicon ? { favicon } : {}) };
  });
  return changed ? out : list;
}

/** 虚拟机浏览器准备期间只有 display 与 progress，其余字段用默认值补齐 */
export type StreamStatus = Omit<BrowserStateMsg, 'type'> & { progress?: string };
const EMPTY_STATUS = { viewing: null, paused: false, tabOwner: null, ai: { active: false } };

export interface BrowserStream {
  state: StreamState;
  /** 断线后下一次自动重连还有几秒（state = reconnecting 时） */
  retryIn: number | null;
  error: string | null;
  /** 当前帧对应的页面视口（CSS 像素）；还没收到帧时为 null */
  page: PageSize | null;
  /** 活动标签页 */
  tab: { url: string; title: string } | null;
  /** 所有标签页（活动页的地址跟着 url 消息更新） */
  tabs: StreamTab[];
  /** 服务端的 cosyee_state；还没收到时为 null */
  status: StreamStatus | null;
  /** 等用户回答的原生界面，按到达顺序 */
  overlays: BrowserOverlay[];
  /** 本地先收起一个弹层（已回答） */
  dropOverlay: (id: string) => void;
  send: (msg: object) => void;
  /** 立刻重连（清掉退避计时） */
  reconnect: () => void;
}

function decodeBase64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export interface StreamOptions {
  /** state = 不要画面（本机窄栏） */
  view?: 'full' | 'state';
  /** 当前主会话 id（首次打开面板优先显示该会话的当前页签） */
  sessionId?: string | null;
  /** 本机抓取元素的结果 */
  onPicked?: (r: BrowserPickResult) => void;
}

const OVERLAY_TYPES = new Set(['cosyee_dialog', 'cosyee_select', 'cosyee_file', 'cosyee_auth']);

export function useBrowserStream(canvasRef: RefObject<HTMLCanvasElement>, profile: string, enabled: boolean, opts: StreamOptions = {}): BrowserStream {
  const view = opts.view ?? 'full';
  const [state, setState] = useState<StreamState>('connecting');
  const [retryIn, setRetryIn] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState<PageSize | null>(null);
  const [tab, setTab] = useState<{ url: string; title: string } | null>(null);
  const [tabs, setTabs] = useState<StreamTab[]>([]);
  const [serverTabs, setServerTabs] = useState<ServerTabsState>(NO_SERVER_TABS);
  const [status, setStatus] = useState<StreamStatus | null>(null);
  const [overlays, setOverlays] = useState<BrowserOverlay[]>([]);
  const [nonce, setNonce] = useState(0);
  const wsRef = useRef<WebSocket | null>(null);
  const titlesRef = useRef<TitleMap>(new Map());
  const pickedRef = useRef(opts.onPicked);
  pickedRef.current = opts.onPicked;
  const sessionIdRef = useRef(opts.sessionId ?? null);
  sessionIdRef.current = opts.sessionId ?? null;
  // 已告诉服务端的会话：只在首次连接（或换身份后）随地址带上；断线重连不再带，免得把用户手动切到的页签又切回去
  const toldRef = useRef<{ profile: string; session: string | null } | null>(null);
  const attemptRef = useRef(0);

  // 换身份 / 换视图：旧画面、地址、弹层不再属于当前身份
  useEffect(() => {
    attemptRef.current = 0;
    setPage(null);
    setTab(null);
    setTabs([]);
    setServerTabs(NO_SERVER_TABS);
    setStatus(null);
    setOverlays([]);
    titlesRef.current = new Map();
  }, [profile, view]);

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let tick: ReturnType<typeof setInterval> | null = null;
    setState('connecting');
    setRetryIn(null);
    setError(null);
    const first = toldRef.current?.profile !== profile;
    const ws = new WebSocket(api.browserStreamUrl(profile, view, first ? sessionIdRef.current : null));
    if (first) toldRef.current = { profile, session: sessionIdRef.current };
    wsRef.current = ws;
    // 只画最新帧：收到就 ack（不等画完，免得服务端串行等待），正在画时新到的帧覆盖 latest，旧帧直接丢
    let latest: { data: string; meta: Record<string, unknown> | undefined } | null = null;
    let drawing = false;

    const drawLatest = (): void => {
      const f = latest;
      latest = null;
      if (!f || !alive) {
        drawing = false;
        return;
      }
      drawing = true;
      createImageBitmap(new Blob([decodeBase64(f.data)], { type: 'image/jpeg' }))
        .then((bmp) => {
          const c = canvasRef.current;
          if (alive && c) {
            if (c.width !== bmp.width || c.height !== bmp.height) {
              c.width = bmp.width;
              c.height = bmp.height;
            }
            c.getContext('2d')?.drawImage(bmp, 0, 0);
            // 页面尺寸以帧 metadata 为准（截屏可能按面板缩小，位图尺寸≠页面 CSS 尺寸），坐标换算依赖它
            const w = Number(f.meta?.deviceWidth);
            const h = Number(f.meta?.deviceHeight);
            if (w > 0 && h > 0) setPage((p) => (p && p.width === w && p.height === h ? p : { width: w, height: h }));
          }
          bmp.close();
        })
        .catch(() => { /* 坏帧：跳过 */ })
        .finally(drawLatest);
    };

    // 推流页是否对用户可见：全部隐藏时服务端停推画面（弹层照常）
    const sendVisible = () => {
      if (alive && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'cast_visible', visible: !document.hidden }));
    };
    if (view === 'full') document.addEventListener('visibilitychange', sendVisible);

    ws.onopen = () => {
      if (!alive) return;
      attemptRef.current = 0;
      setState('open');
      if (view === 'full') sendVisible();
      // 断线期间换了会话：补告一次
      if (toldRef.current && sessionIdRef.current !== toldRef.current.session) {
        ws.send(JSON.stringify({ type: 'session_context', sessionId: sessionIdRef.current }));
        toldRef.current = { profile, session: sessionIdRef.current };
      }
    };
    ws.onclose = () => {
      if (!alive) return;
      // 断线：弹层的回答发不出去了，本地先清掉（服务端不补发，未回答的弹层随页面超时或重新触发）
      setOverlays([]);
      const wait = RETRY_MS[Math.min(attemptRef.current, RETRY_MS.length - 1)]!;
      attemptRef.current++;
      const due = Date.now() + wait;
      setState('reconnecting');
      setRetryIn(Math.ceil(wait / 1000));
      tick = setInterval(() => setRetryIn(Math.max(0, Math.ceil((due - Date.now()) / 1000))), 500);
      timer = setTimeout(() => setNonce((n) => n + 1), wait);
    };
    ws.onmessage = (ev) => {
      if (!alive || typeof ev.data !== 'string') return;
      let m: Record<string, unknown>;
      try {
        m = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        return;
      }
      if (m.type === 'frame' && typeof m.data === 'string') {
        ws.send(JSON.stringify({ type: 'ack', seq: m.seq }));
        latest = { data: m.data, meta: m.metadata as Record<string, unknown> | undefined };
        if (!drawing) drawLatest();
      } else if (m.type === 'tabs' && Array.isArray(m.tabs)) {
        const list = applyTitles(parseTabs(m.tabs), titlesRef.current);
        setTabs(list);
        const t = list.find((x) => x.active);
        if (t) setTab({ url: t.url, title: t.title });
      } else if (m.type === 'url' && typeof m.url === 'string') {
        // 主框架跳转（含重定向、pushState）：不经命令的跳转只有这条消息，没有 tabs
        const u = m.url;
        setTab((t) => (t && t.url === u ? t : { url: u, title: t?.title ?? '' }));
        // 跳走了：旧标题不再对应，等 cosyee_titles 送来新的
        setTabs((list) =>
          applyTitles(list.some((x) => x.active && x.url !== u) ? list.map((x) => (x.active ? { ...x, url: u, title: '' } : x)) : list, titlesRef.current),
        );
      } else if (m.type === 'cosyee_titles' && Array.isArray(m.tabs)) {
        const map: TitleMap = new Map(parseTabs(m.tabs).map((t) => [t.targetId, { url: t.url, title: t.title, ...(t.favicon ? { favicon: t.favicon } : {}) }]));
        titlesRef.current = map;
        setTabs((list) => applyTitles(list, map));
      } else if (m.type === 'cosyee_tabs') {
        setServerTabs(parseServerTabs(m));
        // 已有页签列表：准备阶段结束
        setStatus((s) => (s?.progress ? { ...s, progress: undefined } : s));
      } else if (m.type === 'cosyee_state') {
        const { type: _t, ...rest } = m as unknown as BrowserStateMsg & StreamStatus;
        setStatus({ ...EMPTY_STATUS, ...rest });
      } else if (typeof m.type === 'string' && OVERLAY_TYPES.has(m.type) && typeof m.id === 'string') {
        const o = m as unknown as BrowserOverlay;
        setOverlays((list) => [...list.filter((x) => x.id !== o.id), o]);
      } else if (m.type === 'cosyee_dismiss' && typeof m.id === 'string') {
        const id = m.id;
        setOverlays((list) => list.filter((x) => x.id !== id));
      } else if (m.type === 'cosyee_picked' && m.result && typeof m.result === 'object') {
        pickedRef.current?.(m.result as BrowserPickResult);
      } else if (m.type === 'cosyee_error') {
        setError(typeof m.message === 'string' ? m.message : '浏览器出错了');
      }
    };
    return () => {
      alive = false;
      latest = null;
      if (view === 'full') document.removeEventListener('visibilitychange', sendVisible);
      if (timer) clearTimeout(timer);
      if (tick) clearInterval(tick);
      wsRef.current = null;
      ws.close();
    };
  }, [canvasRef, profile, view, enabled, nonce]);

  // 活动页的真标题到了：同步给 tab（同一个地址才同步）
  useEffect(() => {
    const a = tabs.find((x) => x.active);
    if (a?.title) setTab((t) => (t && t.url === a.url && t.title !== a.title ? { url: a.url, title: a.title } : t));
  }, [tabs]);

  const send = useCallback((msg: object) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }, []);
  const reconnect = useCallback(() => {
    attemptRef.current = 0;
    setNonce((n) => n + 1);
  }, []);
  const dropOverlay = useCallback((id: string) => setOverlays((list) => list.filter((x) => x.id !== id)), []);

  useEffect(() => {
    const ws = wsRef.current;
    const told = toldRef.current;
    if (ws?.readyState === WebSocket.OPEN && told && told.session !== sessionIdRef.current) {
      ws.send(JSON.stringify({ type: 'session_context', sessionId: sessionIdRef.current }));
      toldRef.current = { profile: told.profile, session: sessionIdRef.current };
    }
  }, [opts.sessionId]);

  const allTabs = useMemo(() => applyTitles(mergeServerTabs(tabs, serverTabs), titlesRef.current), [tabs, serverTabs]);
  const shownTab = useMemo(() => {
    const a = serverTabs.tabs.find((t) => t.active);
    return a ? { url: a.url, title: a.title } : tab;
  }, [tab, serverTabs]);

  return { state, retryIn, error, page, tab: shownTab, tabs: allTabs, status, overlays, dropOverlay, send, reconnect };
}
