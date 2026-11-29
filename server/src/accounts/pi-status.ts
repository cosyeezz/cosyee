// Pi 账号目录里凭据文件的纯解析：auth.json（各提供方的 OAuth / API Key）、models.json（自定义 OpenAI 兼容接口）。
// 只读写账号自己的目录；令牌 / Key 不出这个模块（身份只给哈希，邮箱只用来显示）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PI_CUSTOM_PROVIDER, PI_PROVIDERS, type PiLoginMethod } from '@cosyee/shared';

export type PiCredential =
  | { type: 'oauth'; access: string | null; refresh: string | null; expires: number | null; accountId: string | null; email: string | null }
  | { type: 'api_key'; key: string };

export function authFile(dir: string): string {
  return path.join(dir, 'auth.json');
}

export function modelsFile(dir: string): string {
  return path.join(dir, 'models.json');
}

export function readObject(file: string): Record<string, unknown> | null {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return null;
    // 带 BOM 的文件照样认（Pi 自己读配置时也去 BOM）
    const v = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

/** auth.json 里一个提供方的凭据；没有 / 格式不对返回 null */
export function parseCredential(raw: unknown): PiCredential | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.type === 'api_key') {
    const key = str(o.key);
    return key ? { type: 'api_key', key } : null;
  }
  if (o.type === 'oauth') {
    const access = str(o.access);
    const refresh = str(o.refresh);
    if (!access && !refresh) return null;
    const expires = typeof o.expires === 'number' && Number.isFinite(o.expires) ? o.expires : null;
    return {
      type: 'oauth',
      access,
      refresh,
      expires,
      accountId: str(o.accountId) ?? str(o.account_id),
      email: str(o.email),
    };
  }
  return null;
}

/** 读账号目录里某提供方的凭据 */
export function readPiCredential(dir: string, provider: string): PiCredential | null {
  const auth = readObject(authFile(dir));
  return auth ? parseCredential(auth[provider]) : null;
}

/** 不验签解 JWT 的 payload；不是 JWT 返回 null */
export function decodeJwtPayload(token: string | null): Record<string, unknown> | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = Buffer.from(parts[1]!.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const v = JSON.parse(json) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function emailLike(v: unknown): string | null {
  return typeof v === 'string' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) ? v : null;
}

export interface PiIdentity {
  /** 同一个真实账号恒定的身份哈希（去重用）；读不到稳定身份时为 null */
  identity: string | null;
  email: string | null;
}

function sha(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex');
}

/**
 * 凭据 → 身份：
 * - API Key：sha256(provider + key)，同一个 Key 添加两次算重复；
 * - OAuth：凭据里的 accountId / email，或 access 令牌（JWT）里的邮箱 / 账号 id / sub；都没有时为 null（不去重）。
 */
export function piIdentity(provider: string, cred: PiCredential | null): PiIdentity {
  if (!cred) return { identity: null, email: null };
  if (cred.type === 'api_key') return { identity: sha(`apikey:${provider}:${cred.key}`), email: null };
  const jwt = decodeJwtPayload(cred.access);
  const profile = jwt?.['https://api.openai.com/profile'];
  const auth = jwt?.['https://api.openai.com/auth'];
  const email = cred.email
    ?? emailLike(jwt?.['https://api.openai.com/profile.email'])
    ?? (profile && typeof profile === 'object' ? emailLike((profile as Record<string, unknown>).email) : null)
    ?? emailLike(jwt?.email);
  const acct = cred.accountId
    ?? str(jwt?.['https://api.openai.com/auth.chatgpt_account_id'])
    ?? (auth && typeof auth === 'object' ? str((auth as Record<string, unknown>).chatgpt_account_id) : null)
    ?? null;
  const sub = str(jwt?.sub);
  const key = acct ?? email ?? sub;
  return { identity: key ? sha(`oauth:${provider}:${key}`) : null, email: email ?? null };
}

/** 写 auth.json 里一个提供方的凭据（原子替换，0600）；其它提供方的条目保留 */
export function writePiCredential(dir: string, provider: string, cred: Record<string, unknown>): void {
  const file = authFile(dir);
  const cur = readObject(file) ?? {};
  cur[provider] = cred;
  writePrivateJson(file, cur);
}

export function writePrivateJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

export interface PiCustomModel {
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
}

/** 规范化自定义接口地址：去掉首尾空白与结尾的 /；必须是 http(s)；不合法返回 null */
export function normalizeBaseUrl(raw: string): string | null {
  const s = raw.trim().replace(/\/+$/, '');
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    return s;
  } catch {
    return null;
  }
}

/** 用户输入的模型 id 列表（逗号 / 空白 / 换行分隔）→ 去重后的 id；最多 50 个 */
export function parseModelIds(raw: string | readonly string[] | null | undefined): string[] {
  const parts = Array.isArray(raw) ? raw : String(raw ?? '').split(/[\s,，]+/);
  const out: string[] = [];
  for (const p of parts) {
    const id = String(p).trim();
    if (!id || id.length > 200 || out.includes(id)) continue;
    out.push(id);
    if (out.length >= 50) break;
  }
  return out;
}

