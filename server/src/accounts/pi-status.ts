// Pi 账号目录里凭据文件的纯解析：auth.json（各提供方的 OAuth / API Key）、models.json（自定义 OpenAI 兼容接口）。
// 只读写账号自己的目录；令牌 / Key 不出这个模块（身份只给哈希，邮箱只用来显示）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PI_CUSTOM_PROVIDER, PI_PROVIDERS, type PiLoginMethod } from '@cosyee/shared';
import { piAiProvidersDir, resolvePiInfo } from '../delegate/pi.js';
import { safeModelId } from './model-id.js';
import { pathKey } from '../paths.js';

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
 * - API Key：sha256(provider + key)，仅用于校验凭据是否变化，不用于账号查重；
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
  thinkingLevelMap?: Record<string, string | null>;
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

/** 用户输入的模型 id 列表（逗号 / 空白 / 换行分隔）→ 去重后的 id */
export function parseModelIds(raw: string | readonly string[] | null | undefined): string[] {
  const parts = Array.isArray(raw) ? raw : String(raw ?? '').split(/[\s,，]+/);
  const ids = new Set<string>();
  for (const p of parts) {
    const id = cleanModelId(p);
    if (id) ids.add(id);
  }
  return [...ids];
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
 * 按 id 合并已有模型条目：同 id 未给出的字段（以及其它 Pi 字段）保留，列表顺序按传入顺序。
 */
export function writeCustomModels(dir: string, baseUrl: string, models: readonly PiCustomModel[]): void {
  const file = modelsFile(dir);
  const cur = readObject(file) ?? {};
  const providers = (cur.providers && typeof cur.providers === 'object' && !Array.isArray(cur.providers) ? cur.providers : {}) as Record<string, unknown>;
  const prev = providers[PI_CUSTOM_PROVIDER] && typeof providers[PI_CUSTOM_PROVIDER] === 'object' && !Array.isArray(providers[PI_CUSTOM_PROVIDER])
    ? (providers[PI_CUSTOM_PROVIDER] as Record<string, unknown>)
    : null;
  const prevModels = prev && Array.isArray(prev.models) ? prev.models : [];
  const byId = new Map<string, Record<string, unknown>>();
  for (const m of prevModels) {
    if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
    const id = cleanModelId((m as Record<string, unknown>).id);
    if (id && !byId.has(id)) byId.set(id, m as Record<string, unknown>);
  }
  const nextModels = models.map((m) => {
    const id = cleanModelId(m.id) ?? m.id;
    const old = byId.get(id);
    const entry: Record<string, unknown> = old ? { ...old } : {
      id,
      name: m.name ?? id,
      contextWindow: m.contextWindow ?? 128_000,
      maxTokens: m.maxTokens ?? 16_384,
      reasoning: m.reasoning ?? false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    if (entry.input === undefined) entry.input = ['text', 'image'];
    if (m.name !== undefined) entry.name = m.name;
    if (m.contextWindow !== undefined) entry.contextWindow = m.contextWindow;
    if (m.maxTokens !== undefined) entry.maxTokens = m.maxTokens;
    if (m.reasoning !== undefined) {
      entry.reasoning = m.reasoning;
      if (!m.reasoning && m.thinkingLevelMap === undefined) delete entry.thinkingLevelMap;
    }
    if (m.thinkingLevelMap !== undefined) entry.thinkingLevelMap = m.thinkingLevelMap;
    return entry;
  });
  providers[PI_CUSTOM_PROVIDER] = {
    ...(prev ?? {}),
    name: prev && typeof prev.name === 'string' && prev.name ? prev.name : hostOf(baseUrl) ?? 'Custom',
    api: prev && typeof prev.api === 'string' && prev.api ? prev.api : 'openai-completions',
    baseUrl,
    models: nextModels,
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

// ───────────── 自定义接口模型能力（reasoning levels） ─────────────
// 上游 /models?client_version=1 的响应与 Pi 原生 thinkingLevelMap 的交集映射。
// 能力声明（含描述、默认档）另存账号目录 pi-capabilities.json；models.json 只更新 reasoning / thinkingLevelMap。
export interface PiCapabilities {
  levels: string[];
  defaultEffort?: string;
  effortDescriptions?: Record<string, string>;
}

/** 自定义接口模型范围的来源：普通自动读全量 / 指定列表 */
export type PiCustomRange = 'auto' | 'specified';

export interface PiCatalogModel extends PiCapabilities {
  id: string;
  /** false = 旧 /models 的 data[].id 列表，没有能力声明；合并时保留旧能力 */
  declared?: boolean;
}

export const PI_CAPABILITIES_FILE = 'pi-capabilities.json';
export const PI_MODELS_BACKUP_FILE = 'models.json.bak';
export const PI_CAPABILITIES_TTL_MS = 15 * 60_000;
export const PI_CAPABILITIES_FAILURE_TTL_MS = 60_000;
const CAPABILITY_MAX_LEVELS = 64;
const CAPABILITY_LEVEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CAPABILITY_DESC_MAX = 300;
const PI_FETCH_BODY_MAX = 4 * 1024 * 1024;
const PI_FETCH_TIMEOUT_MS = 15_000;
const NATIVE_LEVELS_FALLBACK = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
// Pi 的 getSupportedThinkingLevels：xhigh / max 是 opt-in，缺失时省略即隐藏；其余隐式档缺失必须写 null
const OPT_IN_THINKING_LEVELS = new Set(['xhigh', 'max']);

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function cleanModelId(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > 200 || /[\x00-\x1f\x7f]/.test(s)) return null;
  return s;
}

function cleanEffort(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return CAPABILITY_LEVEL_RE.test(s) ? s : null;
}

function cleanDescription(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '').trim();
  return s ? s.slice(0, CAPABILITY_DESC_MAX) : null;
}

function parseReasoningLevels(raw: unknown): { levels: string[]; descriptions: Record<string, string> } {
  const levels: string[] = [];
  const descriptions: Record<string, string> = {};
  const seen = new Set<string>();
  const list = typeof raw === 'string' ? [raw] : raw;
  if (!Array.isArray(list)) return { levels, descriptions };
  for (const item of list) {
    if (levels.length >= CAPABILITY_MAX_LEVELS) break;
    let effort: string | null = null;
    let desc: string | null = null;
    if (typeof item === 'string') effort = cleanEffort(item);
    else if (isRecord(item)) {
      effort = cleanEffort(item.effort);
      desc = cleanDescription(item.description);
    }
    if (!effort) continue;
    const key = effort.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    levels.push(effort);
    if (desc) descriptions[effort] = desc;
  }
  return { levels, descriptions };
}

function parseCapabilityRecord(raw: unknown): PiCapabilities | null {
  if (!isRecord(raw)) return null;
  const levels: string[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw.levels)) {
    for (const item of raw.levels) {
      if (levels.length >= CAPABILITY_MAX_LEVELS) break;
      const effort = cleanEffort(item);
      if (!effort) continue;
      const key = effort.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      levels.push(effort);
    }
  }
  const out: PiCapabilities = { levels };
  const def = cleanEffort(raw.defaultEffort);
  if (def) out.defaultEffort = def;
  if (isRecord(raw.effortDescriptions)) {
    const descs: Record<string, string> = {};
    let n = 0;
    for (const [k, v] of Object.entries(raw.effortDescriptions)) {
      if (n >= CAPABILITY_MAX_LEVELS) break;
      const effort = cleanEffort(k);
      const desc = cleanDescription(v);
      if (!effort || !desc || effort in descs) continue;
      descs[effort] = desc;
      n++;
    }
    if (n) out.effortDescriptions = descs;
  }
  return out;
}

function cloneCapability(cap: PiCapabilities): PiCapabilities {
  const out: PiCapabilities = { levels: [...cap.levels] };
  if (cap.defaultEffort) out.defaultEffort = cap.defaultEffort;
  if (cap.effortDescriptions && Object.keys(cap.effortDescriptions).length) out.effortDescriptions = { ...cap.effortDescriptions };
  return out;
}

function capabilityFromCatalog(m: PiCatalogModel): PiCapabilities {
  return cloneCapability({
    levels: m.levels,
    ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
    ...(m.effortDescriptions ? { effortDescriptions: m.effortDescriptions } : {}),
  });
}

/** 解析 /models?client_version=1 的 {models:[{slug,supported_reasoning_levels,default_reasoning_level}]}；兼容旧 {data:[{id}]} */
export function parsePiModelCatalog(body: unknown): PiCatalogModel[] {
  if (!isRecord(body)) return [];
  if (Array.isArray(body.models)) {
    const out: PiCatalogModel[] = [];
    const seen = new Set<string>();
    for (const item of body.models) {
      if (!isRecord(item)) continue;
      const id = cleanModelId(item.slug);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const { levels, descriptions } = parseReasoningLevels(item.supported_reasoning_levels);
      const cap: PiCatalogModel = { id, levels, declared: true };
      const def = cleanEffort(item.default_reasoning_level);
      if (def) cap.defaultEffort = def;
      if (Object.keys(descriptions).length) cap.effortDescriptions = descriptions;
      out.push(cap);
    }
    return out;
  }
  if (Array.isArray(body.data)) {
    const ids = parseModelIds(body.data.map((m) => (isRecord(m) && typeof m.id === 'string' ? m.id : '')));
    return ids.map((id) => ({ id, levels: [], declared: false }));
  }
  return [];
}

/** 解析普通 /models 的全量模型 id（{data:[{id}]}、{models:[{id|slug}]} 或数组） */
export function parsePiModelsListResponse(body: unknown): string[] {
  const list = Array.isArray(body)
    ? body
    : isRecord(body)
      ? Array.isArray(body.data)
        ? body.data
        : Array.isArray(body.models)
          ? body.models
          : []
      : [];
  const ids = new Set<string>();
  for (const item of list) {
    const id = cleanModelId(isRecord(item) ? item.id ?? item.slug : item);
    if (id) ids.add(id);
  }
  return [...ids];
}

/** 归一测试注入的 fetchModels 返回值：string[]（旧）、原始 models 数组、或已解析的 PiCatalogModel[] */
export function normalizePiFetchResult(raw: unknown): PiCatalogModel[] {
  if (Array.isArray(raw)) {
    if (!raw.length) return [];
    if (raw.every((x) => typeof x === 'string')) {
      return parseModelIds(raw).map((id) => ({ id, levels: [], declared: false }));
    }
    const looksRaw = raw.some((x) => isRecord(x) && (typeof x.slug === 'string' || 'supported_reasoning_levels' in x || 'default_reasoning_level' in x));
    if (looksRaw) {
      return parsePiModelCatalog({
        models: raw.map((x) => (isRecord(x) && typeof x.slug !== 'string' && typeof x.id === 'string' ? { ...x, slug: x.id } : x)),
      });
    }
    const out: PiCatalogModel[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (!isRecord(item)) continue;
      const id = cleanModelId(item.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const hasCap = Array.isArray(item.levels) || typeof item.defaultEffort === 'string' || isRecord(item.effortDescriptions);
      const cap = parseCapabilityRecord(item) ?? { levels: [] };
      out.push({ id, ...cap, declared: hasCap ? item.declared !== false : false });
    }
    return out;
  }
  if (isRecord(raw)) return parsePiModelCatalog(raw);
  return [];
}

const nativeLevelsCache = new Map<string, string[]>();

function parseJsArrayDecl(text: string, name: string, arrays: Map<string, string[]>): string[] | null {
  const m = new RegExp(`\\b${name}\\s*=\\s*\\[([^\\]]*)\\]`).exec(text);
  if (!m) return null;
  const out: string[] = [];
  for (const token of m[1]!.split(',')) {
    const t = token.trim();
    if (!t) continue;
    const q = /^(['"])((?:\\.|(?!\1).)*)\1$/.exec(t);
    if (q) {
      out.push(q[2]!);
      continue;
    }
    const sp = /^\.\.\.\s*([A-Za-z_$][\w$]*)$/.exec(t);
    if (sp && arrays.has(sp[1]!)) {
      out.push(...arrays.get(sp[1]!)!);
      continue;
    }
    return null;
  }
  const cleaned: string[] = [];
  for (const l of out) {
    const level = cleanEffort(l)?.toLowerCase();
    if (level && !cleaned.includes(level)) cleaned.push(level);
  }
  return cleaned.length ? cleaned : null;
}

function parseModelSchemaJs(text: string): string[] | null {
  const arrays = new Map<string, string[]>();
  const thinking = parseJsArrayDecl(text, 'THINKING_LEVELS', arrays);
  if (thinking) arrays.set('THINKING_LEVELS', thinking);
  const model = parseJsArrayDecl(text, 'MODEL_THINKING_LEVELS', arrays);
  if (model && model.includes('off')) return model;
  return thinking ? ['off', ...thinking.filter((l) => l !== 'off')] : null;
}

function parseModelsJs(text: string): string[] | null {
  const levels = parseJsArrayDecl(text, 'EXTENDED_THINKING_LEVELS', new Map());
  return levels && levels.includes('off') ? levels : null;
}

function parseModelsSchemaJson(text: string): string[] | null {
  try {
    const obj = JSON.parse(text) as unknown;
    const defs = isRecord(obj) && isRecord(obj.$defs) ? obj.$defs : null;
    const map = defs && isRecord(defs.ThinkingLevelMap) ? defs.ThinkingLevelMap : null;
    const props = map && isRecord(map.properties) ? map.properties : null;
    if (!props) return null;
    const levels = Object.keys(props).map((k) => cleanEffort(k)?.toLowerCase()).filter((x): x is string => !!x);
    return levels.includes('off') ? levels : null;
  } catch {
    return null;
  }
}

function readParsedLevels(file: string, parse: (text: string) => string[] | null): string[] | null {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return null;
    const key = `${file}|${st.mtimeMs}|${st.size}`;
    const hit = nativeLevelsCache.get(key);
    if (hit) return hit;
    const levels = parse(fs.readFileSync(file, 'utf8'));
    if (levels && levels.length) {
      if (nativeLevelsCache.size >= 16) nativeLevelsCache.clear();
      nativeLevelsCache.set(key, levels);
      return levels;
    }
  } catch { /* ignore */ }
  return null;
}

/** 已安装 Pi 原生 schema 的思考档位；优先读 pi-ai 的 MODEL_THINKING_LEVELS，再退化到等效数据 */
export function piNativeThinkingLevels(): string[] {
  try {
    const info = resolvePiInfo();
    const roots = info?.pkgRoot ? [info.pkgRoot] : [];
    const files: { file: string; parse: (text: string) => string[] | null }[] = [];
    for (const root of roots) {
      const providers = info ? piAiProvidersDir(info) : null;
      if (providers) {
        files.push({ file: path.join(providers, 'model-schema.js'), parse: parseModelSchemaJs });
        files.push({ file: path.join(providers, '..', 'models.js'), parse: parseModelsJs });
      }
      files.push({ file: path.join(root, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'providers', 'model-schema.js'), parse: parseModelSchemaJs });
      files.push({ file: path.join(root, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'models.js'), parse: parseModelsJs });
      files.push({ file: path.join(root, '..', 'pi-ai', 'dist', 'providers', 'model-schema.js'), parse: parseModelSchemaJs });
      files.push({ file: path.join(root, '..', 'pi-ai', 'dist', 'models.js'), parse: parseModelsJs });
      files.push({ file: path.join(root, 'schemas', 'models.schema.json'), parse: parseModelsSchemaJson });
    }
    for (const f of files) {
      const levels = readParsedLevels(f.file, f.parse);
      if (levels) return levels;
    }
  } catch { /* ignore */ }
  return [...NATIVE_LEVELS_FALLBACK];
}

/** 上游声明 ∩ Pi 原生档位；none/off → off，未知档（ultra/persistent）不写入原生 map */
export function buildPiThinkingLevelMap(
  levels: readonly string[],
  nativeLevels: readonly string[] = piNativeThinkingLevels(),
): { reasoning: boolean; thinkingLevelMap?: Record<string, string | null> } {
  const declared = new Map<string, string>();
  for (const raw of levels) {
    const effort = cleanEffort(raw);
    if (!effort) continue;
    const key = effort.toLowerCase();
    if (!declared.has(key)) declared.set(key, effort);
  }
  const anyThinking = nativeLevels.some((level) => {
    const k = level.toLowerCase();
    return k !== 'off' && declared.has(k);
  });
  if (!anyThinking) return { reasoning: false };
  const map: Record<string, string | null> = {};
  for (const level of nativeLevels) {
    const key = level.toLowerCase();
    if (key === 'off') {
      map[level] = declared.get('none') ?? declared.get('off') ?? null;
      continue;
    }
    const value = declared.get(key);
    if (value !== undefined) map[level] = value;
    else if (!OPT_IN_THINKING_LEVELS.has(key)) map[level] = null;
  }
  return { reasoning: true, thinkingLevelMap: map };
}

interface CustomAccountView {
  provider: Record<string, unknown>;
  baseUrl: string;
  models: unknown[];
  modelIds: string[];
}

function readCustomAccountView(dir: string): CustomAccountView | null {
  const root = readObject(modelsFile(dir));
  if (!root || !isRecord(root.providers)) return null;
  const provider = root.providers[PI_CUSTOM_PROVIDER];
  if (!isRecord(provider)) return null;
  const baseUrl = normalizeBaseUrl(typeof provider.baseUrl === 'string' ? provider.baseUrl : '');
  if (!baseUrl) return null;
  const models = Array.isArray(provider.models) ? provider.models : [];
  const modelIds = new Set<string>();
  for (const m of models) {
    if (!isRecord(m)) continue;
    const id = cleanModelId(m.id);
    if (id) modelIds.add(id);
  }
  return { provider, baseUrl, models, modelIds: [...modelIds] };
}

/** 读自定义提供方 models 数组的原始条目副本（保留 Pi 字段）；非自定义账号返回空 */
export function readPiCustomModelEntries(dir: string): Record<string, unknown>[] {
  const view = readCustomAccountView(dir);
  if (!view) return [];
  return view.models.filter(isRecord).map((m) => ({ ...m }));
}

interface CapabilitiesSnapshot {
  baseUrl?: string;
  checkedAt?: number;
  range?: PiCustomRange;
  models: Record<string, PiCapabilities>;
}

function readCapabilitiesSnapshot(dir: string): CapabilitiesSnapshot | null {
  const raw = readObject(path.join(dir, PI_CAPABILITIES_FILE));
  if (!raw) return null;
  const models: Record<string, PiCapabilities> = Object.create(null);
  if (isRecord(raw.models)) {
    for (const [rawId, rawCap] of Object.entries(raw.models)) {
      const id = cleanModelId(rawId);
      const cap = parseCapabilityRecord(rawCap);
      if (id && cap) models[id] = cap;
    }
  }
  const baseUrl = typeof raw.baseUrl === 'string' ? normalizeBaseUrl(raw.baseUrl) ?? undefined : undefined;
  const checkedAt = typeof raw.checkedAt === 'number' && Number.isFinite(raw.checkedAt) ? raw.checkedAt : undefined;
  const range = raw.range === 'auto' || raw.range === 'specified' ? raw.range : undefined;
  return {
    ...(baseUrl ? { baseUrl } : {}),
    ...(checkedAt !== undefined ? { checkedAt } : {}),
    ...(range ? { range } : {}),
    models,
  };
}

/** 读能力快照里记录的模型范围来源；没有记录返回 null */
export function readPiCustomRange(dir: string): PiCustomRange | null {
  try {
    return readCapabilitiesSnapshot(dir)?.range ?? null;
  } catch {
    return null;
  }
}

/**
 * 旧账号首次迁移前持久备份原 models.json（单次、不覆盖）；只复制 models.json，不碰凭据文件。
 * 已经迁移过（有 pi-capabilities.json）或没有 models.json 时不碰；备份失败抛错，让调用方中止迁移。
 */
function backupLegacyModelsIfNeeded(dir: string): void {
  if (fs.existsSync(path.join(dir, PI_CAPABILITIES_FILE))) return;
  const file = modelsFile(dir);
  if (!fs.existsSync(file)) return;
  const backup = path.join(dir, PI_MODELS_BACKUP_FILE);
  if (fs.existsSync(backup)) return;
  const tmp = `${backup}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.copyFileSync(file, tmp);
    try { fs.chmodSync(tmp, 0o600); } catch { /* ignore */ }
    if (fs.existsSync(backup)) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      return;
    }
    fs.renameSync(tmp, backup);
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

function deriveCapabilitiesFromModel(entry: Record<string, unknown>, nativeLevels: readonly string[] = piNativeThinkingLevels()): PiCapabilities {
  if (entry.reasoning !== true) return { levels: [] };
  const map = entry.thinkingLevelMap;
  const levels: string[] = [];
  if (isRecord(map)) {
    for (const level of nativeLevels) {
      const v = map[level];
      if (typeof v !== 'string' || !v) continue;
      levels.push(level.toLowerCase() === 'off' ? 'none' : level);
    }
  } else {
    for (const level of nativeLevels) {
      const k = level.toLowerCase();
      if (OPT_IN_THINKING_LEVELS.has(k)) continue;
      levels.push(k === 'off' ? 'none' : level);
    }
  }
  return { levels };
}

function applyCapabilitiesToModel(entry: Record<string, unknown>, cap: PiCapabilities, nativeLevels: readonly string[] = piNativeThinkingLevels()): Record<string, unknown> {
  const mapped = buildPiThinkingLevelMap(cap.levels, nativeLevels);
  const next: Record<string, unknown> = { ...entry, reasoning: mapped.reasoning };
  if (mapped.reasoning) next.thinkingLevelMap = mapped.thinkingLevelMap;
  else delete next.thinkingLevelMap;
  return next;
}

/**
 * 读账号目录里自定义接口模型的能力声明（按裸 id，含上游声明的全部档位/默认档/描述）。
 * 没有 pi-capabilities.json 时从 models.json 的 reasoning / thinkingLevelMap 迁移推导。
 */
export function readPiCapabilities(dir: string): Record<string, PiCapabilities> {
  try {
    const view = readCustomAccountView(dir);
    if (!view) return {};
    const snapshot = readCapabilitiesSnapshot(dir);
    const out: Record<string, PiCapabilities> = Object.create(null);
    const nativeLevels = view.modelIds.length ? piNativeThinkingLevels() : [];
    for (const entry of view.models) {
      if (!isRecord(entry)) continue;
      const id = cleanModelId(entry.id);
      if (!id || id in out) continue;
      const saved = snapshot?.models[id];
      out[id] = saved ? cloneCapability(saved) : deriveCapabilitiesFromModel(entry, nativeLevels);
    }
    return out;
  } catch {
    return {};
  }
}

/** 按 id 合并模型列表与能力（重登保留普通/指定范围，已有字段保留） */
export function mergePiCustomModels(o: {
  existing?: readonly unknown[];
  ids: readonly string[];
  catalog?: readonly PiCatalogModel[];
  oldCapabilities?: Record<string, PiCapabilities>;
}): { models: Record<string, unknown>[]; capabilities: Record<string, PiCapabilities> } {
  const existingById = new Map<string, Record<string, unknown>>();
  for (const m of o.existing ?? []) {
    if (!isRecord(m)) continue;
    const id = cleanModelId(m.id);
    if (id && !existingById.has(id)) existingById.set(id, m);
  }
  const catalogById = new Map<string, PiCatalogModel>();
  for (const m of o.catalog ?? []) {
    if (m.declared === false || catalogById.has(m.id)) continue;
    catalogById.set(m.id, m);
  }
  const models: Record<string, unknown>[] = [];
  const capabilities: Record<string, PiCapabilities> = Object.create(null);
  const seen = new Set<string>();
  const nativeLevels = piNativeThinkingLevels();
  for (const rawId of o.ids) {
    const id = cleanModelId(rawId);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const old = existingById.get(id);
    let entry: Record<string, unknown> = old ? { ...old, id } : {
      id,
      name: id,
      contextWindow: 128_000,
      maxTokens: 16_384,
      reasoning: false,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    if (entry.input === undefined) entry.input = ['text', 'image'];
    const cat = catalogById.get(id);
    if (cat) {
      const cap = capabilityFromCatalog(cat);
      entry = applyCapabilitiesToModel(entry, cap, nativeLevels);
      capabilities[id] = cap;
    } else {
      const oldCap = o.oldCapabilities && Object.hasOwn(o.oldCapabilities, id) ? o.oldCapabilities[id] : undefined;
      capabilities[id] = oldCap ? cloneCapability(oldCap) : deriveCapabilitiesFromModel(entry, nativeLevels);
    }
    models.push(entry);
  }
  return { models, capabilities };
}

/**
 * 原子备份写多个 JSON：先在内存/同目录临时文件写好，备份现有文件后原子替换；任一步失败回滚并保留旧文件。
 * 备份文件成功后清理，不留在账号目录里。
 */
function writeJsonFilesAtomic(files: readonly { file: string; value: unknown }[]): void {
  const stamp = crypto.randomBytes(5).toString('hex');
  const pending: { file: string; tmp: string; bak: string; had: boolean; installed: boolean }[] = [];
  try {
    for (const f of files) {
      fs.mkdirSync(path.dirname(f.file), { recursive: true, mode: 0o700 });
      const tmp = `${f.file}.${process.pid}.${stamp}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(f.value, null, 2), { mode: 0o600 });
      pending.push({ file: f.file, tmp, bak: `${f.file}.${stamp}.bak`, had: false, installed: false });
    }
    for (const p of pending) {
      if (fs.existsSync(p.file)) {
        fs.copyFileSync(p.file, p.bak);
        try { fs.chmodSync(p.bak, 0o600); } catch { /* ignore */ }
        p.had = true;
      }
    }
    for (const p of pending) {
      fs.renameSync(p.tmp, p.file);
      p.installed = true;
    }
  } catch (e) {
    for (const p of [...pending].reverse()) {
      try {
        if (p.installed) {
          if (p.had) fs.copyFileSync(p.bak, p.file);
          else fs.unlinkSync(p.file);
        }
      } catch { /* ignore */ }
      try { if (fs.existsSync(p.tmp)) fs.unlinkSync(p.tmp); } catch { /* ignore */ }
    }
    for (const p of pending) { try { if (p.had) fs.unlinkSync(p.bak); } catch { /* ignore */ } }
    throw e;
  }
  for (const p of pending) {
    try { if (p.had) fs.unlinkSync(p.bak); } catch { /* ignore */ }
    try { if (fs.existsSync(p.tmp)) fs.unlinkSync(p.tmp); } catch { /* ignore */ }
  }
}

