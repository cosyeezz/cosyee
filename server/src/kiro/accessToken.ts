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
import { hasKiroCredential, isVmKiro, readApiConfig } from '../accounts/api-config.js';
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
  /** 仅当前允许运行的账号有代次；未接入的旧调用方仍按原目录及绑定校验。 */
  generation?(accountId: string): number | undefined;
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
    (social ? (method === 'github' ? 'Github' : 'Google') : method === 'idc' ? 'Enterprise' : 'BuilderId');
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

type TokenBinding = {
  dir: string;
  generation: number | undefined;
  credentialId: number;
  keyId: number;
  method: KiroLoginMethod;
  cache?: { token: KiroAccessToken; expMs: number };
  inflight?: Promise<KiroAccessToken>;
};

export class KiroTokenSource {
  private readonly deps: KiroTokenSourceDeps;
  private readonly now: () => number;
  /** 每个账号只保留当前绑定。解绑后旧请求只持有旧对象，不能清除新版请求。 */
  private readonly bindings = new Map<string, TokenBinding>();

  constructor(deps: KiroTokenSourceDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
  }

  private binding(id: string): TokenBinding {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('不是 Kiro 账号');
    let dir: string | null;
    let generation: number | undefined;
    try {
      dir = this.deps.accountDir(id);
      generation = this.deps.generation?.(id);
    } catch {
      this.forget(id);
      throw new Error('账号状态已变化');
    }
    if (!dir || (this.deps.generation && (generation === undefined || !Number.isSafeInteger(generation) || generation < 1))) {
      this.forget(id);
      throw new Error('不是 Kiro 账号');
    }
    const meta = readApiConfig(dir)?.kiro;
    if (!meta || !hasKiroCredential(meta)) {
      this.forget(id);
      throw new Error(meta ? isVmKiro(meta) ? '这个账号只能在虚拟机里使用' : '这个 Kiro 账号是旧版独立端口账号，不能用于 Kiro CLI：请重新登录该账号' : '不是 Kiro 账号');
    }
    const { credentialId, keyId, method } = meta;
    const old = this.bindings.get(id);
    if (old && old.dir === dir && old.generation === generation && old.credentialId === credentialId
      && old.keyId === keyId && old.method === method) return old;
    const current = { dir, generation, credentialId, keyId, method };
    this.bindings.set(id, current);
    return current;
  }

  private recheck(id: string, binding: TokenBinding): void {
    if (this.bindings.get(id) !== binding || this.binding(id) !== binding) throw new Error('账号状态已变化');
  }

  /** 同步：API Key 账号的密钥；其它返回 null */
  apiKey(accountId: string): string | null {
    try {
      const binding = this.binding(accountId);
      if (binding.method !== 'apiKey') return null;
      const key = readKiroApiKey(kiroCredsPath(this.deps.dataDir()), binding.credentialId);
      this.recheck(accountId, binding);
      return key;
    } catch {
      return null;
    }
  }

  /** 应答 _kiro/auth/getAccessToken */
  accessToken(accountId: string): Promise<KiroAccessToken> {
    try {
      const binding = this.binding(accountId);
      if (binding.method === 'apiKey') throw new Error('API Key 账号不使用访问令牌');
      const hit = binding.cache;
      if (hit && hit.expMs - this.now() > CACHE_MARGIN_MS) return Promise.resolve(hit.token);
      delete binding.cache;
      if (binding.inflight) return binding.inflight;
      const pending = this.fetch(accountId, binding);
      binding.inflight = pending;
      const clear = () => { delete binding.inflight; };
      void pending.then(clear, clear);
      return pending;
    } catch (e) {
      return Promise.reject(new Error(`Kiro 账号凭据不可用：${sanitizeKiroError(e)}`));
    }
  }

  /** 账号删除 / 重新登录后同时作废缓存及仍在等待的结果。 */
  forget(accountId?: string): void {
    if (accountId === undefined) this.bindings.clear();
    else this.bindings.delete(accountId);
  }

  private exported(r: AdminResponse, binding: TokenBinding): { token: KiroAccessToken; expMs: number } | null {
    const { credentialId, method } = binding;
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

  private async fetch(accountId: string, binding: TokenBinding): Promise<KiroAccessToken> {
    try {
      const pathname = `/credentials/export?ids=${binding.credentialId}`;
      const first = await this.deps.request('GET', pathname);
      this.recheck(accountId, binding);
      let got = this.exported(first, binding);
      if (!got || got.expMs - this.now() < REFRESH_MARGIN_MS) {
        const r = await this.deps.request('POST', `/credentials/${binding.credentialId}/refresh`);
        this.recheck(accountId, binding);
        if (!r.ok) throw new Error(adminErrorMessage(r, `刷新 Kiro 令牌失败（HTTP ${r.status}）`));
        const refreshed = await this.deps.request('GET', pathname);
        this.recheck(accountId, binding);
        got = this.exported(refreshed, binding);
      }
      if (!got) throw new Error('kiro.rs 里没有这个账号的访问令牌');
      if (got.expMs - this.now() < 180_000) throw new Error('Kiro 访问令牌已过期且刷新失败');
      binding.cache = got;
      return got.token;
    } catch (e) {
      throw new Error(`Kiro 账号凭据不可用：${sanitizeKiroError(e)}`);
    }
  }
}
