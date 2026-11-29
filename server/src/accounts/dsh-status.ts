// DeepSeek Harness 账号状态的纯解析：凭据文件（$DSH_HOME/.credentials.yaml）元信息、身份哈希、余额响应。
// 凭据只在内存里读，绝不对外返回或记录 token / API Key；判重只用哈希。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DshLoginMethod, DshQuota, DshWallet } from '@cosyee/shared';
import { hashEmail } from './fs.js';

export const DSH_CRED_FILE = '.credentials.yaml';
/** Cosyee 自己记在账号目录里的非敏感信息（登录方式、自定义 Base URL） */
export const DSH_ACCOUNT_META_FILE = 'cosyee-account.json';
/** 开放平台账号令牌在凭据文件 records 里的键 */
export const DSH_ACCOUNT_RECORD = 'deepseek-account-platform/default';
export const DSH_DEVICE_RECORD = 'deepseek-account-platform/device';
/** API Key 在凭据文件 refs 里的名字 */
export const DSH_API_KEY_REF = 'DEEPSEEK_API_KEY';
export const DSH_PLATFORM_ORIGIN = 'https://platform.deepseek.com';
export const DSH_API_ORIGIN = 'https://api.deepseek.com';

const CRED_FILE_MAX = 64 * 1024;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

// ───────────── 极简 YAML（只覆盖凭据文件用到的：缩进映射 + 标量） ─────────────

