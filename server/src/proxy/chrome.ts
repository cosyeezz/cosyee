// 内置 Chrome 的代理与防泄露：启动参数、CDP 时区/语言覆盖。
import { DEFAULT_DIRECT_DOMAINS, acceptLanguageOf } from '@cosyee/shared';
import { localeOf } from './exit.js';
import { getProxyRuntime, proxyActive, type ProxyRuntime } from './runtime.js';

/** 代理生效时追加的 Chrome 启动参数；未生效返回空数组 */
export function chromeProxyArgs(rt: ProxyRuntime = getProxyRuntime()): string[] {
  if (rt.mode === 'off') return [];
  const bypass = ['<local>', ...rt.directCidrs, ...DEFAULT_DIRECT_DOMAINS.map((d) => (d.startsWith('.') ? `*${d}` : d))];
  const exclude = ['localhost', '127.0.0.1', '[::1]', ...rt.directCidrs, ...DEFAULT_DIRECT_DOMAINS.flatMap((d) => {
    const bare = d.replace(/^\./, '');
    return [bare, `*.${bare}`];
  })];
  const rules = ['MAP * ~NOTFOUND', ...[...new Set(exclude)].map((e) => `EXCLUDE ${e}`)].join(' , ');
  return [
    `--proxy-server=http://127.0.0.1:${rt.gatewayPort ?? 1}`,
    `--proxy-bypass-list=${bypass.join(';')}`,
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--disable-quic',
    `--host-resolver-rules=${rules}`,
  ];
}

/** 启动参数签名：运行中的 Chrome 与当前设置不一致时提示重启 */
export function chromeProxySig(rt: ProxyRuntime = getProxyRuntime()): string {
  return chromeProxyArgs(rt).join('\n');
}

export interface CdpOverrides {
  timezoneId: string | null;
  /** 指定语言或跟随出口探测结果 */
  locale: string | null;
  acceptLanguage: string | null;
}

/** 当前应下发的 CDP 覆盖；代理未生效或无可用覆盖返回 null */
export function cdpOverrides(rt: ProxyRuntime = getProxyRuntime()): CdpOverrides | null {
  if (!proxyActive(rt)) return null;
  const tz = rt.exit?.timezone || null;
  if (rt.browserLang !== 'auto') {
    return { timezoneId: tz, locale: rt.browserLang, acceptLanguage: acceptLanguageOf(rt.browserLang) };
  }
  const lang = rt.exit?.acceptLanguage || null;
  if (!tz && !lang) return null;
  return { timezoneId: tz, locale: lang ? localeOf(lang) : null, acceptLanguage: lang };
}

type Send = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

/** 对一个已附着的 page session 下发覆盖；userAgent 为当前 UA（Network.setUserAgentOverride 必填） */
export async function applyCdpOverrides(send: Send, ov: CdpOverrides, userAgent: string | null): Promise<void> {
  const tasks: Promise<unknown>[] = [];
  if (ov.timezoneId) tasks.push(send('Emulation.setTimezoneOverride', { timezoneId: ov.timezoneId }));
  if (ov.locale) tasks.push(send('Emulation.setLocaleOverride', { locale: ov.locale }));
  if (ov.acceptLanguage && userAgent) tasks.push(send('Network.setUserAgentOverride', { userAgent, acceptLanguage: ov.acceptLanguage }));
  await Promise.allSettled(tasks);
}

/** 某个 page session 上已下发过哪些覆盖（决定切换时要不要清除） */
export interface AppliedOverrides {
  tz: boolean;
  locale: boolean;
  ua: boolean;
}
export const NONE_APPLIED: AppliedOverrides = { tz: false, locale: false, ua: false };

/**
 * 把一个 session 的覆盖同步到期望状态 ov（null = 全部撤销），返回新的已下发状态。
 * 只清除自己下发过的项：从未下发过的 session 在代理关闭时不发任何命令。
 * Accept-Language 的撤销方式：用同一个真实 UA 再发一次 Network.setUserAgentOverride 且不带 acceptLanguage——
 * UA 不变（headless 仍是 --user-agent 的 headlessUa），Accept-Language 回到启动参数 --accept-lang 的默认值。
 */
