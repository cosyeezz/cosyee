// Pi 思考强度与账号自定义模型能力：三处调用（委派、主会话、引擎驱动）共用同一套归一/合并规则。
// 当前模型的档位来自 RPC get_available_thinking_levels；非当前模型从模型元数据推导；
// 自定义能力声明按声明顺序与 Pi 实际支持档位取交集，未支持的扩展档位单独保留。
// 本模块会被打包进引擎宿主（虚拟机内运行），不能依赖 accounts/pi-status（其依赖 proxy）。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DELEGATE_EFFORTS, PI_CUSTOM_PROVIDER, type DelegateEffort } from '@cosyee/shared';

export const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number] | (string & {});
const PI_IMPLICIT_LEVELS = ['off', 'minimal', 'low', 'medium', 'high'] as const;

export interface PiCapabilityDeclaration {
  levels: string[];
  defaultEffort?: string;
  effortDescriptions?: Record<string, string>;
}

export type PiCapabilityMap = Record<string, PiCapabilityDeclaration>;

export interface PiLevelCapabilities {
  levels: PiThinkingLevel[];
  unsupportedEfforts?: string[];
  defaultEffort?: string;
  effortDescriptions?: Record<string, string>;
}

export interface PiModelCore {
  id: string;
  name: string;
  provider: string;
  levels: PiThinkingLevel[];
  contextWindow: number | null;
  images?: boolean;
  defaultEffort?: string;
  effortDescriptions?: Record<string, string>;
  unsupportedEfforts?: string[];
}

export interface PiCurrentLevels {
  model?: string | null;
  levels: readonly string[];
}

