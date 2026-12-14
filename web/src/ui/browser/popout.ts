// 内置浏览器弹出成独立窗口（只在桌面端：Electron 桌面版、Tauri 客户端）。
// 弹出窗口加载同一个网页的 /?browser=1，只渲染浏览器面板；原生窗口由桌面壳创建：
//   Electron：preload 暴露的 cosyeeDesktop.browserWindow；Tauri：titlebar.js 注入的 __cosyeeBrowserWindow。
// 两个窗口之间用同源的 BroadcastChannel 通信：
//   弹出窗口 → 主窗口：hello（每 HELLO_MS 一次，表示还开着）、bye（页面关掉）、pick（抓到的元素）、dock（停靠回主窗口）
//   主窗口 → 弹出窗口：ping（主窗口刚加载，请马上回 hello）、link（应用里点的链接）、ack（回复 pick / dock）
// 不靠 bye 判断窗口关没关（系统直接关窗口时页面不一定来得及发），超过 ALIVE_MS 没收到 hello 就当已经关了。

export const POPOUT_PARAM = 'browser';
/** 弹出窗口刚打开时要跳转的地址 */
export const POPOUT_OPEN_PARAM = 'open';
const CHANNEL = 'cosyee-browser-window';
export const HELLO_MS = 2000;
export const ALIVE_MS = 5000;
const ACK_MS = 1500;

export interface BrowserFocus {
  profile: string;
  targetId: string;
  seq: number;
}

export type PopoutMessage =
  | { type: 'hello' }
  | { type: 'login'; id?: string }
  | { type: 'bye' }
  | { type: 'ping' }
  | { type: 'focus'; profile: string; targetId: string }
  | { type: 'link'; url: string; profile?: string }
  | { type: 'pick'; id: string; text: string }
  | { type: 'dock'; id: string }
  | { type: 'ack'; id: string; ok: boolean };

/** 桌面壳提供的原生窗口操作；普通网页里没有 */
export interface BrowserWindowBridge {
  /** 打开弹出窗口（url 是 popoutUrl() 的结果）；已经开着就切到前面，不换地址 */
  open(url: string): Promise<void>;
  close(): Promise<void>;
}

export function browserWindowBridge(): BrowserWindowBridge | null {
  return window.cosyeeDesktop?.browserWindow ?? window.__cosyeeBrowserWindow ?? null;
}

const WEB_URL = /^https?:\/\//i;

export function isPopoutPage(search: string = location.search): boolean {
  return new URLSearchParams(search).get(POPOUT_PARAM) === '1';
}

/** 弹出窗口的地址：和当前页面同源，可带一个打开后要跳转的网址 */
export function popoutUrl(link?: string | null, base: string = location.href, profile?: string): string {
  const u = new URL('/', base);
  u.searchParams.set(POPOUT_PARAM, '1');
  if (link && WEB_URL.test(link)) u.searchParams.set(POPOUT_OPEN_PARAM, link);
  if (profile) u.searchParams.set('profile', profile);
  return u.toString();
}

/** 弹出窗口地址里带的初始网址 */
export function popoutInitialLink(search: string = location.search): string | null {
  const u = new URLSearchParams(search).get(POPOUT_OPEN_PARAM);
  return u && WEB_URL.test(u) ? u : null;
}

const str = (v: unknown): v is string => typeof v === 'string';

/** 只认格式正确的消息 */
export function parseMessage(data: unknown): PopoutMessage | null {
  if (!data || typeof data !== 'object') return null;
  const m = data as Record<string, unknown>;
  switch (m.type) {
    case 'login':
      return str(m.id) ? { type: 'login', id: m.id } : { type: 'login' };
    case 'hello':
    case 'bye':
    case 'ping':
      return { type: m.type };
    case 'focus':
      return str(m.profile) && str(m.targetId) ? { type: 'focus', profile: m.profile, targetId: m.targetId } : null;
    case 'link':
      return str(m.url) && WEB_URL.test(m.url) ? { type: 'link', url: m.url, profile: str(m.profile) ? m.profile : undefined } : null;
    case 'pick':
      return str(m.id) && str(m.text) ? { type: 'pick', id: m.id, text: m.text } : null;
    case 'dock':
      return str(m.id) ? { type: 'dock', id: m.id } : null;
    case 'ack':
      return str(m.id) && typeof m.ok === 'boolean' ? { type: 'ack', id: m.id, ok: m.ok } : null;
    default:
      return null;
  }
}

export function openChannel(): BroadcastChannel | null {
  return typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(CHANNEL);
}

let seq = 0;
/** 非安全上下文（tailnet 的 http 地址）没有 crypto.randomUUID */
const newId = () => `${Date.now().toString(36)}-${(++seq).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/** 发一条要主窗口回复的消息（pick / dock），等 ack；主窗口不在或超时返回 false */
export function request(ch: BroadcastChannel, msg: { type: 'pick'; text: string } | { type: 'dock' }, timeoutMs = ACK_MS): Promise<boolean> {
  const id = newId();
  return new Promise((resolve) => {
    const done = (ok: boolean) => {
      window.clearTimeout(t);
      ch.removeEventListener('message', on);
      resolve(ok);
    };
    const on = (e: MessageEvent) => {
      const m = parseMessage(e.data);
      if (m?.type === 'ack' && m.id === id) done(m.ok);
    };
    const t = window.setTimeout(() => done(false), timeoutMs);
    ch.addEventListener('message', on);
    ch.postMessage({ ...msg, id });
  });
}