/**
 * 自定义账号登录/重登准备 models.json 与能力快照：ids 决定范围与顺序；同 id 的既有模型字段/旧能力保留；
 * 上游新声明的能力按 id 合并。sourceDir 为重登时的原账号目录。
 */
export function preparePiCustomModels(o: {
  dir: string;
  baseUrl: string;
  ids: readonly string[];
  catalog?: readonly PiCatalogModel[];
  sourceDir?: string | null;
  /** 普通全量自动列表 / 用户指定范围；未传沿用旧快照 */
  range?: PiCustomRange;
  /** 本次成功拉取上游能力的时刻；未传沿用 sourceDir 且地址未变时的旧时间，否则不留时间 */
  checkedAt?: number;
}): void {
  const baseUrl = normalizeBaseUrl(o.baseUrl);
  if (!baseUrl) throw new Error('invalid baseUrl');
  if (o.sourceDir) backupLegacyModelsIfNeeded(o.sourceDir);
  const sourceView = o.sourceDir ? readCustomAccountView(o.sourceDir) : null;
  const sourceCaps = o.sourceDir ? readPiCapabilities(o.sourceDir) : undefined;
  const sourceSnapshot = o.sourceDir ? readCapabilitiesSnapshot(o.sourceDir) : null;
  const merged = mergePiCustomModels({ existing: sourceView?.models, ids: o.ids, catalog: o.catalog, oldCapabilities: sourceCaps });
  const current = readObject(modelsFile(o.dir)) ?? {};
  const providers = isRecord(current.providers) ? { ...current.providers } : {};
  const sourceProvider = sourceView?.provider ?? (isRecord(providers[PI_CUSTOM_PROVIDER]) ? providers[PI_CUSTOM_PROVIDER] as Record<string, unknown> : {});
  providers[PI_CUSTOM_PROVIDER] = {
    ...sourceProvider,
    name: typeof sourceProvider.name === 'string' && sourceProvider.name ? sourceProvider.name : hostOf(baseUrl) ?? 'Custom',
    api: typeof sourceProvider.api === 'string' && sourceProvider.api ? sourceProvider.api : 'openai-completions',
    baseUrl,
    models: merged.models,
  };
  const coveredBySource = !!sourceSnapshot
    && sourceSnapshot.baseUrl === baseUrl
    && o.ids.every((rawId) => {
      const id = cleanModelId(rawId);
      return !!id && id in sourceSnapshot.models;
    });
  const checkedAt = o.checkedAt ?? (coveredBySource ? sourceSnapshot.checkedAt : undefined);
  const range = o.range ?? sourceSnapshot?.range;
  const snapshot = {
    version: 1,
    baseUrl,
    ...(checkedAt !== undefined ? { checkedAt } : {}),
    ...(range ? { range } : {}),
    models: merged.capabilities,
  };
  writeJsonFilesAtomic([
    { file: modelsFile(o.dir), value: { ...current, providers } },
    { file: path.join(o.dir, PI_CAPABILITIES_FILE), value: snapshot },
  ]);
}