/** OpenAI 兼容 GET /models 的响应 → 模型 id；格式不对返回空数组 */
export function parseModelsResponse(body: unknown): string[] {
  const data = body && typeof body === 'object' ? (body as Record<string, unknown>).data : null;
  if (!Array.isArray(data)) return [];
  return parseModelIds(data.map((m) => (m && typeof m === 'object' ? String((m as Record<string, unknown>).id ?? '') : '')));
}

/**
 * 自定义 OpenAI 兼容接口写进 models.json（Pi 的自定义提供方）。Key 不放这里，放 auth.json（api_key）。
 * 没有上下文窗口信息时按 128k 记，输出上限 16k；价格未知记 0（账本按价格表算）。
 */
export function writeCustomModels(dir: string, baseUrl: string, models: readonly PiCustomModel[]): void {
  const file = modelsFile(dir);
  const cur = readObject(file) ?? {};
  const providers = (cur.providers && typeof cur.providers === 'object' && !Array.isArray(cur.providers) ? cur.providers : {}) as Record<string, unknown>;
  providers[PI_CUSTOM_PROVIDER] = {
    name: hostOf(baseUrl) ?? 'Custom',
    api: 'openai-completions',
    baseUrl,
    models: models.map((m) => ({
      id: m.id,
      name: m.name ?? m.id,
      contextWindow: m.contextWindow ?? 128_000,
      maxTokens: m.maxTokens ?? 16_384,
      reasoning: m.reasoning ?? false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    })),
  };
  cur.providers = providers;
  writePrivateJson(file, cur);
}

/** 读回自定义接口的地址与模型 id；没有为 null */
export function readCustomModels(dir: string): { baseUrl: string; models: string[] } | null {
  const cur = readObject(modelsFile(dir));
  const p = (cur?.providers as Record<string, unknown> | undefined)?.[PI_CUSTOM_PROVIDER];
  if (!p || typeof p !== 'object') return null;
  const o = p as Record<string, unknown>;
  const baseUrl = str(o.baseUrl);
  if (!baseUrl) return null;
  const models = Array.isArray(o.models) ? parseModelIds(o.models.map((m) => (m && typeof m === 'object' ? String((m as Record<string, unknown>).id ?? '') : ''))) : [];
  return { baseUrl, models };
}

export function hostOf(url: string): string | null {
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

/** 提供方显示名：内置表 / 自定义接口的主机名 / 原 id */
export function providerName(provider: string, baseUrl?: string | null): string {
  if (provider === PI_CUSTOM_PROVIDER) return (baseUrl && hostOf(baseUrl)) || '自定义接口';
  return PI_PROVIDERS.find((p) => p.id === provider)?.name ?? provider;
}

/** 凭据类型 → 套餐说明 */
export function planOf(provider: string, authType: PiLoginMethod): string | null {
  if (authType !== 'oauth') return null;
  return PI_PROVIDERS.find((p) => p.id === provider)?.oauth ?? null;
}

/** OAuth 登录需要的 pi-ai 模块文件名与导出名（Pi 1.x 的布局）；不支持订阅登录的提供方为 null */
export const PI_OAUTH_MODULES: Readonly<Record<string, { file: string; exportName: string }>> = {
  anthropic: { file: 'anthropic.js', exportName: 'anthropicProvider' },
  'openai-codex': { file: 'openai-codex.js', exportName: 'openaiCodexProvider' },
  openai: { file: 'openai.js', exportName: 'openaiProvider' },
  'github-copilot': { file: 'github-copilot.js', exportName: 'githubCopilotProvider' },
  xai: { file: 'xai.js', exportName: 'xaiProvider' },
  openrouter: { file: 'openrouter.js', exportName: 'openrouterProvider' },
  'kimi-coding': { file: 'kimi-coding.js', exportName: 'kimiCodingProvider' },
  meta: { file: 'meta.js', exportName: 'metaProvider' },
};

const PI_QUOTA_RE = /quota|rate.?limit|usage limit|too many requests|\b429\b|billing|insufficient (?:credit|balance|funds)|credit balance|exceeded/i;
const PI_HARD_AUTH_RE = /no api key found|\b401\b|invalid[_ ]api[_ ]key|incorrect api key|not logged in|token (?:has )?expired|invalid[_ ]?grant/i;

/** 运行报错文字像不像认证失败（令牌失效 / Key 无效 / 没有凭据） */
export function isPiAuthError(message: string | null | undefined): boolean {
  if (!message) return false;
  // 额度 / 限流优先：「403 Forbidden: quota exceeded」这类不是登录失效，标成未登录会把账号整个停掉
  if (PI_QUOTA_RE.test(message) && !PI_HARD_AUTH_RE.test(message)) return false;
  return /no api key found|\b401\b|unauthori[sz]ed|invalid[_ ]api[_ ]key|incorrect api key|invalid x-api-key|authentication[_ ]?(?:error|failed|required)|invalid[_ ]?(?:token|grant|authentication)|token (?:has )?expired|refresh token|re-?authenticate|not logged in|login required|oauth.*(?:expired|invalid|failed)|credentials? (?:not configured|invalid|expired)|\b403\b.*(?:forbidden|permission)/i.test(message);
}
