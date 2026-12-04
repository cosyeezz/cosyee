// CodeBuddy 网关的凭据来源：直接读 Cosyee 已登录账号目录里的 CLI 凭据文件，不另外登录。
// - 读法与签到一致：拒绝软链接、识别 .logged-out、检查过期；token 只在内存里用，不写日志、不进错误信息。
// - 距过期不足 5 分钟才刷新。刷新前拿 CLI 兼容的目录锁（.<凭据文件名>.workbuddy.lock），
//   锁内重读文件：CLI 可能刚刷新过，那就直接用新的。刷新会轮换 refresh token，
//   所以写回整个 auth 对象（tmp + rename，保留其它字段），运行中的 CLI 监视到变化会跟上。
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CODEBUDDY_CRED_FILE, credFileIn } from '../accounts/codebuddy-env.js';
import { lstat } from '../accounts/fs.js';
import { writeFileAtomic } from '../kiro/sanitize.js';
import { createCodeBuddyJsonRequest, validCodeBuddyToken } from './native/codebuddy/json.js';

const CRED_FILE_MAX = 256 * 1024;
const DEFAULT_DOMAIN = 'www.codebuddy.cn';
/** 国内版账号的 auth.domain；上游客户端只实现了国内版（copilot.tencent.com） */
export const CN_DOMAINS: ReadonlySet<string> = new Set(['www.codebuddy.cn', 'codebuddy.cn', 'copilot.tencent.com']);
export const REFRESH_AHEAD_MS = 5 * 60_000;

export interface GatewayCredentialOk {
  kind: 'ok';
  access: string;
  refresh: string;
  expiresAt: number | null;
  uid: string;
  domain: string;
}
export type GatewayCredential = GatewayCredentialOk | { kind: 'unavailable' | 'expired' | 'unsupported-domain' };

function record(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function positive(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

/** 读原始 JSON；不可用（软链接、过大、已登出、解析失败）返回 null */
function readRaw(dir: string): Record<string, unknown> | null {
  const file = credFileIn(dir);
  const st = lstat(file);
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size > CRED_FILE_MAX) return null;
  if (lstat(path.join(path.dirname(file), `${CODEBUDDY_CRED_FILE}.logged-out`))) return null;
  try {
    return record(JSON.parse(fs.readFileSync(file, 'utf8'))) ?? null;
  } catch {
    return null;
  }
}

function parse(raw: Record<string, unknown> | null, now: number): GatewayCredential {
  if (!raw) return { kind: 'unavailable' };
  const acc = record(raw.account) ?? {};
  const auth = record(raw.auth) ?? {};
  const access = validCodeBuddyToken(auth.accessToken) ? auth.accessToken : '';
  const refresh = validCodeBuddyToken(auth.refreshToken) ? auth.refreshToken : '';
  const uid = typeof acc.uid === 'string' ? acc.uid.trim() : '';
  if (!access || !uid) return { kind: 'unavailable' };
  const domain = typeof auth.domain === 'string' && auth.domain.trim() ? auth.domain.trim().toLowerCase() : DEFAULT_DOMAIN;
  if (!CN_DOMAINS.has(domain)) return { kind: 'unsupported-domain' };
  const expiresAt = positive(auth.expiresAt);
  const refreshExpiresAt = positive(auth.refreshExpiresAt);
  const accessDead = expiresAt !== null && expiresAt <= now;
  // access 过期但 refresh 还在：仍能刷新，交给 ensureFresh
  if ((refreshExpiresAt !== null && refreshExpiresAt <= now) || (accessDead && !refresh)) return { kind: 'expired' };
  return { kind: 'ok', access, refresh, expiresAt, uid, domain };
}

/** 读账号目录里的凭据（不刷新） */
export function readGatewayCredential(dir: string, now: number = Date.now()): GatewayCredential {
  return parse(readRaw(dir), now);
}

const needsRefresh = (c: GatewayCredentialOk, now: number) => c.expiresAt !== null && c.expiresAt - now < REFRESH_AHEAD_MS;

export function lockDirFor(dir: string): string {
  const file = credFileIn(dir);
  return path.join(path.dirname(file), `.${path.basename(file)}.workbuddy.lock`);
}

export interface LockOptions {
  /** 超过这个时间没更新 mtime 的锁视为遗留锁 */
  staleMs?: number;
  updateMs?: number;
  waitMs?: number;
}

/** proper-lockfile 语义的目录锁：mkdir 成功即持有；遗留锁删掉重试；持有期间定时更新 mtime */
export async function withDirLock<T>(lockDir: string, fn: () => Promise<T>, signal: AbortSignal, opts: LockOptions = {}): Promise<T> {
  const staleMs = opts.staleMs ?? 10_000;
  const updateMs = opts.updateMs ?? 5_000;
  const deadline = Date.now() + (opts.waitMs ?? 15_000);
  for (;;) {
    signal.throwIfAborted();
    try {
      fs.mkdirSync(lockDir);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error('CodeBuddy 凭据加锁失败');
      const st = lstat(lockDir);
      if (st && Date.now() - st.mtimeMs > staleMs) {
        try {
          fs.rmdirSync(lockDir);
        } catch {
          /* 别人刚拿走或刚删掉 */
        }
        continue;
      }
      if (Date.now() > deadline) throw new Error('CodeBuddy 凭据正被其它程序刷新，请稍后重试');
      await delay(100 + Math.floor(Math.random() * 100), undefined, { signal });
    }
  }
  const timer = setInterval(() => {
    const t = new Date();
    try {
      fs.utimesSync(lockDir, t, t);
    } catch {
      /* 锁目录被别人删了：剩下的事尽快做完 */
    }
  }, updateMs);
  timer.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(timer);
    try {
      fs.rmdirSync(lockDir);
    } catch {
      /* 已不存在 */
    }
  }
}

