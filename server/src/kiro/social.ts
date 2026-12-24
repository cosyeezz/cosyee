// Kiro 官方登录页的 Google / GitHub 授权（PKCE）：本机临时监听接收回调，或由用户粘贴回调链接，二者只接受先到的一个。
// state、verifier、授权码和令牌都不进日志、错误信息或回调页面。
import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpError } from '../workspaces.js';

const SIGNIN_URL = 'https://app.kiro.dev/signin';
const TOKEN_URL = 'https://prod.us-east-1.auth.desktop.kiro.dev/oauth/token';
/** 与 Kiro IDE 一致：登录服务只认这些回调端口，不能换成随机端口 */
const CALLBACK_PORTS = [3128, 4649, 6588, 8008, 9091, 49153, 50153, 51153, 52153, 53153];
const CALLBACK_PATHS = new Set(['/oauth/callback', '/signin/callback']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
/** 与 kiro.rs 默认的客户端版本一致 */
const USER_AGENT = 'KiroIDE-2.3.0';
const TOKEN_TIMEOUT_MS = 30_000;
const CALLBACK_URL_MAX = 8192;

const ERR = {
  ports: '登录回调端口都被占用，请关闭其他正在进行的 Kiro 登录后重试',
  otherMethod: '你在 Kiro 页面选择了其他登录方式，请回到这里选择对应的方式重试',
  denied: '授权未完成或被拒绝，请重试',
  network: '无法连接 Kiro 登录服务，请检查网络后重试',
  response: 'Kiro 登录响应缺少必要字段',
  badUrl: '回调链接不合法，请粘贴浏览器地址栏里的完整链接',
  otherLogin: '这个回调链接不属于本次登录，请重新打开登录页授权',
  received: '已收到授权，无需再次提交',
  notNeeded: '当前登录不需要回调链接',
} as const;

/** 可以原样显示给用户的固定文案 */
export const KIRO_SOCIAL_ERRORS: readonly string[] = Object.values(ERR);

export type SocialProvider = 'google' | 'github';

export interface SocialGrant {
  provider: SocialProvider;
  code: string;
  /** 换令牌时必须与实际回调地址一致 */
  redirectUri: string;
}

export interface SocialToken {
  accessToken: string;
  refreshToken: string;
  expiresAt: string | null;
  profileArn: string | null;
}

export interface SocialAuth {
  /** Kiro 官方登录页 */
  url: string;
  /** 收到有效回调后兑现；授权失败或取消时拒绝 */
  callback: Promise<SocialGrant>;
  /** 提交粘贴的回调链接；链接无效时抛错，登录继续等待 */
  submit(url: unknown): void;
  exchange(grant: SocialGrant): Promise<SocialToken>;
  /** 释放回调端口，可重复调用 */
  close(): void;
}

export interface SocialAuthOptions {
  provider: SocialProvider;
  signal: AbortSignal;
  fetch: typeof globalThis.fetch;
  ports?: readonly number[];
  now?: () => number;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

async function listen(server: http.Server, ports: readonly number[]): Promise<number> {
  for (const port of ports) {
    const ok = await new Promise<boolean>((resolve) => {
      const onError = () => resolve(false);
      server.once('error', onError);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', onError);
        resolve(true);
      });
    });
    if (ok) return (server.address() as AddressInfo).port;
  }
  throw new Error(ERR.ports);
}