function unquote(raw: string): string {
  const v = raw.trim();
  if (v.startsWith('"')) {
    try {
      return JSON.parse(v) as string;
    } catch {
      return v.slice(1, v.endsWith('"') ? -1 : undefined);
    }
  }
  if (v.startsWith("'")) return v.slice(1, v.endsWith("'") ? -1 : undefined).replace(/''/g, "'");
  // 去掉行尾注释（plain 标量里 ` #` 才算注释）
  return v.replace(/\s+#.*$/, '');
}

/**
 * 解析 dsh 凭据文件这类「缩进映射 + 标量」的 YAML；不认识的结构（列表、多行块、锚点）一律跳过。
 * dsh 用 yaml 库重写文件时可能换引号风格，这里都能读。
 */
export function parseSimpleYaml(text: string): Obj {
  const root: Obj = {};
  const stack: { indent: number; obj: Obj }[] = [{ indent: -1, obj: root }];
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine.trim() || /^\s*#/.test(rawLine) || /^\s*-/.test(rawLine) || rawLine.trim() === '---') continue;
    const m = /^(\s*)("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^:#\s][^:]*?)\s*:(?:\s+(.*))?\s*$/.exec(rawLine);
    if (!m) continue;
    const indent = m[1]!.length;
    const key = unquote(m[2]!);
    const value = m[3];
    while (stack.length > 1 && stack[stack.length - 1]!.indent >= indent) stack.pop();
    const parent = stack[stack.length - 1]!.obj;
    if (value === undefined || value === '' || /^#/.test(value)) {
      const child: Obj = {};
      parent[key] = child;
      stack.push({ indent, obj: child });
    } else if (value === '{}' ) {
      parent[key] = {};
    } else if (/^[|>]/.test(value)) {
      continue;
    } else {
      parent[key] = unquote(value);
    }
  }
  return root;
}

const yq = (s: string): string => JSON.stringify(s);

/** 生成只含 API Key 的凭据文件 */
export function renderApiKeyCredentials(apiKey: string): string {
  return `version: 1\nrefs:\n  ${DSH_API_KEY_REF}: ${yq(apiKey)}\n`;
}

/** 生成开放平台账号凭据文件（令牌 + 设备 id；格式与 dsh 自己写的一致） */
export function renderAccountCredentials(token: string, deviceId: string, issuer = DSH_PLATFORM_ORIGIN): string {
  return [
    'version: 1',
    'records:',
    `  ${DSH_ACCOUNT_RECORD}:`,
    '    kind: grant',
    '    payload:',
    '      version: 1',
    `      token: ${yq(token)}`,
    `      issuer: ${yq(issuer)}`,
    `  ${DSH_DEVICE_RECORD}:`,
    '    kind: grant',
    '    payload:',
    `      id: ${yq(deviceId)}`,
    '',
  ].join('\n');
}

export interface DshCredentials {
  authMode: DshLoginMethod | null;
  /** 开放平台令牌（只在内存里用，绝不下发 / 记录） */
  token: string | null;
  apiKey: string | null;
  deviceId: string | null;
}

/** 读账号目录里的凭据；文件不在 / 读不了返回 null */
export function readDshCredentials(dir: string): DshCredentials | null {
  let text: string;
  try {
    const p = path.join(dir, DSH_CRED_FILE);
    const st = fs.lstatSync(p);
    if (!st.isFile() || st.size > CRED_FILE_MAX) return null;
    text = fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
  return parseDshCredentials(text);
}

export function parseDshCredentials(text: string): DshCredentials {
  const doc = parseSimpleYaml(text);
  const refs = isObj(doc.refs) ? doc.refs : {};
  const records = isObj(doc.records) ? doc.records : {};
  const grant = isObj(records[DSH_ACCOUNT_RECORD]) ? (records[DSH_ACCOUNT_RECORD] as Obj) : null;
  const payload = grant && grant.kind === 'grant' && isObj(grant.payload) ? grant.payload : null;
  const token = payload ? str(payload.token) : null;
  const dev = isObj(records[DSH_DEVICE_RECORD]) ? (records[DSH_DEVICE_RECORD] as Obj) : null;
  const deviceId = dev && isObj(dev.payload) ? str(dev.payload.id) : null;
  const apiKey = str(refs[DSH_API_KEY_REF]);
  return {
    authMode: token ? 'account' : apiKey ? 'apiKey' : null,
    token,
    apiKey,
    deviceId,
  };
}

/** 有可用凭据（令牌或 API Key） */
export function hasDshCredentials(dir: string): boolean {
  return readDshCredentials(dir)?.authMode != null;
}

export function hashDshApiKey(key: string): string {
  return crypto.createHash('sha256').update('dsh-apikey:' + key.trim()).digest('hex');
}

/**
 * 判重用的身份哈希：开放平台账号用平台用户 id（没有就用邮箱 / 手机号），API Key 用 key 本身的哈希。
 * 认不出返回 null（不参与判重）。
 */
export function computeDshIdentityHash(o: { authMode: DshLoginMethod | null; userId?: string | null; contact?: string | null; apiKeyHash?: string | null }): string | null {
  if (o.authMode === 'apiKey') return o.apiKeyHash ?? null;
  if (o.authMode === 'account') {
    if (o.userId) return crypto.createHash('sha256').update('dsh-user:' + o.userId).digest('hex');
    if (o.contact) return hashEmail(o.contact);
  }
  return null;
}

// ───────────── Cosyee 侧账号元信息 ─────────────

export interface DshAccountMeta {
  method: DshLoginMethod;
  /** API Key 账号的自定义 Base URL；官方地址为 null */
  baseUrl: string | null;
}

export function readDshAccountMeta(dir: string): DshAccountMeta | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, DSH_ACCOUNT_META_FILE), 'utf8')) as unknown;
    if (!isObj(raw)) return null;
    const method = raw.method === 'account' || raw.method === 'apiKey' ? raw.method : null;
    if (!method) return null;
    const baseUrl = typeof raw.baseUrl === 'string' ? (normalizeBaseUrl(raw.baseUrl) ?? null) : null;
    return { method, baseUrl: method === 'apiKey' ? baseUrl : null };
  } catch {
    return null;
  }
}

export function writeDshAccountMeta(dir: string, meta: DshAccountMeta): void {
  fs.writeFileSync(path.join(dir, DSH_ACCOUNT_META_FILE), JSON.stringify(meta) + '\n', { mode: 0o600 });
}

/**
 * 校验并归一自定义 Base URL：只收 http(s)，去掉末尾斜杠；不许带账号密码、查询串、片段。
 * 官方地址（api.deepseek.com）归一为 null。不合法返回 undefined。
 */