export class PiModelsFetchError extends Error {
  constructor(
    readonly kind: 'auth' | 'http' | 'too_large' | 'invalid' | 'network',
    readonly status?: number,
    message?: string,
  ) {
    super(message ?? kind);
    this.name = 'PiModelsFetchError';
  }
}

function piCustomModelsEndpoint(baseUrl: string, query: string): string | null {
  const normalized = normalizeBaseUrl(baseUrl);
  if (!normalized) return null;
  try {
    const base = new URL(normalized);
    const endpoint = new URL(normalized);
    endpoint.pathname = `${base.pathname.replace(/\/+$/, '')}/models`;
    endpoint.search = query;
    endpoint.hash = '';
    return endpoint.origin === base.origin ? endpoint.toString() : null;
  } catch {
    return null;
  }
}

/** 普通全量模型列表地址：与 baseUrl 同源、保留其路径前缀 */
export function piCustomModelsListUrl(baseUrl: string): string | null {
  return piCustomModelsEndpoint(baseUrl, '');
}

/** 自定义接口能力目录地址：与 baseUrl 同源、保留其路径前缀，固定 client_version=1 */
export function piCustomModelsUrl(baseUrl: string): string | null {
  return piCustomModelsEndpoint(baseUrl, 'client_version=1');
}