export async function syncCdpOverrides(
  send: Send,
  ov: CdpOverrides | null,
  prev: AppliedOverrides,
  getUa: () => Promise<string | null>,
): Promise<AppliedOverrides> {
  const next: AppliedOverrides = { tz: false, locale: false, ua: false };
  const tasks: Promise<unknown>[] = [];
  if (ov?.timezoneId) {
    tasks.push(send('Emulation.setTimezoneOverride', { timezoneId: ov.timezoneId }));
    next.tz = true;
  } else if (prev.tz) {
    tasks.push(send('Emulation.setTimezoneOverride', { timezoneId: '' }));
  }
  if (ov?.locale) {
    tasks.push(send('Emulation.setLocaleOverride', { locale: ov.locale }));
    next.locale = true;
  } else if (prev.locale) {
    tasks.push(send('Emulation.setLocaleOverride', {}));
  }
  if (ov?.acceptLanguage || prev.ua) {
    const ua = await getUa();
    if (ov?.acceptLanguage && ua) {
      tasks.push(send('Network.setUserAgentOverride', { userAgent: ua, acceptLanguage: ov.acceptLanguage }));
      next.ua = true;
    } else if (prev.ua && ua) {
      tasks.push(send('Network.setUserAgentOverride', { userAgent: ua }));
    }
  }
  const results = await Promise.allSettled(tasks);
  for (const r of results) if (r.status === 'rejected') console.warn('[browser] 下发代理时区/语言覆盖失败:', r.reason);
  return next;
}

interface CdpLike {
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T>;
  on(method: string, cb: (params: Record<string, unknown>, sessionId?: string) => void): () => void;
}

/**
 * 在 ChromeProcess 自己的浏览器级 CDP 连接上自动附着所有页面并下发时区/语言覆盖（覆盖随该 session 存续）。
 * 出口或 browserLang 变化时对已附着的页面重新下发；代理关闭时清除时区与 locale 覆盖。返回取消函数。
 */
export function attachCdpOverrides(conn: CdpLike, onChange: (fn: () => void) => () => void): () => void {
  const sessions = new Set<string>();
  let ua: string | null = null;
  let disposed = false;
  let lastKey = '';
  const keyOf = (ov: CdpOverrides | null) => JSON.stringify(ov);
  const getUa = async () => {
    if (ua) return ua;
    try {
      const v = await conn.send<{ userAgent?: string }>('Browser.getVersion');
      ua = typeof v.userAgent === 'string' ? v.userAgent.replace(/HeadlessChrome/g, 'Chrome') : null;
    } catch {
      ua = null;
    }
    return ua;
  };
  const applied = new Map<string, AppliedOverrides>();
  const applyTo = async (sid: string) => {
    const send = (m: string, p?: Record<string, unknown>) => conn.send(m, p, sid);
    const next = await syncCdpOverrides(send, cdpOverrides(), applied.get(sid) ?? NONE_APPLIED, getUa);
    if (sessions.has(sid)) applied.set(sid, next);
  };
  const offs = [
    conn.on('Target.attachedToTarget', (p) => {
      const sid = typeof p.sessionId === 'string' ? p.sessionId : '';
      const info = p.targetInfo as { type?: string } | undefined;
      if (!sid || (info?.type && info.type !== 'page')) return;
      sessions.add(sid);
      void applyTo(sid).catch(() => {});
    }),
    conn.on('Target.detachedFromTarget', (p) => {
      if (typeof p.sessionId === 'string') {
        sessions.delete(p.sessionId);
        applied.delete(p.sessionId);
      }
    }),
    onChange(() => {
      const k = keyOf(cdpOverrides());
      if (k === lastKey) return;
      lastKey = k;
      for (const sid of sessions) void applyTo(sid).catch(() => {});
    }),
  ];
  lastKey = keyOf(cdpOverrides());
  void conn.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
  return () => {
    if (disposed) return;
    disposed = true;
    for (const off of offs) off();
    sessions.clear();
    applied.clear();
  };
}
