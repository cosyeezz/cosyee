// 通用面板独立窗口（只在桌面客户端：Tauri titlebar.js 注入的 __cosyeePanelWindow）。
// 独立窗口加载同源的 /?panel=<name>[&...]，由 PanelWindowApp 按注册表渲染对应面板；原生窗口由 panelwin.rs 创建。
// 两个窗口之间用同源的 BroadcastChannel（`cosyee-panel-<name>`）通信：
//   独立窗口 → 主窗口：hello（每 HELLO_MS 一次，表示还开着）、bye（页面关掉）、dock（放回应用内）、close（关窗，不改偏好）、open-browser（转发内置浏览器打开链接）
//   主窗口 → 独立窗口：ping（主窗口刚加载，请马上回 hello）、pong（回复 hello，确认主窗口在线）、host-bye（主窗口离开）、open（附 payload，通知独立窗口切状态）、ack（回复 dock / close）
// 不靠 bye 判断窗口关没关（系统直接关窗口时页面不一定来得及发），超过 ALIVE_MS 没收到 hello 就当已经关了。

export const PANEL_WINDOW_PARAM = 'panel';
/** 面板独立窗口偏好键前缀（`cz-popout-<name>`，切服务器时由 titlebar.js CARRY 带走） */
export const POPOUT_PREF_PREFIX = 'cz-popout-';
const CHANNEL_PREFIX = 'cosyee-panel-';
export const HELLO_MS = 2000;
export const ALIVE_MS = 5000;
const ACK_MS = 1500;

const VALID_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const WEB_URL = /^https?:\/\//i;

export interface PanelWindowOptions {
  query?: Record<string, string>;
  title?: string;
  width?: number;
  height?: number;
  minWidth?: number;
  minHeight?: number;
}

/** 桌面壳提供的原生面板独立窗口操作；普通网页和移动端没有 */
export interface PanelWindowBridge {
  /** 打开或聚焦指定面板的独立窗口；已存在时不重载页面 */
  open(name: string, opts?: PanelWindowOptions): Promise<void>;
  close(name: string): Promise<void>;
}

export type PanelWindowMessage =
  | { type: 'hello'; tab?: string }
  | { type: 'bye' }
  | { type: 'ping' }
  | { type: 'pong' }
  | { type: 'host-bye' }
  | { type: 'open'; payload?: unknown }
  | { type: 'open-browser'; url: string; profile?: string }
  | { type: 'dock'; id: string }
  | { type: 'close'; id: string }
  | { type: 'ack'; id: string; ok: boolean };

export function isValidPanelName(name: string): boolean {
  return VALID_NAME.test(name);
}

export function panelWindowBridge(): PanelWindowBridge | null {
  return window.cosyeeDesktop?.panelWindow ?? window.__cosyeePanelWindow ?? null;
}

export function hasPanelWindowBridge(): boolean {
  return panelWindowBridge() !== null;
}

/** 当前页若为面板独立窗口（/?panel=<name>），返回合法的面板名，否则返回 null */
export function panelWindowPage(search: string = location.search): string | null {
  const name = new URLSearchParams(search).get(PANEL_WINDOW_PARAM);
  return name && isValidPanelName(name) ? name : null;
}

/** 构造同源的面板独立窗口地址（可附额外查询参数） */
export function panelWindowUrl(
  name: string,
  query?: Record<string, string | null | undefined>,
  base: string = location.href,
): string {
  const u = new URL('/', base);
  u.searchParams.set(PANEL_WINDOW_PARAM, name);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (k !== PANEL_WINDOW_PARAM && v != null && v !== '') u.searchParams.set(k, v);
    }
  }
  return u.toString();
}

export function mailWindowRedirect(search: string): string | null {
  const params = new URLSearchParams(search);
  if (params.get('panel') !== 'mail') return null;
  return panelWindowUrl('vault', { tab: 'mail', message: params.get('message'), digest: params.get('digest') });
}

export function openPanelWindow(name: string, opts?: PanelWindowOptions): Promise<void> {
  const bridge = panelWindowBridge();
  if (!bridge) return Promise.reject(new Error('当前环境不支持独立窗口'));
  if (name === 'mail') return bridge.open('vault', { ...opts, query: { ...opts?.query, tab: 'mail' } });
  return bridge.open(name, opts);
}

export function closePanelWindow(name: string): Promise<void> {
  const bridge = panelWindowBridge();
  if (!bridge) return Promise.resolve();
  return bridge.close(name === 'mail' ? 'vault' : name);
}

export function popoutPrefKey(name: string): string {
  return `${POPOUT_PREF_PREFIX}${name}`;
}

export function getPopoutPref(name: string): boolean {
  try {
    return localStorage.getItem(popoutPrefKey(name)) === '1';
  } catch {
    return false;
  }
}

export function setPopoutPref(name: string, on: boolean): void {
  try {
    if (on) localStorage.setItem(popoutPrefKey(name), '1');
    else localStorage.removeItem(popoutPrefKey(name));
  } catch {
    /* 隐私模式或存储不可用时忽略 */
  }
}

const str = (v: unknown): v is string => typeof v === 'string';

/** 只认格式正确的消息 */
export function parsePanelWindowMessage(data: unknown): PanelWindowMessage | null {
  if (!data || typeof data !== 'object') return null;
  const m = data as Record<string, unknown>;
  switch (m.type) {
    case 'hello':
      return str(m.tab) ? { type: 'hello', tab: m.tab } : { type: 'hello' };
    case 'bye':
    case 'ping':
    case 'pong':
    case 'host-bye':
      return { type: m.type };
    case 'open':
      return 'payload' in m ? { type: 'open', payload: m.payload } : { type: 'open' };
    case 'open-browser':
      if (!str(m.url) || !WEB_URL.test(m.url)) return null;
      return str(m.profile) && m.profile
        ? { type: 'open-browser', url: m.url, profile: m.profile }
        : { type: 'open-browser', url: m.url };
    case 'dock':
      return str(m.id) ? { type: 'dock', id: m.id } : null;
    case 'close':
      return str(m.id) ? { type: 'close', id: m.id } : null;
    case 'ack':
      return str(m.id) && typeof m.ok === 'boolean' ? { type: 'ack', id: m.id, ok: m.ok } : null;
    default:
      return null;
  }
}

export function openPanelWindowChannel(name: string): BroadcastChannel | null {
  return typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(`${CHANNEL_PREFIX}${name}`);
}

let seq = 0;
/** 非安全上下文（tailnet 的 http 地址）没有 crypto.randomUUID */
const newId = () => `${Date.now().toString(36)}-${(++seq).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/** 发一条要主窗口回复的消息（dock / close），等 ack；主窗口不在或超时返回 false */
export function requestPanelWindow(
  ch: BroadcastChannel,
  msg: { type: 'dock' } | { type: 'close' },
  timeoutMs = ACK_MS,
): Promise<boolean> {
  const id = newId();
  return new Promise((resolve) => {
    const done = (ok: boolean) => {
      window.clearTimeout(t);
      ch.removeEventListener('message', on);
      resolve(ok);
    };
    const on = (e: MessageEvent) => {
      const m = parsePanelWindowMessage(e.data);
      if (m?.type === 'ack' && m.id === id) done(m.ok);
    };
    const t = window.setTimeout(() => done(false), timeoutMs);
    ch.addEventListener('message', on);
    ch.postMessage({ ...msg, id });
  });
}