export type PiFetch = (url: string, init: RequestInit) => Promise<Response>;

async function fetchPiJson(baseUrl: string, endpoint: string | null, apiKey: string, timeoutMs: number, signal?: AbortSignal, request: PiFetch = fetch): Promise<unknown> {
  if (!endpoint) throw new PiModelsFetchError('invalid', undefined, '接口地址不合法');
  const baseOrigin = new URL(normalizeBaseUrl(baseUrl)!).origin;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  timer.unref?.();
  let res: Response | undefined;
  try {
    res = await request(endpoint, {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      credentials: 'omit',
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, ac.signal]) : ac.signal,
    });
    if ((res as { redirected?: boolean }).redirected === true) throw new PiModelsFetchError('network', undefined, '接口返回了重定向');
    if (typeof res.url === 'string' && res.url) {
      let responseOrigin: string | null = null;
      try {
        const u = new URL(res.url);
        responseOrigin = u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
      } catch { responseOrigin = null; }
      if (responseOrigin !== baseOrigin) throw new PiModelsFetchError('network', undefined, '接口响应来自其它来源');
    }
    if (res.status === 401 || res.status === 403) throw new PiModelsFetchError('auth', res.status);
    if (!res.ok) throw new PiModelsFetchError('http', res.status);
    const len = Number(res.headers?.get?.('content-length') ?? '');
    if (Number.isFinite(len) && len > PI_FETCH_BODY_MAX) throw new PiModelsFetchError('too_large');
    const text = await res.text();
    if (text.length > PI_FETCH_BODY_MAX) throw new PiModelsFetchError('too_large');
    try { return JSON.parse(text) as unknown; } catch { throw new PiModelsFetchError('invalid', undefined, '响应不是合法 JSON'); }
  } catch (e) {
    if (e instanceof PiModelsFetchError) throw e;
    throw new PiModelsFetchError('network', undefined, e instanceof Error ? e.message : String(e));
  } finally {
    clearTimeout(timer);
    if (res?.body && !res.bodyUsed) await res.body.cancel().catch(() => {});
  }
}

