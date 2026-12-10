// 社交站点登录态检测：不启动浏览器。
// 浏览器在运行 → CDP 读 Cookie；否则只读复制 Cookies 库，不解密；都不行 → 上次结果。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SocialPlatform } from '@cosyee/shared';
import { loadSqlite } from './history.js';
import type { BrowserCookie } from './manager.js';
import { SOCIAL_SITES, loggedInFrom } from './sites.js';

export interface LoginStateResult {
  /** login 为 none 的站点恒为 null；没有结果时全为 null */
  states: Record<SocialPlatform, boolean | null>;
  /** 本次结果的检测时间（毫秒时间戳）；没有结果为 null */
  checkedAt: number | null;
  /** cdp 浏览器在线读取；file 读 Cookie 文件；cache 上次结果；none 没有结果 */
  source: 'cdp' | 'file' | 'cache' | 'none';
}

export interface LoginStateOptions {
  profileDir(id: string): string;
  session(id: string): { status(): { running: boolean }; cookies(): Promise<BrowserCookie[]> };
  /** 缓存文件，如 <浏览器数据目录>/login-cache.json */
  cacheFile: string;
  now?: () => number;
}

/** Chrome 时间戳（1601 年起、微秒）与 Unix 秒的差 */
const CHROME_EPOCH_OFFSET_S = 11_644_473_600;

const LOGIN_SITES = SOCIAL_SITES.filter((s) => s.login === 'cookie');

function emptyStates(): Record<SocialPlatform, boolean | null> {
  return Object.fromEntries(SOCIAL_SITES.map((s) => [s.platform, null])) as Record<SocialPlatform, boolean | null>;
}

/** 站点域匹配（host_key 允许前导点，含子域名） */
function hostMatches(hostKey: string, domain: string): boolean {
  const d = hostKey.replace(/^\./, '').toLowerCase();
  return d === domain || d.endsWith(`.${domain}`);
}

type ParsedCookie = { domain: string; name: string; value: string; expires: number };
const COOKIE_FILE_CACHE_MAX = 32;
const cookieFileCache = new Map<string, { mtimeMs: number; size: number; cookies: ParsedCookie[] }>();

function statesFromParsedCookies(cookies: readonly ParsedCookie[]): Record<SocialPlatform, boolean | null> {
  const out = emptyStates();
  for (const s of LOGIN_SITES) {
    out[s.platform] = loggedInFrom(
      cookies.filter((c) => hostMatches(c.domain, s.cookieDomain)),
      s.platform,
    );
  }
  return out;
}