export interface RefreshedAuth {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  expiresIn?: number;
  refreshExpiresIn?: number;
  refreshExpiresAt?: number;
  tokenType?: string;
  sessionState?: string;
}

export type RefreshFn = (access: string, refresh: string, signal: AbortSignal) => Promise<RefreshedAuth>;

/** 调 CodeBuddy 国内版的刷新接口（与 CLI 同一个），返回 CLI 凭据文件里 auth 字段的形状 */
export function createRefresh(transport?: typeof fetch): RefreshFn {
  const request = createCodeBuddyJsonRequest({ fetch: transport, requestTimeoutMs: 20_000 }, '认证');
  return async (access, refresh, signal) => {
    const body = await request(
      '/v2/plugin/auth/token/refresh',
      {
        method: 'POST',
        body: '{}',
        headers: { Authorization: `Bearer ${access}`, 'X-Refresh-Token': refresh, 'X-Auth-Refresh-Source': 'plugin' },
      },
      signal,
    );
    const d = body.data;
    if (body.code !== 0 || !d || !validCodeBuddyToken(d.accessToken)) {
      const code = typeof body.code === 'number' && Number.isSafeInteger(body.code) ? body.code : 'unknown';
      throw new Error(`CodeBuddy 刷新登录失败（code ${code}），请在 Cosyee 里重新登录这个账号`);
    }
    const now = Date.now();
    const nextRefresh = validCodeBuddyToken(d.refreshToken) ? d.refreshToken : refresh;
    const expiresIn = typeof d.expiresIn === 'number' && d.expiresIn > 0 ? d.expiresIn : undefined;
    const expiresAt = positive(d.expiresAt) ?? now + (expiresIn ?? 3600) * 1000;
    const refreshExpiresIn = typeof d.refreshExpiresIn === 'number' && d.refreshExpiresIn > 0 ? d.refreshExpiresIn : undefined;
    const out: RefreshedAuth = { accessToken: d.accessToken, refreshToken: nextRefresh, expiresAt };
    if (expiresIn !== undefined) out.expiresIn = expiresIn;
    if (refreshExpiresIn !== undefined) {
      out.refreshExpiresIn = refreshExpiresIn;
      out.refreshExpiresAt = positive(d.refreshExpiresAt) ?? now + refreshExpiresIn * 1000;
    } else if (positive(d.refreshExpiresAt)) out.refreshExpiresAt = d.refreshExpiresAt as number;
    if (typeof d.tokenType === 'string') out.tokenType = d.tokenType;
    if (typeof d.sessionState === 'string') out.sessionState = d.sessionState;
    return out;
  };
}

/** 刷新结果合并进原 JSON 的 auth 对象，原子写回（0600） */
function writeBack(dir: string, raw: Record<string, unknown>, next: RefreshedAuth): void {
  const auth = { ...(record(raw.auth) ?? {}), ...next, lastRefreshTime: Date.now() };
  writeFileAtomic(credFileIn(dir), JSON.stringify({ ...raw, auth }), 0o600);
}

export interface EnsureFreshOptions {
  refresh?: RefreshFn;
  lock?: LockOptions;
  now?: () => number;
}

/** 取一份可用的 access token：快过期时加锁刷新并写回凭据文件 */
export async function ensureFresh(dir: string, signal: AbortSignal, opts: EnsureFreshOptions = {}): Promise<GatewayCredential> {
  const now = opts.now ?? Date.now;
  const first = readGatewayCredential(dir, now());
  if (first.kind !== 'ok' || !needsRefresh(first, now())) return first;
  if (!first.refresh) return first.expiresAt !== null && first.expiresAt <= now() ? { kind: 'expired' } : first;
  const refresh = opts.refresh ?? createRefresh();
  return withDirLock(
    lockDirFor(dir),
    async () => {
      const raw = readRaw(dir);
      const cur = parse(raw, now());
      if (cur.kind !== 'ok' || !needsRefresh(cur, now()) || !cur.refresh) return cur;
      const next = await refresh(cur.access, cur.refresh, signal);
      signal.throwIfAborted();
      writeBack(dir, raw!, next);
      return { ...cur, access: next.accessToken, refresh: next.refreshToken, expiresAt: next.expiresAt };
    },
    signal,
    opts.lock,
  );
}