/**
 * 安全读取普通 /models 全量模型列表：
 * 不跟随重定向、只向同源发 Key、限制超时/大小；兼容 {data:[{id}]} / {models:[...]}。
 */
export async function fetchPiModelsList(baseUrl: string, apiKey: string, timeoutMs = PI_FETCH_TIMEOUT_MS, signal?: AbortSignal, request?: PiFetch): Promise<string[]> {
  const body = await fetchPiJson(baseUrl, piCustomModelsListUrl(baseUrl), apiKey, timeoutMs, signal, request);
  return parsePiModelsListResponse(body).filter(id => safeModelId(id, apiKey));
}

/**
 * 安全读取自定义接口同源 /models?client_version=1：
 * 不跟随重定向、只向同源发 Key、限制超时/大小；响应只按白名单字段解析，不把其它远端字段带进配置。
 */
export async function fetchPiModelsCatalog(baseUrl: string, apiKey: string, timeoutMs = PI_FETCH_TIMEOUT_MS, signal?: AbortSignal, request?: PiFetch): Promise<PiCatalogModel[]> {
  const body = await fetchPiJson(baseUrl, piCustomModelsUrl(baseUrl), apiKey, timeoutMs, signal, request);
  return parsePiModelCatalog(body).filter(model => safeModelId(model.id, apiKey));
}