/** 读 Cookies 库（异步复制到临时目录后只读打开，按 mtime+size 缓存解析出的 cookie 列表）；失败返回 null */
async function readCookieFile(profileDir: string): Promise<Record<SocialPlatform, boolean | null> | null> {
  const file = path.join(profileDir, 'Default', 'Network', 'Cookies');
  const mod = loadSqlite();
  if (!mod) return null;
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(file);
  } catch {
    return null;
  }
  const hit = cookieFileCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    cookieFileCache.delete(file);
    cookieFileCache.set(file, hit);
    return statesFromParsedCookies(hit.cookies);
  }
  const names = [...new Set(LOGIN_SITES.flatMap((s) => s.loginCookies))];
  if (names.length === 0) return null;
  let tmp: string | null = null;
  try {
    tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cosyee-cookies-'));
    const copy = path.join(tmp, 'Cookies');
    await fs.promises.copyFile(file, copy);
    await fs.promises.chmod(copy, 0o600);
    const db = new mod.DatabaseSync(copy, { readOnly: true });
    let rows: Record<string, unknown>[];
    try {
      rows = db
        .prepare(
          `SELECT host_key, name, expires_utc / 1000000 AS exp_s, length(encrypted_value) + length(value) AS vlen FROM cookies WHERE name IN (${names.map(() => '?').join(',')})`,
        )
        .all(...names);
    } finally {
      db.close();
    }
    const cookies: ParsedCookie[] = rows.map((r) => {
      // 微秒值超过 2^53，node:sqlite 读不出来，所以在 SQL 里除成秒再读
      const exp = Number(r.exp_s) || 0;
      return {
        domain: String(r.host_key ?? ''),
        name: String(r.name ?? ''),
        // 不解密：值非空时用占位符，空值仍为空
        value: Number(r.vlen) > 0 ? '1' : '',
        // 0 为会话 Cookie，-1 即不过期
        expires: exp > 0 ? exp - CHROME_EPOCH_OFFSET_S : -1,
      };
    });
    cookieFileCache.delete(file);
    cookieFileCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, cookies });
    if (cookieFileCache.size > COOKIE_FILE_CACHE_MAX) {
      const oldest = cookieFileCache.keys().next().value;
      if (oldest !== undefined) cookieFileCache.delete(oldest);
    }
    return statesFromParsedCookies(cookies);
  } catch {
    return null;
  } finally {
    if (tmp) await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

function fromCookies(cookies: readonly BrowserCookie[]): Record<SocialPlatform, boolean | null> {
  const out = emptyStates();
  for (const s of LOGIN_SITES) out[s.platform] = loggedInFrom(cookies, s.platform);
  return out;
}

type Cached = { states: Record<SocialPlatform, boolean | null>; checkedAt: number };

export function createLoginStates(opts: LoginStateOptions): (profile: string) => Promise<LoginStateResult> {
  const now = opts.now ?? (() => Date.now());
  const last = new Map<string, Cached>();
  const inflight = new Map<string, Promise<LoginStateResult>>();
  let diskLoadP: Promise<void> | null = null;

  const loadDisk = (): Promise<void> => {
    diskLoadP ??= (async () => {
      try {
        const raw = await fs.promises.readFile(opts.cacheFile, 'utf8');
        const j = JSON.parse(raw) as { profiles?: Record<string, Cached> };
        for (const [id, v] of Object.entries(j.profiles ?? {})) {
          if (!v || typeof v !== 'object' || typeof v.checkedAt !== 'number' || !v.states) continue;
          const states = emptyStates();
          for (const p of Object.keys(states) as SocialPlatform[]) {
            const x = (v.states as Partial<Record<SocialPlatform, unknown>>)[p];
            states[p] = typeof x === 'boolean' ? x : null;
          }
          last.set(id, { states, checkedAt: v.checkedAt });
        }
      } catch { /* 没有缓存文件 */ }
    })();
    return diskLoadP;
  };

  const saveDisk = async (): Promise<void> => {
    try {
      await fs.promises.mkdir(path.dirname(opts.cacheFile), { recursive: true });
      const profiles = Object.fromEntries(last);
      await fs.promises.writeFile(opts.cacheFile, JSON.stringify({ version: 1, profiles }, null, 2), 'utf8');
    } catch { /* 缓存写不了不影响结果 */ }
  };

  // 面板展开时每 5 秒查一次：登录态没变时最多 10 分钟落一次盘
  let savedAt = 0;
  const remember = async (profile: string, states: Record<SocialPlatform, boolean | null>, at: number): Promise<void> => {
    const prev = last.get(profile);
    const changed = !prev || JSON.stringify(prev.states) !== JSON.stringify(states);
    last.set(profile, { states, checkedAt: at });
    if (changed || at - savedAt >= 10 * 60_000) {
      savedAt = at;
      await saveDisk();
    }
  };

  const runProfile = async (profile: string): Promise<LoginStateResult> => {
    await loadDisk();
    const session = opts.session(profile);
    let running = false;
    try {
      running = session.status().running;
    } catch { /* 当作未运行 */ }
    if (running) {
      try {
        const states = fromCookies(await session.cookies());
        const at = now();
        await remember(profile, states, at);
        return { states, checkedAt: at, source: 'cdp' };
      } catch { /* 落到文件 */ }
    }
    const fromFile = await readCookieFile(opts.profileDir(profile));
    if (fromFile) {
      const at = now();
      await remember(profile, fromFile, at);
      return { states: fromFile, checkedAt: at, source: 'file' };
    }
    const hit = last.get(profile);
    if (hit) return { states: { ...hit.states }, checkedAt: hit.checkedAt, source: 'cache' };
    return { states: emptyStates(), checkedAt: null, source: 'none' };
  };

  return (profile) => {
    const cur = inflight.get(profile);
    if (cur) return cur;
    const p = runProfile(profile).finally(() => {
      if (inflight.get(profile) === p) inflight.delete(profile);
    });
    inflight.set(profile, p);
    return p;
  };
}