/** 页面只用固定文案，不回显回调里的任何内容 */
function page(res: http.ServerResponse, status: number, text: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
    connection: 'close',
  });
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Kiro 登录</title>`
    + `<style>:root{color-scheme:light dark}body{display:grid;place-items:center;min-height:90vh;margin:0 24px;font:16px/1.6 system-ui,sans-serif}</style><p>${text}</p></html>`);
}

export async function startSocialAuth(opts: SocialAuthOptions): Promise<SocialAuth> {
  const { signal } = opts;
  signal.throwIfAborted();
  const now = opts.now ?? Date.now;
  const state = crypto.randomBytes(32).toString('base64url');
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

  let resolve!: (grant: SocialGrant) => void;
  let reject!: (error: unknown) => void;
  const callback = new Promise<SocialGrant>((res, rej) => { resolve = res; reject = rej; });
  // 取消可能早于调用方开始等待。
  callback.catch(() => {});

  let port = 0;
  let received = false;

  /** state 不符返回 null，不影响本次登录；相符则占用唯一一次机会，返回结果由调用方择时交付。 */
  const claim = (path: string, params: URLSearchParams): SocialGrant | Error | null => {
    if (received || params.get('state') !== state) return null;
    received = true;
    if (params.get('error')) return new Error(ERR.denied);
    const option = params.get('login_option') ?? '';
    const picked = option.toLowerCase();
    if (picked && picked !== 'google' && picked !== 'github') return new Error(ERR.otherMethod);
    const code = params.get('code');
    if (!code) return new Error(ERR.denied);
    return {
      provider: (picked || opts.provider) as SocialProvider,
      code,
      redirectUri: `http://127.0.0.1:${port}${path}${option ? `?login_option=${encodeURIComponent(option)}` : ''}`,
    };
  };
  const settle = (result: SocialGrant | Error) => (result instanceof Error ? reject(result) : resolve(result));

  const server = http.createServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      return page(res, 400, '链接无效。');
    }
    if (req.method !== 'GET' || !CALLBACK_PATHS.has(url.pathname)) return page(res, 404, '页面不存在。');
    const result = claim(url.pathname, url.searchParams);
    if (!result) return page(res, 400, '这个链接不属于正在进行的登录，请回到 Cosyee 重新打开登录页。');
    // 页面发完（或浏览器断开）再交付，否则随后的关闭会切断响应。
    res.once('close', () => settle(result));
    if (result instanceof Error) page(res, 400, '授权没有完成，请回到 Cosyee 查看原因。');
    else page(res, 200, '已收到授权，请回到 Cosyee 查看登录结果。');
  });
  server.headersTimeout = 10_000;

  const onAbort = () => {
    reject(signal.reason ?? new Error('已取消'));
    close();
  };
  const close = () => {
    signal.removeEventListener('abort', onAbort);
    received = true;
    server.close();
    server.closeAllConnections();
  };

  try {
    port = await listen(server, opts.ports ?? CALLBACK_PORTS);
    signal.throwIfAborted();
  } catch (e) {
    close();
    throw e;
  }
  // 监听成功后的错误（如连接层异常）不应使进程退出。
  server.on('error', () => {});
  signal.addEventListener('abort', onAbort, { once: true });

  const query = new URLSearchParams({
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    redirect_uri: `http://127.0.0.1:${port}`,
    redirect_from: 'KiroIDE',
  });

  return {
    url: `${SIGNIN_URL}?${query}`,
    callback,
    close,
    submit(raw) {
      if (received) throw new HttpError(409, ERR.received);
      let url: URL | null = null;
      if (typeof raw === 'string' && raw.length <= CALLBACK_URL_MAX) {
        try { url = new URL(raw.trim()); } catch { /* 按不合法处理 */ }
      }
      if (!url || url.protocol !== 'http:' || !LOOPBACK_HOSTS.has(url.hostname) || !CALLBACK_PATHS.has(url.pathname)) {
        throw new HttpError(400, ERR.badUrl);
      }
      const result = Number(url.port || 80) === port ? claim(url.pathname, url.searchParams) : null;
      if (!result) throw new HttpError(400, ERR.otherLogin);
      settle(result);
    },
    async exchange(grant) {
      let res: Response;
      try {
        res = await opts.fetch(TOKEN_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT },
          body: JSON.stringify({ code: grant.code, code_verifier: verifier, redirect_uri: grant.redirectUri }),
          // 授权码只发给固定地址，不跟随跳转。
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(TOKEN_TIMEOUT_MS)]),
        });
      } catch {
        signal.throwIfAborted();
        throw new Error(ERR.network);
      }
      if (!res.ok) throw new Error(`换取 Kiro 登录令牌失败（HTTP ${res.status}）`);
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      const accessToken = str(body?.accessToken);
      const refreshToken = str(body?.refreshToken);
      if (!accessToken || !refreshToken) throw new Error(ERR.response);
      const seconds = body?.expiresIn;
      const expiresAt = str(body?.expiresAt)
        ?? (typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 && seconds < 1e9
          ? new Date(now() + seconds * 1000).toISOString() : null);
      return { accessToken, refreshToken, expiresAt, profileArn: str(body?.profileArn) };
    },
  };
}