function customAccountAuth(dir: string): { baseUrl: string; apiKey: string; view: CustomAccountView } | null {
  const view = readCustomAccountView(dir);
  if (!view || !view.modelIds.length) return null;
  const cred = readPiCredential(dir, PI_CUSTOM_PROVIDER);
  if (!cred || cred.type !== 'api_key') return null;
  return { baseUrl: view.baseUrl, apiKey: cred.key, view };
}

function capabilitiesFresh(dir: string, acc: { baseUrl: string; view: CustomAccountView }, now: number): boolean {
  const snapshot = readCapabilitiesSnapshot(dir);
  if (!snapshot || snapshot.baseUrl !== acc.baseUrl) return false;
  if (snapshot.checkedAt === undefined || now < snapshot.checkedAt || now - snapshot.checkedAt >= PI_CAPABILITIES_TTL_MS) return false;
  for (const id of acc.view.modelIds) if (!(id in snapshot.models)) return false;
  return true;
}

export class PiModelManagementError extends Error {
  override name = 'PiModelManagementError';
  constructor(message: string, readonly linked = false) { super(message); }
}

const PI_MODEL_FILES = ['auth.json', 'models.json', PI_CAPABILITIES_FILE, PI_MODELS_BACKUP_FILE];
const samePath = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;

/**
 * 模型管理只读写真实账号目录：目录本身、上级链路和模型相关文件都不能经过目录链接或文件链接，
 * 给出账号根时真实目录还必须在真实根下。异步请求返回后、写入前要再调一次。
 */
