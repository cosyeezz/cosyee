// Kiro CLI 子代理的令牌来源：和 claude 后端的 Kiro 账号共用 kiro.rs 里的同一份凭据。
//
// - kiro-cli acp --auth-method client 要令牌时发 _kiro/auth/getAccessToken，这里应答
//   { accessToken, expiresAt(ISO), profileArn, authMethod: social | IdC, provider }；KAS 要求 expiresAt 晚于 now + 180s。
// - 令牌从 kiro.rs Admin API 取：GET /credentials/export?ids=<凭据 id>（含 accessToken / refreshToken / expiresAt）；
//   剩余不到 5 分钟就先 POST /credentials/<id>/refresh 再导出。同一账号并发请求合并成一次（single-flight）。
// - export 的结果里没有 profileArn（实测 kiro.rs 导出格式不带），而 kiro-cli 缺它会 ListAvailableModels 400、
//   对话报 "profileArn is required"：导出里没有就从 kiro.rs 的 credentials.json 按凭据 id 读 profileArn 补上。
// - API Key（ksk_）账号不走令牌：spawnEnv 同步调 apiKey()，从 kiro.rs 的 credentials.json 里按凭据 id 读 kiroApiKey。
// - 令牌只在内存里短暂缓存，不写日志、不落盘；报错文案经 sanitizeKiroError 脱敏。
import fs from 'node:fs';
import type { KiroLoginMethod } from '@cosyee/shared';
import { isLegacyKiro, readApiConfig } from '../accounts/api-config.js';
import { type AdminResponse, adminErrorMessage, kiroCredsPath } from './proxy.js';
import { sanitizeKiroError } from './sanitize.js';

/** 与 delegate/kirocliAcp.ts 的 KiroAccessTokenReply 同形 */
export interface KiroAccessToken {
  accessToken: string;
  expiresAt: string;
  profileArn?: string;
  authMethod: 'social' | 'IdC';
  provider: string;
}

export interface KiroTokenSourceDeps {
  /** Admin API（按需启动 kiro.rs 并等就绪） */
  request(method: string, pathname: string, body?: unknown): Promise<AdminResponse>;
  /** kiro.rs 数据目录（credentials.json 所在） */
  dataDir(): string;
  /** Kiro 账号 id → Cosyee 账号目录（不是 Kiro 账号返回 null） */
  accountDir(accountId: string): string | null;
  now?: () => number;
  /** 日志（默认 console.warn）；消息不含令牌等敏感值 */
  log?: (msg: string) => void;
}

