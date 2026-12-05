// 内置浏览器画面：连 /api/browser/stream（服务端转发 agent-browser 的推流），把 JPEG 帧画到 canvas，每画完一帧回 ack。
// 推流消息：status（视口）、tabs（标签页：取活动页的地址 / 标题）、frame（base64 JPEG + 页面尺寸），cosyee_error 是服务端自己的错误，
// cosyee_window 表示这个身份切到了独立的登录窗口（服务端随后断开推流），
// cosyee_titles 是服务端从 Chrome 取的标签页真标题（tabs 消息里的标题只是去掉协议的地址）。
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { api } from '../../core/api';
import type { PageSize } from './input';

export type StreamState = 'connecting' | 'open' | 'closed';

/** 推流里的一个标签页（只留页面） */
export interface StreamTab {
  targetId: string;
  url: string;
  title: string;
  active: boolean;
  /** 委派子代理的浏览器会话开的标签页（面板上标成「子代理」）；点它只切换看的画面，不动子代理自己的标签页 */
  child?: { session: string; caller: string };
}

/** 服务端 cosyee_children 消息：子代理的标签页；viewing = 面板正在看的子会话；main = 看子会话时主会话自己的标签页（推流不再带它） */
export interface ChildrenState {
  viewing: string | null;
  tabs: StreamTab[];
  main: StreamTab[] | null;
}

const NO_CHILDREN: ChildrenState = { viewing: null, tabs: [], main: null };

export function parseChildren(m: Record<string, unknown>): ChildrenState {
  const tabs = Array.isArray(m.tabs)
    ? (m.tabs as Record<string, unknown>[]).flatMap((t) =>
        t && typeof t.targetId === 'string' && TARGET_ID.test(t.targetId) && typeof t.session === 'string'
          ? [{ ...parseTabs([t])[0]!, child: { session: t.session, caller: typeof t.caller === 'string' ? t.caller : '' } }]
          : [],
      )
    : [];
  return { viewing: typeof m.viewing === 'string' ? m.viewing : null, tabs, main: Array.isArray(m.main) ? parseTabs(m.main.map((t) => ({ type: 'page', ...(t as object) }))) : null };
}

/** 推流的主会话标签页 + 子代理标签页 → 标签栏用的列表（看子会话时主会话的标签页都不是活动页） */
export function mergeChildTabs(main: StreamTab[], c: ChildrenState): StreamTab[] {
  if (!c.tabs.length) return main;
  const base = c.viewing ? (c.main ?? main).map((t) => (t.active ? { ...t, active: false } : t)) : main;
  return [...base, ...c.tabs];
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
    }));
}

export type TitleMap = Map<string, { url: string; title: string }>;

/** 用服务端取到的真标题盖掉占位标题；地址变了的说明跳走了，不用旧标题 */
export function applyTitles(list: StreamTab[], titles: TitleMap): StreamTab[] {
  let changed = false;
  const out = list.map((t) => {
    const k = titles.get(t.targetId);
    if (!k || k.url !== t.url || !k.title || k.title === t.title) return t;
    changed = true;
    return { ...t, title: k.title };
  });
  return changed ? out : list;
}

export interface BrowserStream {
  state: StreamState;
  error: string | null;
  /** 当前帧对应的页面视口（CSS 像素）；还没收到帧时为 null */
  page: PageSize | null;
  /** 活动标签页 */
  tab: { url: string; title: string } | null;
  /** 所有标签页（活动页的地址跟着 url 消息更新） */
  tabs: StreamTab[];
  /** 服务端说这个身份正在登录窗口里 */
  windowed: boolean;
  send: (msg: object) => void;
  reconnect: () => void;
}