export function plainPiAccountDir(dir: string, root?: string, rpc = false): string {
  const resolved = path.resolve(dir);
  let stat: fs.Stats;
  try { stat = fs.lstatSync(resolved); } catch { throw new PiModelManagementError('Pi 账号目录不存在'); }
  const linked = () => new PiModelManagementError('Pi 账号目录经过目录链接，为安全不读写其中的模型配置', true);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw linked();
  const real = fs.realpathSync.native(resolved);
  if (!samePath(real, resolved)) throw linked();
  if (root !== undefined) {
    const base = path.resolve(root);
    const realBase = fs.realpathSync.native(base);
    if (!samePath(realBase, base) || fs.lstatSync(base).isSymbolicLink()) throw linked();
    const rel = path.relative(realBase, real);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new PiModelManagementError('Pi 账号目录不在账号根目录下，为安全不读写其中的模型配置', true);
    }
  }
  if (rpc) {
    const sessions = path.join(resolved, 'sessions');
    const entry = fs.lstatSync(sessions, { throwIfNoEntry: false });
    if (entry && (entry.isSymbolicLink() || !entry.isDirectory() || !samePath(fs.realpathSync.native(sessions), sessions))) throw linked();
  }
  for (const name of rpc ? [...PI_MODEL_FILES, 'settings.json'] : PI_MODEL_FILES) {
    let file: fs.Stats;
    try { file = fs.lstatSync(path.join(resolved, name)); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new PiModelManagementError(`无法检查 Pi 账号目录中的 ${name}`);
    }
    if (file.isSymbolicLink() || (file.isFile() && file.nlink > 1)) throw new PiModelManagementError(`Pi 账号目录中的 ${name} 是文件链接，为安全不读写`, true);
    if (!file.isFile()) throw new PiModelManagementError(`Pi 账号目录中的 ${name} 不是普通文件`);
  }
  return resolved;
}

// 同目录只允许最新的写操作提交；显式保存优先于后台刷新。任务完成即移除。
const pendingWrites = new Map<string, { token: symbol; kind: 'save' | 'sync' | 'capabilities'; key: string; task?: Promise<void> }>();
const ensureFailures = new Map<string, number>();

type CustomAuth = NonNullable<ReturnType<typeof customAccountAuth>>;

function currentCustomView(dir: string, acc: CustomAuth): CustomAccountView | null {
  const fresh = customAccountAuth(dir);
  return fresh && fresh.baseUrl === acc.baseUrl && fresh.apiKey === acc.apiKey ? fresh.view : null;
}

function accountKey(dir: string, acc: CustomAuth): string {
  const { identity } = piIdentity(PI_CUSTOM_PROVIDER, { type: 'api_key', key: acc.apiKey });
  return sha(`${pathKey(dir)}\0${acc.baseUrl}\0${identity}`);
}

function requireCurrent(dir: string, acc: CustomAuth, token?: symbol): CustomAccountView {
  const view = currentCustomView(dir, acc);
  if (!view || (token && pendingWrites.get(pathKey(dir))?.token !== token)) {
    throw new PiModelManagementError('账号或模型配置已变化，请重试');
  }
  return view;
}

function managementError(error: unknown, fallback: string): PiModelManagementError {
  if (error instanceof PiModelManagementError) return error;
  if (error instanceof PiModelsFetchError) {
    if (error.kind === 'auth') return new PiModelManagementError('自定义接口认证失败，请检查凭据');
    if (error.kind === 'too_large') return new PiModelManagementError('自定义接口模型列表过大');
    return new PiModelManagementError('获取自定义接口模型信息失败，请检查接口后重试');
  }
  return new PiModelManagementError(fallback);
}

async function upstreamIds(acc: CustomAuth, signal?: AbortSignal, fetcher?: PiFetch): Promise<string[]> {
  // 列表入口统一过滤回显，登录拉取与此处的预览、自动保存都不能绕过。
  const ids = await fetchPiModelsList(acc.baseUrl, acc.apiKey, PI_FETCH_TIMEOUT_MS, signal, fetcher);
  if (!ids.length) throw new PiModelManagementError('自定义接口未返回有效模型');
  return ids;
}

function customRange(dir: string, acc: CustomAuth): PiCustomRange {
  const snapshot = readCapabilitiesSnapshot(dir);
  return snapshot?.range === 'auto' && (!snapshot.baseUrl || snapshot.baseUrl === acc.baseUrl) ? 'auto' : 'specified';
}

export async function managePiCustomModels(
  dir: string,
  request: { action: 'read' | 'preview' | 'save'; range?: PiCustomRange; models?: string[]; signal?: AbortSignal },
  root?: string,
  fetcher?: PiFetch,
): Promise<{ range: PiCustomRange; models: string[] }> {
  try {
    const resolved = plainPiAccountDir(dir, root);
    const acc = customAccountAuth(resolved);
    if (!acc) throw new PiModelManagementError('仅支持已配置凭据和模型的自定义接口');
    if (request.action === 'read') {
      const models = acc.view.modelIds.filter(id => safeModelId(id, acc.apiKey));
      if (!models.length) throw new PiModelManagementError('自定义接口未返回有效模型');
      return { range: customRange(resolved, acc), models };
    }
    if (request.action === 'preview') {
      const models = await upstreamIds(acc, request.signal, fetcher);
      plainPiAccountDir(resolved, root);
      requireCurrent(resolved, acc);
      return { range: 'auto', models };
    }
    const range = request.range;
    if (request.action !== 'save' || (range !== 'auto' && range !== 'specified')) {
      throw new PiModelManagementError('请选择有效的模型范围');
    }
    const specified = range === 'specified' && Array.isArray(request.models) ? parseModelIds(request.models).filter(id => safeModelId(id, acc.apiKey)) : [];
    if (range === 'specified' && !specified.length) throw new PiModelManagementError('请至少指定一个有效模型');
    if (range === 'specified' && request.models?.some(id => !cleanModelId(id))) {
      throw new PiModelManagementError('模型 ID 不能包含控制字符或超过 200 个字符');
    }
    const slot = pathKey(resolved);
    const token = Symbol();
    const key = accountKey(resolved, acc);
    pendingWrites.set(slot, { token, key, kind: 'save' });
    try {
      const models = range === 'auto' ? await upstreamIds(acc, undefined, fetcher) : specified;
      plainPiAccountDir(resolved, root);
      requireCurrent(resolved, acc, token);
      preparePiCustomModels({ dir: resolved, sourceDir: resolved, baseUrl: acc.baseUrl, ids: models, range });
      ensureFailures.delete(key);
      return { range, models };
    } finally {
      if (pendingWrites.get(slot)?.token === token) pendingWrites.delete(slot);
    }
  } catch (error) {
    throw managementError(error, '自定义接口模型配置操作失败，请重试');
  }
}