/** 剩余有效期少于这个就先刷新（KAS 自己要求 > 180s） */
const REFRESH_MARGIN_MS = 5 * 60_000;
/** 内存缓存：离过期还有这么久才直接复用 */
const CACHE_MARGIN_MS = 4 * 60_000;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/** expiresAt：毫秒 / 秒时间戳或 ISO 字符串 → 毫秒；解析不了返回 null */
export function parseExpiresAt(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string' && v.trim()) {
    const s = v.trim();
    if (/^\d+$/.test(s)) return parseExpiresAt(Number(s));
    const t = Date.parse(s);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

const PROVIDERS = ['Google', 'Github', 'BuilderId', 'Internal', 'Enterprise', 'ExternalIdp'];

/** 规范成 KAS 认的 provider（大小写不敏感，"google" → "Google"）；认不出返回 null */
export function normalizeProvider(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  const k = s.replace(/[\s_-]/g, '').toLowerCase();
  if (k === 'github') return 'Github';
  if (k === 'awsbuilderid' || k === 'builder') return 'BuilderId';
  if (k === 'idc' || k === 'iamidentitycenter' || k === 'sso') return 'Enterprise';
  return PROVIDERS.find((p) => p.toLowerCase() === k) ?? null;
}

/** 从 export 结果里取出这个凭据：{ credentials: {...}, profileArn?, idp?, provider? }；兼容几种形状 */
export function pickExportedCredential(json: unknown, credentialId: number): Obj | null {
  const root = isObj(json) ? json : null;
  const list: unknown[] = Array.isArray(json)
    ? json
    : root && Array.isArray(root.accounts)
      ? root.accounts
      : root && Array.isArray(root.credentials)
        ? root.credentials
        : [];
  const items = list.filter(isObj);
  const byId = items.find((a) => a.id === credentialId || (isObj(a.credentials) && a.credentials.id === credentialId));
  return byId ?? (items.length === 1 ? items[0]! : null);
}

/** export 的一项 → 应答；拿不到令牌返回 null */
export function toAccessToken(item: Obj, method: KiroLoginMethod | null): { token: KiroAccessToken; expMs: number } | null {
  const c = isObj(item.credentials) ? item.credentials : item;
  const accessToken = str(c.accessToken) ?? str(item.accessToken);
  const expMs = parseExpiresAt(c.expiresAt ?? item.expiresAt);
  if (!accessToken || expMs === null) return null;
  const am = (str(c.authMethod) ?? str(item.authMethod) ?? '').toLowerCase();
  const social = am === 'social';
  const provider =
    normalizeProvider(c.provider ?? item.provider ?? c.idp ?? item.idp) ??
    (social ? 'Google' : method === 'idc' ? 'Enterprise' : 'BuilderId');
  const profileArn = str(c.profileArn) ?? str(item.profileArn);
  return {
    token: {
      accessToken,
      expiresAt: new Date(expMs).toISOString(),
      ...(profileArn ? { profileArn } : {}),
      authMethod: social ? 'social' : 'IdC',
      provider,
    },
    expMs,
  };
}

/** credentials.json（数组）里按凭据 id 取某个字符串字段（同步；读不到返回 null） */
function readCredField(credsFile: string, credentialId: number, field: string): string | null {
  try {
    const list = JSON.parse(fs.readFileSync(credsFile, 'utf8')) as unknown;
    if (!Array.isArray(list)) return null;
    const hit = list.find((c) => isObj(c) && c.id === credentialId);
    return isObj(hit) ? str(hit[field]) : null;
  } catch {
    return null;
  }
}

/** credentials.json 里按凭据 id 取 kiroApiKey（同步；读不到返回 null） */
export function readKiroApiKey(credsFile: string, credentialId: number): string | null {
  return readCredField(credsFile, credentialId, 'kiroApiKey');
}

/** credentials.json 里按凭据 id 取 profileArn（同步；读不到返回 null） */
export function readKiroProfileArn(credsFile: string, credentialId: number): string | null {
  return readCredField(credsFile, credentialId, 'profileArn');
}

export class KiroTokenSource {
  private readonly deps: KiroTokenSourceDeps;
  private readonly now: () => number;
  private readonly cache = new Map<string, { token: KiroAccessToken; expMs: number }>();
  private readonly inflight = new Map<string, Promise<KiroAccessToken>>();

  constructor(deps: KiroTokenSourceDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  private meta(accountId: string): { credentialId: number; method: KiroLoginMethod } {
    const dir = this.deps.accountDir(accountId);
    const api = dir ? readApiConfig(dir) : null;
    if (!api?.kiro) throw new Error('不是 Kiro 账号');
    if (isLegacyKiro(api.kiro)) throw new Error('这个 Kiro 账号是旧版独立端口账号，不能用于 Kiro CLI：请重新登录该账号');
    return { credentialId: api.kiro.credentialId, method: api.kiro.method };
  }

  /** 同步：API Key 账号的密钥；其它返回 null */
  apiKey(accountId: string): string | null {
    let m: { credentialId: number; method: KiroLoginMethod };
    try {
      m = this.meta(accountId);
    } catch {
      return null;
    }
    if (m.method !== 'apiKey') return null;
    return readKiroApiKey(kiroCredsPath(this.deps.dataDir()), m.credentialId);
  }

  /** 应答 _kiro/auth/getAccessToken */
  accessToken(accountId: string): Promise<KiroAccessToken> {
    const hit = this.cache.get(accountId);
    if (hit && hit.expMs - this.now() > CACHE_MARGIN_MS) return Promise.resolve(hit.token);
    const running = this.inflight.get(accountId);
    if (running) return running;
    const p = this.fetch(accountId).finally(() => {
      if (this.inflight.get(accountId) === p) this.inflight.delete(accountId);
    });
    this.inflight.set(accountId, p);
    return p;
  }

  /** 账号删除 / 重新登录后丢掉缓存 */
  forget(accountId?: string): void {
    if (accountId === undefined) this.cache.clear();
    else this.cache.delete(accountId);
  }

  private async exportOne(credentialId: number, method: KiroLoginMethod): Promise<{ token: KiroAccessToken; expMs: number } | null> {
    const r = await this.deps.request('GET', `/credentials/export?ids=${credentialId}`);
    if (!r.ok) throw new Error(adminErrorMessage(r, `读取 Kiro 凭据失败（HTTP ${r.status}）`));
    const item = pickExportedCredential(r.json, credentialId);
    const got = item ? toAccessToken(item, method) : null;
    if (got && !got.token.profileArn) {
      // export 不带 profileArn（实测 BuilderId / IdC 导出没有），从 credentials.json 按凭据 id 补
      const arn = readKiroProfileArn(kiroCredsPath(this.deps.dataDir()), credentialId);
      if (arn) got.token = { ...got.token, profileArn: arn };
      else this.log(`凭据 #${credentialId} 没有 profileArn（导出结果和 credentials.json 里都没有），Kiro CLI 可能拉不到模型列表`);
    }
    return got;
  }

  private log(msg: string): void {
    (this.deps.log ?? ((m: string) => console.warn(`[kiro] ${m}`)))(msg);
  }

  private async fetch(accountId: string): Promise<KiroAccessToken> {
    try {
      const { credentialId, method } = this.meta(accountId);
      if (method === 'apiKey') throw new Error('API Key 账号不使用访问令牌');
      let got = await this.exportOne(credentialId, method);
      if (!got || got.expMs - this.now() < REFRESH_MARGIN_MS) {
        const r = await this.deps.request('POST', `/credentials/${credentialId}/refresh`);
        if (!r.ok) throw new Error(adminErrorMessage(r, `刷新 Kiro 令牌失败（HTTP ${r.status}）`));
        got = await this.exportOne(credentialId, method);
      }
      if (!got) throw new Error('kiro.rs 里没有这个账号的访问令牌');
      if (got.expMs - this.now() < 180_000) throw new Error('Kiro 访问令牌已过期且刷新失败');
      this.cache.set(accountId, got);
      return got.token;
    } catch (e) {
      throw new Error(`Kiro 账号凭据不可用：${sanitizeKiroError(e)}`);
    }
  }
}