function decodeBase64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function useBrowserStream(canvasRef: RefObject<HTMLCanvasElement>, profile: string, enabled: boolean): BrowserStream {
  const [state, setState] = useState<StreamState>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [page, setPage] = useState<PageSize | null>(null);
  const [tab, setTab] = useState<{ url: string; title: string } | null>(null);
  const [tabs, setTabs] = useState<StreamTab[]>([]);
  const [children, setChildren] = useState<ChildrenState>(NO_CHILDREN);
  const [windowed, setWindowed] = useState(false);
  const [nonce, setNonce] = useState(0);
  const wsRef = useRef<WebSocket | null>(null);
  const titlesRef = useRef<TitleMap>(new Map());

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    setState('connecting');
    setError(null);
    setWindowed(false);
    // 换身份：旧画面和地址不再属于当前身份
    setPage(null);
    setTab(null);
    setTabs([]);
    setChildren(NO_CHILDREN);
    titlesRef.current = new Map();
    const ws = new WebSocket(api.browserStreamUrl(profile));
    wsRef.current = ws;
    let drawing = Promise.resolve();

    const draw = (seq: unknown, data: string, meta: Record<string, unknown> | undefined): Promise<void> =>
      createImageBitmap(new Blob([decodeBase64(data)], { type: 'image/jpeg' }))
        .then((bmp) => {
          const c = canvasRef.current;
          if (alive && c) {
            if (c.width !== bmp.width || c.height !== bmp.height) {
              c.width = bmp.width;
              c.height = bmp.height;
            }
            c.getContext('2d')?.drawImage(bmp, 0, 0);
            const w = Number(meta?.deviceWidth);
            const h = Number(meta?.deviceHeight);
            if (w > 0 && h > 0) setPage((p) => (p && p.width === w && p.height === h ? p : { width: w, height: h }));
          }
          bmp.close();
        })
        .catch(() => { /* 坏帧：跳过 */ })
        .finally(() => {
          if (alive && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ack', seq }));
        });

    ws.onopen = () => alive && setState('open');
    ws.onclose = () => alive && setState('closed');
    ws.onmessage = (ev) => {
      if (!alive || typeof ev.data !== 'string') return;
      let m: Record<string, unknown>;
      try {
        m = JSON.parse(ev.data) as Record<string, unknown>;
      } catch {
        return;
      }
      if (m.type === 'frame' && typeof m.data === 'string') {
        const { seq, data } = m;
        const meta = m.metadata as Record<string, unknown> | undefined;
        drawing = drawing.then(() => draw(seq, data, meta)); // 按顺序画
      } else if (m.type === 'tabs' && Array.isArray(m.tabs)) {
        const list = applyTitles(parseTabs(m.tabs), titlesRef.current);
        setTabs(list);
        const t = list.find((x) => x.active);
        if (t) setTab({ url: t.url, title: t.title });
      } else if (m.type === 'url' && typeof m.url === 'string') {
        // 主框架跳转（含重定向、pushState）：不经 agent-browser 命令的跳转只有这条消息，没有 tabs
        const u = m.url;
        setTab((t) => (t && t.url === u ? t : { url: u, title: t?.title ?? '' }));
        // 跳走了：旧标题不再对应，等 cosyee_titles 送来新的
        setTabs((list) =>
          applyTitles(list.some((x) => x.active && x.url !== u) ? list.map((x) => (x.active ? { ...x, url: u, title: '' } : x)) : list, titlesRef.current),
        );
      } else if (m.type === 'cosyee_titles' && Array.isArray(m.tabs)) {
        const map: TitleMap = new Map(parseTabs(m.tabs).map((t) => [t.targetId, { url: t.url, title: t.title }]));
        titlesRef.current = map;
        setTabs((list) => applyTitles(list, map));
      } else if (m.type === 'cosyee_children') {
        setChildren(parseChildren(m));
      } else if (m.type === 'cosyee_window') {
        setWindowed(true);
      } else if (m.type === 'cosyee_error') {
        setError(typeof m.message === 'string' ? m.message : '浏览器出错了');
      }
    };
    return () => {
      alive = false;
      wsRef.current = null;
      ws.close();
    };
  }, [canvasRef, profile, enabled, nonce]);

  // 活动页的真标题到了：同步给 tab（同一个地址才同步）
  useEffect(() => {
    const a = tabs.find((x) => x.active);
    if (a?.title) setTab((t) => (t && t.url === a.url && t.title !== a.title ? { url: a.url, title: a.title } : t));
  }, [tabs]);

  const send = useCallback((msg: object) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }, []);
  const reconnect = useCallback(() => setNonce((n) => n + 1), []);

  const allTabs = useMemo(() => mergeChildTabs(tabs, children), [tabs, children]);
  const shownTab = useMemo(() => {
    const a = children.viewing ? children.tabs.find((t) => t.active) : null;
    return a ? { url: a.url, title: a.title } : tab;
  }, [tab, children]);

  return { state, error, page, tab: shownTab, tabs: allTabs, windowed, send, reconnect };
}