export function normalizeBaseUrl(raw: string): string | null | undefined {
  const v = raw.trim();
  if (!v) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return undefined;
  if (u.username || u.password || u.search || u.hash) return undefined;
  const out = `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  if (out === DSH_API_ORIGIN || out === `${DSH_API_ORIGIN}/anthropic`) return null;
  return out;
}

/** 界面上只显示 origin，不带路径 */
export function baseUrlDisplay(baseUrl: string | null): string | null {
  if (!baseUrl) return null;
  try {
    return new URL(baseUrl).host;
  } catch {
    return null;
  }
}

// ───────────── 开放平台 / API 响应 ─────────────

/** 开放平台的统一外壳 { code: 0, data: { biz_code: 0, biz_data } }；不是成功外壳返回 undefined */
export function unwrapPlatform(raw: unknown): { ok: true; data: unknown } | { ok: false; code: number | null; message: string | null } {
  if (!isObj(raw)) return { ok: false, code: null, message: null };
  const code = typeof raw.code === 'number' ? raw.code : null;
  const msg = str(raw.msg) ?? str(raw.message);
  if (code !== 0) return { ok: false, code, message: msg };
  const data = isObj(raw.data) ? raw.data : null;
  if (!data) return { ok: false, code, message: msg };
  const biz = typeof data.biz_code === 'number' ? data.biz_code : 0;
  if (biz !== 0) return { ok: false, code: biz, message: str(data.biz_msg) ?? msg };
  return { ok: true, data: data.biz_data };
}

const decimal = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(v.trim())) return Number(v);
  return null;
};

/** 开放平台账号余额（get_user_summary 的 biz_data）：充值钱包 + 赠送钱包按币种合并 */
export function parseAccountSummary(bizData: unknown, at: number): DshQuota | null {
  if (!isObj(bizData)) return null;
  const normal = Array.isArray(bizData.normal_wallets) ? bizData.normal_wallets : null;
  const bonus = Array.isArray(bizData.bonus_wallets) ? bizData.bonus_wallets : [];
  if (!normal) return null;
  const by = new Map<string, DshWallet>();
  const add = (list: unknown[], kind: 'toppedUp' | 'granted') => {
    for (const w of list) {
      if (!isObj(w)) continue;
      const currency = str(w.currency);
      const bal = decimal(w.balance);
      if (!currency || bal === null) continue;
      const cur = by.get(currency) ?? { currency, total: 0, granted: 0, toppedUp: 0 };
      cur[kind] = (cur[kind] ?? 0) + bal;
      cur.total += bal;
      by.set(currency, cur);
    }
  };
  add(normal, 'toppedUp');
  add(bonus, 'granted');
  const wallets = [...by.values()];
  return { wallets, available: wallets.length ? wallets.some((w) => w.total > 0) : null, fetchedAt: at };
}

/** API Key 余额（GET /user/balance）：{ is_available, balance_infos: [{ currency, total_balance, granted_balance, topped_up_balance }] } */
export function parseApiBalance(raw: unknown, at: number): DshQuota | null {
  if (!isObj(raw) || !Array.isArray(raw.balance_infos)) return null;
  const wallets: DshWallet[] = [];
  for (const b of raw.balance_infos) {
    if (!isObj(b)) continue;
    const currency = str(b.currency);
    const total = decimal(b.total_balance);
    if (!currency || total === null) continue;
    wallets.push({ currency, total, granted: decimal(b.granted_balance), toppedUp: decimal(b.topped_up_balance) });
  }
  return { wallets, available: typeof raw.is_available === 'boolean' ? raw.is_available : null, fetchedAt: at };
}

export interface DshProfile {
  userId: string | null;
  /** 显示用联系方式：手机号（平台已打码）优先，再邮箱 */
  contact: string | null;
}

/** 开放平台 users/current 的 biz_data */
export function parseAccountProfile(bizData: unknown): DshProfile | null {
  if (!isObj(bizData)) return null;
  const userId = str(bizData.id);
  const contact = str(bizData.mobile) ?? str(bizData.mobile_number) ?? str(bizData.email);
  if (!userId && !contact) return null;
  return { userId, contact };
}