export interface ParsePiModelOptions {
  capabilities?: PiCapabilityMap | null;
  current?: PiCurrentLevels | null;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Pi 档位 ↔ Cosyee 强度：none ↔ off，其余同名 */
export function normalizePiLevel(raw: unknown): PiThinkingLevel | null {
  if (typeof raw !== 'string') return null;
  const level = raw.trim().toLowerCase();
  if (!level) return null;
  if (level === 'none' || level === 'off') return 'off';
  return level as PiThinkingLevel;
}

export function normalizePiLevels(raw: unknown, keep?: (level: PiThinkingLevel) => boolean): PiThinkingLevel[] {
  if (!Array.isArray(raw)) return [];
  const out: PiThinkingLevel[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const level = normalizePiLevel(item);
    if (!level || seen.has(level) || (keep && !keep(level))) continue;
    seen.add(level);
    out.push(level);
  }
  return out;
}

export function piLevelToEffort(level: PiThinkingLevel): DelegateEffort {
  const normalized = normalizePiLevel(level) ?? level;
  return (normalized === 'off' ? 'none' : normalized) as DelegateEffort;
}

/**
 * Cosyee 强度 → Pi 档位；none→off。不设固定白名单，
 * 以支持 Pi RPC/模型元数据里未来新增的原生档位；是否受支持由调用方按动态档位校验。
 */
export function effortToPiLevel(effort: DelegateEffort | string): PiThinkingLevel | null {
  const level = normalizePiLevel(effort);
  if (!level) return null;
  return level;
}

/** 想要的强度落到模型支持的最近一档；模型不支持选择强度返回 null（不传 --thinking） */
const AUTO_FIT_UNSUPPORTED = new Set(['ultra', 'persistent']);
export function fitPiLevel(m: Pick<PiModelCore, 'levels'> | undefined, want: DelegateEffort | null | undefined): PiThinkingLevel | null {
  if (!want) return null;
  const lvl = effortToPiLevel(want);
  if (!lvl) return null;
  if (!m) return AUTO_FIT_UNSUPPORTED.has(String(want)) ? null : lvl;
  const levels = normalizePiLevels(m.levels);
  if (levels.includes(lvl)) return lvl;
  if (AUTO_FIT_UNSUPPORTED.has(String(want))) return null;
  if (!levels.some((l) => l !== 'off')) return null;
  const idx = (l: PiThinkingLevel) => DELEGATE_EFFORTS.indexOf(piLevelToEffort(l));
  const target = DELEGATE_EFFORTS.indexOf(want);
  return levels.reduce((best, l) => (Math.abs(idx(l) - target) < Math.abs(idx(best) - target) ? l : best));
}

/**
 * 非当前模型从模型元数据推导档位：reasoning + thinkingLevelMap。
 * 隐式默认 off..high；map 中的动态键（含 xhigh/max 及未来新原生档位）优先纳入，null 隐藏。
 */
export function supportedPiLevels(m: { reasoning?: unknown; thinkingLevelMap?: unknown } | null | undefined): PiThinkingLevel[] {
  if (!m || m.reasoning !== true) return ['off'];
  const map = isObj(m.thinkingLevelMap) ? m.thinkingLevelMap : null;
  if (!map) return [...PI_IMPLICIT_LEVELS];
  const out: PiThinkingLevel[] = [];
  for (const level of PI_IMPLICIT_LEVELS) {
    if (map[level] !== null && !out.includes(level)) out.push(level);
  }
  for (const [rawKey, value] of Object.entries(map)) {
    if (value === null || value === undefined) continue;
    const level = normalizePiLevel(rawKey);
    if (level && !out.includes(level)) out.push(level);
  }
  return out;
}

export function effortsForLevels(levels: readonly string[]): DelegateEffort[] {
  const normalized = normalizePiLevels(levels);
  // 只有 off（或空）时视为不支持选择强度；单个非 off 档位不能丢。
  if (!normalized.some((level) => level !== 'off')) return [];
  const out: DelegateEffort[] = [];
  for (const level of normalized) {
    const effort = piLevelToEffort(level);
    if (!out.includes(effort)) out.push(effort);
  }
  return out;
}

/** RPC get_available_thinking_levels 的 data → 档位（即使是空数组也保留，不回填默认档） */
export function parsePiThinkingLevels(data: unknown): PiThinkingLevel[] | null {
  if (!isObj(data) || !Array.isArray(data.levels)) return null;
  return normalizePiLevels(data.levels);
}

// Pi 1.12.0 resolveHeadersOrThrow 对未设置和空串均报缺失；指纹仍区分两者、空白和非空值。
function revisionEnv(name: string): string | null {
  const env = process.env;
  return Object.prototype.hasOwnProperty.call(env, name) ? env[name] ?? null : null;
}

// Pi 1.12.0 parseConfigValueTemplate：闭合的非法花括号整体为字面量；未闭合只消费 $。
function collectHeaderEnv(value: string, env: Map<string, string | null>) {
  if (value.startsWith('!')) {
    // 不执行命令。空键不是合法变量名，用来标记已经采集过整个环境。
    if (!env.has('')) {
      env.set('', null);
      for (const name of Object.keys(process.env).sort()) env.set(name, revisionEnv(name));
    }
    return;
  }
  let noClosingBrace = false;
  for (let i = value.indexOf('$'); i >= 0; i = value.indexOf('$', i + 1)) {
    const next = value[i + 1];
    if (next === '$' || next === '!') {
      i++;
      continue;
    }
    let name: string;
    if (next === '{') {
      if (noClosingBrace) continue;
      const end = value.indexOf('}', i + 2);
      if (end < 0) {
        noClosingBrace = true;
        continue;
      }
      name = value.slice(i + 2, end);
      i = end;
      if (!/^[A-Za-z_]\w*$/.test(name)) continue;
    } else {
      const match = /^[A-Za-z_]\w*/.exec(value.slice(i + 1));
      if (!match) continue;
      name = match[0];
      i += name.length;
    }
    if (!env.has(name)) env.set(name, revisionEnv(name));
  }
}

// 只处理指纹副本。withConfiguredAuth 先展开已有鉴权头，精确命中会保留原键位，
// 影响随后按小写合并的胜者。只对独立键组排序；组内稳定保留精确大小写和相对键序。
function normalizeRevisionHeaders(provider: Obj, env: Map<string, string | null>) {
  function read(entry: Obj) {
    // composeApiKeyAuth 可在没有显式 headers 时注入 Bearer；模型沿用提供方开关。
    if ((entry.authHeader ?? provider.authHeader) === true && typeof entry.apiKey === 'string') {
      collectHeaderEnv(entry.apiKey, env);
    }
    const raw = entry.headers;
    if (raw === undefined) return;
    if (!isObj(raw) || (Object.getPrototypeOf(raw) !== Object.prototype && Object.getPrototypeOf(raw) !== null))
      throw new TypeError('Invalid Pi headers');
    const keys = Object.keys(raw);
    if (!keys.length) delete entry.headers;
    if (keys.length > 1) {
      keys.sort((a, b) => {
        const x = a.toLowerCase(), y = b.toLowerCase();
        return x < y ? -1 : x > y ? 1 : 0;
      });
      entry.headers = Object.fromEntries(keys.map(key => [key, raw[key]]));
    }
    for (const key of keys) {
      const value = raw[key];
      if (typeof value !== 'string') throw new TypeError('Invalid Pi headers');
      // 连 __proto__ 也可能在精确展开时覆盖动态值；只读自有键，不向 {} 赋值。
      if (value.startsWith('!') || value.includes('$')) collectHeaderEnv(value, env);
    }
  }
  read(provider);
  if (Array.isArray(provider.models)) {
    for (const model of provider.models) if (isObj(model)) read(model);
  }
  for (const field of ['modelOverrides', 'imageModelOverrides', 'classifierModelOverrides']) {
    const overrides = provider[field];
    if (isObj(overrides)) for (const override of Object.values(overrides)) if (isObj(override)) read(override);
  }
}

/** 账号目录 models.json 的当前内容指纹（用于发现已启动 Pi 进程需要安全重载模型配置） */
export function piModelsRevision(dir: string): string {
  try {
    const file = path.join(dir, 'models.json');
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return '';
    const raw = fs.readFileSync(file);
    const hash = createHash('sha256');
    try {
      const root: unknown = JSON.parse(raw.toString('utf8'));
      if (isObj(root) && isObj(root.providers)) {
        const env = new Map<string, string | null>();
        for (const provider of Object.values(root.providers)) if (isObj(provider)) normalizeRevisionHeaders(provider, env);
        if (env.size) hash.update('pi-eval\0').update(JSON.stringify([...env])).update('\0');
        return hash.update(JSON.stringify(root)).digest('hex');
      }
    } catch (error) {
      if (error instanceof TypeError) hash.update('invalid-pi-headers\0');
    }
    return hash.update(raw).digest('hex');
  } catch {
    return '';
  }
}

function normalizeDescriptions(raw: unknown): Record<string, string> | undefined {
  if (!isObj(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string' || !value) continue;
    const level = normalizePiLevel(key);
    if (!level) continue;
    out[piLevelToEffort(level)] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

export function normalizePiCapabilities(raw: unknown): PiCapabilityMap {
  if (!isObj(raw)) return {};
  const out: PiCapabilityMap = {};
  for (const [id, value] of Object.entries(raw)) {
    if (!id || !isObj(value) || !Array.isArray(value.levels)) continue;
    const decl: PiCapabilityDeclaration = { levels: normalizePiLevels(value.levels) };
    if (typeof value.defaultEffort === 'string' && value.defaultEffort) decl.defaultEffort = value.defaultEffort;
    const descriptions = normalizeDescriptions(value.effortDescriptions);
    if (descriptions) decl.effortDescriptions = descriptions;
    out[id] = decl;
  }
  return out;
}

function readJsonFile(file: string): unknown {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function cleanModelId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const id = raw.trim();
  if (!id || id.length > 200 || /[\x00-\x1f\x7f]/.test(id)) return null;
  return id;
}

function validBaseUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().replace(/\/+$/, '');
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    return value;
  } catch {
    return null;
  }
}

/**
 * 引擎宿主（虚拟机）侧的能力读取：直接读账号目录的 models.json + pi-capabilities.json，
 * 与主机侧 accounts/pi-status.ts 的 readPiCapabilities 对齐；没有自定义账号/能力时返回 {}。
 */
export function readPiCapabilitiesFromDir(dir: string): PiCapabilityMap {
  const root = readJsonFile(path.join(dir, 'models.json'));
  if (!isObj(root) || !isObj(root.providers)) return {};
  const provider = root.providers[PI_CUSTOM_PROVIDER];
  if (!isObj(provider) || !validBaseUrl(provider.baseUrl)) return {};
  const entries = Array.isArray(provider.models) ? provider.models : [];
  const models: { id: string; entry: Obj }[] = [];
  const ids = new Set<string>();
  for (const entry of entries) {
    if (!isObj(entry)) continue;
    const id = cleanModelId(entry.id);
    if (!id || ids.has(id)) continue;
    ids.add(id);
    models.push({ id, entry });
  }
  if (!models.length) return {};
  const snapshot = readJsonFile(path.join(dir, 'pi-capabilities.json'));
  const saved = isObj(snapshot) && isObj(snapshot.models) ? snapshot.models : null;
  const out: PiCapabilityMap = {};
  for (const { id, entry } of models) {
    const cap = saved && isObj(saved[id]) ? saved[id] : null;
    if (cap) {
      out[id] = {
        levels: Array.isArray(cap.levels) ? cap.levels as string[] : [],
        ...(typeof cap.defaultEffort === 'string' ? { defaultEffort: cap.defaultEffort } : {}),
        ...(isObj(cap.effortDescriptions) ? { effortDescriptions: cap.effortDescriptions as Record<string, string> } : {}),
      };
      continue;
    }
    if (entry.reasoning !== true) {
      out[id] = { levels: [] };
      continue;
    }
    out[id] = { levels: supportedPiLevels(entry).map((level) => level === 'off' ? 'none' : level) };
  }
  return normalizePiCapabilities(out);
}

/** 把声明与实际支持档位合并：efforts 按声明顺序取交集；未支持的声明进入 unsupportedEfforts */
export function mergePiCapabilities(
  baseLevels: readonly string[],
  declaration?: PiCapabilityDeclaration | null,
): PiLevelCapabilities {
  const base = normalizePiLevels(baseLevels);
  if (!declaration) return { levels: base };
  const declaredLevels = Array.isArray(declaration.levels) ? declaration.levels : [];
  const descriptions = normalizeDescriptions(declaration.effortDescriptions);
  if (declaredLevels.length === 0) {
    // 非推理模型没有可选强度；Pi 仍保留 off 作为关闭思考的基线，不补任何默认档
    return {
      levels: base.includes('off') ? ['off'] : [],
      ...(descriptions ? { effortDescriptions: descriptions } : {}),
    };
  }
  const supported = new Set(base);
  const levels: PiThinkingLevel[] = [];
  const unsupportedEfforts: string[] = [];
  for (const raw of declaredLevels) {
    const level = normalizePiLevel(raw);
    if (!level) continue;
    if (supported.has(level)) {
      if (!levels.includes(level)) levels.push(level);
    } else {
      const effort = piLevelToEffort(level);
      if (!unsupportedEfforts.includes(effort)) unsupportedEfforts.push(effort);
    }
  }
  const efforts = effortsForLevels(levels);
  let defaultEffort: string | undefined;
  if (typeof declaration.defaultEffort === 'string') {
    const level = normalizePiLevel(declaration.defaultEffort);
    const effort = level ? piLevelToEffort(level) : null;
    if (level && effort && levels.includes(level) && efforts.includes(effort)) defaultEffort = effort;
  }
  return {
    levels,
    ...(unsupportedEfforts.length ? { unsupportedEfforts } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(descriptions ? { effortDescriptions: descriptions } : {}),
  };
}

export function parsePiModelList(
  data: unknown,
  provider: string | undefined,
  options: ParsePiModelOptions = {},
): PiModelCore[] {
  const list = isObj(data) && Array.isArray(data.models) ? data.models : [];
  const out: PiModelCore[] = [];
  const seen = new Set<string>();
  const current = options.current;
  for (const raw of list) {
    if (!isObj(raw) || typeof raw.id !== 'string' || !raw.id || typeof raw.provider !== 'string' || !raw.provider) continue;
    if (provider && raw.provider !== provider) continue;
    const key = raw.provider + '\0' + raw.id;
    if (seen.has(key)) continue;
    seen.add(key);
    let base = supportedPiLevels(raw);
    if (current && (!current.model || current.model === raw.id) && Array.isArray(current.levels)) {
      base = normalizePiLevels(current.levels);
    }
    const merged = mergePiCapabilities(base, options.capabilities?.[raw.id]);
    out.push({
      id: raw.id,
      name: typeof raw.name === 'string' && raw.name ? raw.name : raw.id,
      provider: raw.provider,
      levels: merged.levels,
      contextWindow: typeof raw.contextWindow === 'number' && Number.isFinite(raw.contextWindow) && raw.contextWindow > 0
        ? raw.contextWindow : null,
      ...(Array.isArray(raw.input) ? { images: raw.input.includes('image') } : {}),
      ...(merged.defaultEffort ? { defaultEffort: merged.defaultEffort } : {}),
      ...(merged.effortDescriptions ? { effortDescriptions: merged.effortDescriptions } : {}),
      ...(merged.unsupportedEfforts?.length ? { unsupportedEfforts: merged.unsupportedEfforts } : {}),
    });
  }
  return out;
}

// 注入到 Pi RPC 进程的轻量扩展：提供安全的 models.json 重载命令，供空闲后的下一次发送使用。
// Pi 1.10 的 session.reload() 不重读 models.json，RPC 也没有单独的模型重载命令；
// 这里通过 extension ctx.modelRegistry.refresh({allowNetwork:false}) 重读账号目录的 models.json，
// 并用标记文件把结果回传给宿主（Pi 的扩展命令错误不会作为 RPC 失败返回）。
export const PI_RELOAD_MODELS_COMMAND = 'cosyee-reload-models';

export const piReloadModelsExtensionSource = String.raw`import fs from 'node:fs';

export default function extension(pi) {
  pi.registerCommand?.(${JSON.stringify(PI_RELOAD_MODELS_COMMAND)}, {
    description: 'Reload Pi models.json configuration',
    handler: async (_args, ctx) => {
      const marker = process.env.COSYEE_PI_RELOAD_MARKER;
      let result = { ok: false, error: 'model registry unavailable' };
      try {
        const registry = ctx?.modelRegistry;
        if (!registry || typeof registry.refresh !== 'function') throw new Error('model registry unavailable');
        const refreshed = await registry.refresh({ allowNetwork: false });
        if (refreshed?.aborted) throw new Error('model refresh aborted');
        const error = typeof registry.getError === 'function' ? registry.getError() : undefined;
        if (error) throw new Error(String(error));
        result = { ok: true };
      } catch (e) {
        result = { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
      try {
        if (marker) fs.writeFileSync(marker, JSON.stringify(result), { mode: 0o600 });
      } catch { /* 宿主会按重载失败处理 */ }
    },
  });
}
`;

const PI_QUOTA_RE = /quota|rate.?limit|usage limit|too many requests|\b429\b|billing|insufficient (?:credit|balance|funds)|credit balance|exceeded/i;
const PI_HARD_AUTH_RE = /no api key found|\b401\b|invalid[_ ]api[_ ]key|incorrect api key|not logged in|token (?:has )?expired|invalid[_ ]?grant/i;

/** 运行报错文字像不像认证失败（令牌失效 / Key 无效 / 没有凭据） */
export function isPiAuthError(message: string | null | undefined): boolean {
  if (!message) return false;
  // 额度 / 限流优先：「403 Forbidden: quota exceeded」这类不是登录失效，标成未登录会把账号整个停掉
  if (PI_QUOTA_RE.test(message) && !PI_HARD_AUTH_RE.test(message)) return false;
  return /no api key found|\b401\b|unauthori[sz]ed|invalid[_ ]api[_ ]key|incorrect api key|invalid x-api-key|authentication[_ ]?(?:error|failed|required)|invalid[_ ]?(?:token|grant|authentication)|token (?:has )?expired|refresh token|re-?authenticate|not logged in|login required|oauth.*(?:expired|invalid|failed)|credentials? (?:not configured|invalid|expired)|\b403\b.*(?:forbidden|permission)/i.test(message);
}