function noteEnsureFailure(key: string): void {
  if (ensureFailures.size >= 500) ensureFailures.clear();
  ensureFailures.set(key, Date.now());
}

/** 能力补全失败静默回退；强刷绕过 TTL，只有自动范围同步普通列表失败才抛安全错误。 */
export async function ensurePiCustomCapabilities(dir: string, refresh = false, root?: string, fetcher?: PiFetch): Promise<void> {
  let sync = false;
  try {
    const resolved = plainPiAccountDir(dir, root);
    const acc = customAccountAuth(resolved);
    if (!acc) return;
    const key = accountKey(resolved, acc);
    if (!refresh) {
      const now = Date.now();
      const failed = ensureFailures.get(key);
      if (failed !== undefined && now >= failed && now - failed < PI_CAPABILITIES_FAILURE_TTL_MS) return;
      if (capabilitiesFresh(resolved, acc, now)) return;
    }
    const slot = pathKey(resolved);
    sync = refresh && customRange(resolved, acc) === 'auto';
    const running = pendingWrites.get(slot);
    if (running?.key === key) {
      if (running.kind === 'save') throw new PiModelManagementError('正在保存模型配置，请稍后重试');
      if (!sync || running.kind === 'sync') return await running.task;
    }
    const token = Symbol();
    const task = runEnsurePiCustomCapabilities(resolved, acc, token, sync, root, fetcher).then(() => {
      ensureFailures.delete(key);
    }).catch((error) => {
      if (pendingWrites.get(slot)?.token === token && currentCustomView(plainPiAccountDir(resolved, root), acc)) noteEnsureFailure(key);
      throw error;
    }).finally(() => {
      if (pendingWrites.get(slot)?.token === token) pendingWrites.delete(slot);
    });
    pendingWrites.set(slot, { token, key, kind: sync ? 'sync' : 'capabilities', task });
    await task;
  } catch (error) {
    if (sync || (refresh && error instanceof PiModelManagementError && error.linked)) {
      throw managementError(error, '刷新自定义接口模型失败，请重试');
    }
  }
}

async function runEnsurePiCustomCapabilities(dir: string, acc: CustomAuth, token: symbol, sync: boolean, accountsRoot?: string, fetcher?: PiFetch): Promise<void> {
  const [catalog, ids] = await Promise.all([
    fetchPiModelsCatalog(acc.baseUrl, acc.apiKey, undefined, undefined, fetcher).catch(() => []),
    sync ? upstreamIds(acc, undefined, fetcher) : undefined,
  ]);
  plainPiAccountDir(dir, accountsRoot);
  const freshView = requireCurrent(dir, acc, token);
  if (ids) {
    if (customRange(dir, acc) !== 'auto') throw new PiModelManagementError('模型范围已变化，请重试');
    // 普通兼容接口可能只提供 data[].id；自动范围仍以普通列表为准，不用能力目录裁剪。
    const available = new Set(ids);
    const matched = catalog.some(m => m.declared !== false && available.has(m.id));
    preparePiCustomModels({ dir, sourceDir: dir, baseUrl: acc.baseUrl, ids, catalog, range: 'auto', checkedAt: matched ? Date.now() : undefined });
    return;
  }
  const declared = catalog.filter((m) => m.declared !== false);
  if (!declared.length) throw new PiModelManagementError('自定义接口未返回模型能力');
  const catalogById = new Map<string, PiCatalogModel>();
  for (const m of declared) if (!catalogById.has(m.id)) catalogById.set(m.id, m);

  const snapshot = readCapabilitiesSnapshot(dir);
  const oldCaps = snapshot?.models;
  const nativeLevels = piNativeThinkingLevels();
  let matched = 0;
  const nextModels = freshView.models.map((raw) => {
    if (!isRecord(raw)) return raw;
    const id = cleanModelId(raw.id);
    if (!id) return raw;
    const cat = catalogById.get(id);
    if (!cat) return raw;
    matched++;
    return applyCapabilitiesToModel(raw, capabilityFromCatalog(cat), nativeLevels);
  });
  if (!matched) throw new PiModelManagementError('自定义接口未返回所选模型的能力');

  const nextCaps: Record<string, PiCapabilities> = Object.create(null);
  const seen = new Set<string>();
  for (const raw of freshView.models) {
    if (!isRecord(raw)) continue;
    const id = cleanModelId(raw.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const cat = catalogById.get(id);
    if (cat) nextCaps[id] = capabilityFromCatalog(cat);
    else if (oldCaps?.[id]) nextCaps[id] = cloneCapability(oldCaps[id]);
    else nextCaps[id] = deriveCapabilitiesFromModel(raw, nativeLevels);
  }

  const root = readObject(modelsFile(dir));
  if (!root) throw new PiModelManagementError('读取模型配置失败');
  if (!snapshot) backupLegacyModelsIfNeeded(dir);
  const providers = isRecord(root.providers) ? { ...root.providers } : {};
  const nextRoot = {
    ...root,
    providers: {
      ...providers,
      [PI_CUSTOM_PROVIDER]: { ...freshView.provider, models: nextModels },
    },
  };
  const writes: { file: string; value: unknown }[] = [];
  if (JSON.stringify(nextRoot) !== JSON.stringify(root)) writes.push({ file: modelsFile(dir), value: nextRoot });
  writes.push({
    file: path.join(dir, PI_CAPABILITIES_FILE),
    value: {
      version: 1,
      baseUrl: acc.baseUrl,
      checkedAt: Date.now(),
      ...(snapshot?.range ? { range: snapshot.range } : {}),
      models: nextCaps,
    },
  });
  writeJsonFilesAtomic(writes);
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
