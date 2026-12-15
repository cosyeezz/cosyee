// 登录态统一判定引擎与受保护站点规则管理：
// - 常规检查零模型调用，仅消费只读页面快照
// - 严格字段白名单、精确主机匹配、禁止危险正则与硬编码邮箱、禁止从正文提取任意邮箱
// - 规则版本不可变且带 parent/mergedParents，支持分片并集与分叉检测/合并
// - 脱敏证据构建、固定四分支安全模拟样例与回归校验

import crypto from 'node:crypto';
import type {
  KeepLoginRuleCaseResult,
  KeepLoginRuleSample,
  KeepLoginRuleSource,
  KeepLoginRuleSpec,
  KeepLoginRuleValidation,
  KeepLoginRuleVersion,
  KeepLoginSampleBranch,
  KeepLoginStatus,
} from '@cosyee/shared';
import type { PageSnapshot } from './keepLoginPage.js';

export const RULE_FORMAT_VERSION = 1;

const ALLOWED_RULE_KEYS = new Set<string>([
  'hosts',
  'loggedOutHosts',
  'loggedOutTitlePatterns',
  'loggedOutTextPatterns',
  'loggedInTextPatterns',
  'uncertainTextPatterns',
  'accountMatch',
  'accountPattern',
]);

const GENERIC_RULE_SPEC: KeepLoginRuleSpec = {
  hosts: [],
  loggedOutTitlePatterns: ['^(?:sign\\s*in|log\\s*in|登录)$'],
  loggedOutTextPatterns: [],
  loggedInTextPatterns: [],
  uncertainTextPatterns: ['cloudflare|verify you are human|captcha|人机验证|安全验证'],
  accountMatch: 'verified_id_first',
};

const BUILTIN_RULES: Record<string, { version: string; spec: KeepLoginRuleSpec }> = {
  'google.com': {
    version: 'builtin:google.com:1',
    spec: {
      hosts: ['google.com', 'www.google.com', 'accounts.google.com', 'mail.google.com', 'myaccount.google.com'],
      loggedOutHosts: ['accounts.google.com'],
      loggedOutTitlePatterns: ['sign in|登录|choose an account'],
      loggedOutTextPatterns: ['sign in to continue|登录以继续'],
      loggedInTextPatterns: ['google account|google 账号'],
      uncertainTextPatterns: ['verify it.?s you|验证您的身份'],
      accountMatch: 'verified_id_first',
    },
  },
  'github.com': {
    version: 'builtin:github.com:1',
    spec: {
      hosts: ['github.com', 'www.github.com'],
      loggedOutTitlePatterns: ['sign in to github|登录'],
      loggedOutTextPatterns: ['sign in to github'],
      loggedInTextPatterns: ['signed in as'],
      uncertainTextPatterns: ['two-factor authentication|device verification'],
      accountMatch: 'verified_id_first',
    },
  },
  'x.com': {
    version: 'builtin:x.com:1',
    spec: {
      hosts: ['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com'],
      loggedOutTitlePatterns: ['log in to x|sign in'],
      loggedOutTextPatterns: ['sign in to x|登录 x'],
      loggedInTextPatterns: ['account menu'],
      uncertainTextPatterns: ['confirm your identity|authenticate'],
      accountMatch: 'verified_id_first',
    },
  },
};

export interface RuleEvalOutcome {
  status: KeepLoginStatus;
  reason: string;
  actual?: string;
  candidateUserId?: string;
  evidenceSource: string;
  risk?: boolean;
}

export interface ResolvedSiteRule {
  siteId: string;
  source: KeepLoginRuleSource;
  fallbackSource: 'builtin' | 'generic';
  version: string;
  spec: KeepLoginRuleSpec;
  forked: boolean;
  heads: KeepLoginRuleVersion[];
  versions: KeepLoginRuleVersion[];
  error?: string;
}

/** 服务端脱敏页面证据（不含凭据、Cookie、原始邮箱或隐私正文） */
export interface SanitizedPageEvidence {
  finalHost: string;
  finalPath: string;
  title: string;
  sanitizedText: string;
  status: number | null;
  complete: boolean;
  signedIn: boolean;
  accountKind: 'matched' | 'mismatch' | 'none';
  userIdKind: 'matched' | 'mismatch' | 'none';
  capturedAt: number;
}

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const SECRET_KV_RE = /\b(?:token|cookie|session|auth|bearer|password|passwd|secret|apikey|api_key)\s*[:=]\s*\S+/gi;
const LONG_TOKEN_RE = /\b[A-Za-z0-9_-]{24,}\b/g;
const QUERY_RE = /\?[^\s#]+/g;

/** 脱敏错误信息，避免泄露邮箱、令牌、查询参数或过长正文 */
export function sanitizeErrorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? '检查失败');
  const cleaned = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(EMAIL_RE, '[email]')
    .replace(SECRET_KV_RE, '[redacted]')
    .replace(QUERY_RE, '?[redacted]')
    .replace(LONG_TOKEN_RE, '[token]')
    .replace(/\s+/g, ' ')
    .trim();
  return (cleaned || '检查失败').slice(0, 120);
}

/** 脱敏用户输入的可见页面标志（非敏感短语） */
export function sanitizeMarker(marker: unknown): string {
  if (typeof marker !== 'string') return '';
  if (/\b\d{4,8}\b|https?:\/\/|[\r\n]|(?:密码|验证码|口令)\s*[:：=]/i.test(marker)) return '';
  const cleaned = marker
    .replace(/[\r\n\t]+/g, ' ')
    .replace(EMAIL_RE, '')
    .replace(SECRET_KV_RE, '')
    .replace(LONG_TOKEN_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 80);
}

function sanitizeVisibleText(input: string, maxLen: number): string {
  return String(input || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(EMAIL_RE, '[email]')
    .replace(SECRET_KV_RE, '[redacted]')
    .replace(QUERY_RE, '')
    .replace(LONG_TOKEN_RE, '[token]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function normalizeHost(host: string): string {
  const cleaned = String(host || '').trim().toLowerCase().replace(/\.+$/, '');
  if (!cleaned || cleaned.includes('*') || cleaned.includes('/') || cleaned.includes(':') || /\s/.test(cleaned)) {
    return '';
  }
  if (!/^[a-z0-9.-]+$/.test(cleaned) || cleaned.startsWith('.') || cleaned.includes('..')) {
    return '';
  }
  return cleaned;
}

/** 精确主机名匹配：禁止跨站子域通配 */
export function exactHostMatches(host: string, allowed: string): boolean {
  const h = normalizeHost(host);
  const a = normalizeHost(allowed);
  return Boolean(h && a && h === a);
}

export function normalizeSiteIdFromUrl(url: string): string {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host.replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function normalizeSiteId(siteId: string, url?: string): string {
  const s = normalizeHost(siteId).replace(/^www\./, '');
  if (s) return s;
  return url ? normalizeSiteIdFromUrl(url) : '';
}

export function extractHost(url: string): string {
  try {
    return normalizeHost(new URL(url).hostname);
  } catch {
    return '';
  }
}

export function normalizeAccountId(raw: string): string {
  return String(raw || '').trim().toLowerCase();
}

export function getRegisteredHosts(siteId: string, extraHosts: string[] = []): string[] {
  const set = new Set<string>();
  const site = normalizeHost(siteId);
  if (site) {
    set.add(site);
    if (!site.startsWith('www.')) set.add(`www.${site}`);
  }
  const builtin = BUILTIN_RULES[site];
  if (builtin) {
    for (const h of builtin.spec.hosts) {
      const nh = normalizeHost(h);
      if (nh) set.add(nh);
    }
    for (const h of builtin.spec.loggedOutHosts ?? []) {
      const nh = normalizeHost(h);
      if (nh) set.add(nh);
    }
  }
  for (const h of extraHosts) {
    const nh = normalizeHost(h);
    if (nh) set.add(nh);
  }
  return [...set];
}

/** 检测可能导致回溯灾难（ReDoS）或包含非法构造的正则表达式 */
export function isUnsafeRegex(pattern: string): boolean {
  if (!pattern || pattern.length > 160) return true;
  // 禁止反向引用与后行断言
  if (/\\[1-9]/.test(pattern)) return true;
  if (/\(\?<[=!]/.test(pattern)) return true;
  // 禁止嵌套量词，例如 (a+)+, (a*)*, (a|aa)+, (.*a){2,}
  if (/\([^)]*[+*?}][^)]*\)\s*(?:[+*?]|\{\d+)/.test(pattern)) return true;
  // 禁止连续量词或重复通配
  if (/[+*?]\s*[+*?]/.test(pattern)) return true;
  if (/(?:\.\*|\.\+)[^|]*(?:\.\*|\.\+)/.test(pattern)) return true;
  // 限制括号分组与量词总数
  const groups = (pattern.match(/\(/g) ?? []).length;
  const quantifiers = (pattern.match(/[+*?]|\{\d+/g) ?? []).length;
  if (groups > 6 || quantifiers > 10) return true;
  return false;
}

export function compileSafeRegex(pattern: string): RegExp | null {
  if (isUnsafeRegex(pattern)) return null;
  try {
    return new RegExp(pattern, 'i');
  } catch {
    return null;
  }
}

export function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseUrlHost(url: string): string {
  try {
    return normalizeHost(new URL(url).hostname);
  } catch {
    return '';
  }
}

function matchesAnyPattern(text: string, patterns?: string[]): boolean {
  if (!patterns?.length || !text) return false;
  const bounded = text.slice(0, 4000);
  for (const p of patterns) {
    const re = compileSafeRegex(p);
    if (re?.test(bounded)) return true;
  }
  return false;
}

/** 校验规则结构：严格白名单、精确主机、安全正则、无硬编码账号 */
export function validateRuleSpec(
  spec: unknown,
  siteId: string,
  extraHosts: string[] = [],
): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    return { ok: false, errors: ['规则必须是对象'] };
  }
  const obj = spec as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_RULE_KEYS.has(key)) {
      errors.push(`不允许的规则字段：${key}`);
    }
  }

  const registered = new Set(getRegisteredHosts(siteId, extraHosts));
  const hosts = obj.hosts;
  if (!Array.isArray(hosts) || hosts.length === 0 || hosts.length > 8) {
    errors.push('hosts 必须为 1-8 个已登记站点域名');
  } else {
    for (const h of hosts) {
      if (typeof h !== 'string') {
        errors.push('hosts 包含非字符串项');
        continue;
      }
      const nh = normalizeHost(h);
      if (!nh) {
        errors.push(`非法域名：${h}`);
      } else if (!registered.has(nh)) {
        errors.push(`域名超出已登记站点范围（仅允许精确主机）：${h}`);
      }
    }
  }

  if (obj.loggedOutHosts !== undefined) {
    if (!Array.isArray(obj.loggedOutHosts) || obj.loggedOutHosts.length > 8) {
      errors.push('loggedOutHosts 必须为不超过 8 项的数组');
    } else {
      for (const h of obj.loggedOutHosts) {
        const nh = typeof h === 'string' ? normalizeHost(h) : '';
        if (!nh || !registered.has(nh)) {
          errors.push(`loggedOutHosts 超出已登记站点精确主机范围：${String(h)}`);
        }
      }
    }
  }

  const patternFields = [
    'loggedOutTitlePatterns',
    'loggedOutTextPatterns',
    'loggedInTextPatterns',
    'uncertainTextPatterns',
  ] as const;
  for (const field of patternFields) {
    const list = obj[field];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > 10) {
      errors.push(`${field} 必须为不超过 10 项的字符串数组`);
      continue;
    }
    for (const p of list) {
      if (typeof p !== 'string' || !p.trim()) {
        errors.push(`${field} 包含空正则`);
        continue;
      }
      if (/@/.test(p)) {
        errors.push(`${field} 禁止硬编码具体账号或邮箱`);
      }
      if (!compileSafeRegex(p)) {
        errors.push(`${field} 包含危险或非法正则：${p.slice(0, 40)}`);
      }
    }
  }

  if (obj.accountMatch !== undefined && obj.accountMatch !== 'exact' && obj.accountMatch !== 'verified_id_first') {
    errors.push('accountMatch 仅支持 exact 或 verified_id_first');
  }

  if (obj.accountPattern !== undefined) {
    if (typeof obj.accountPattern !== 'string' || !obj.accountPattern.trim()) {
      errors.push('accountPattern 必须为非空正则');
    } else if (/@/.test(obj.accountPattern)) {
      errors.push('accountPattern 禁止硬编码具体邮箱');
    } else if (!compileSafeRegex(obj.accountPattern)) {
      errors.push('accountPattern 包含危险或非法正则');
    }
  }

  return { ok: errors.length === 0, errors };
}

function parseRuleVersion(raw: Record<string, unknown>, fallbackSiteId: string): KeepLoginRuleVersion | null {
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  const parent = typeof raw.parent === 'string' ? raw.parent.trim() : '';
  if (!id) return null;
  const formatVersion = typeof raw.formatVersion === 'number' ? raw.formatVersion : RULE_FORMAT_VERSION;
  const source = raw.source === 'rollback' || raw.source === 'merge' ? raw.source : 'user';
  const mergedParents = Array.isArray(raw.mergedParents)
    ? raw.mergedParents.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : undefined;
  return {
    id,
    parent,
    ...(mergedParents?.length ? { mergedParents } : {}),
    siteId: typeof raw.siteId === 'string' && raw.siteId ? raw.siteId : fallbackSiteId,
    formatVersion,
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : 0,
    source,
    rule: raw.rule && typeof raw.rule === 'object' ? (raw.rule as KeepLoginRuleSpec) : null,
    validation:
      raw.validation && typeof raw.validation === 'object'
        ? {
            ok: Boolean((raw.validation as Record<string, unknown>).ok),
            gaps: Array.isArray((raw.validation as Record<string, unknown>).gaps)
              ? ((raw.validation as Record<string, unknown>).gaps as unknown[]).map(String)
              : [],
          }
        : undefined,
    rollbackOf: typeof raw.rollbackOf === 'string' ? raw.rollbackOf : undefined,
  };
}

/** 规则链解析：用户规则 > 内置规则 > 通用兜底；检测同步并集产生的分叉，支持 merge 合并多头 */
export function resolveSiteRule(
  siteId: string,
  rawVersions: Record<string, unknown>[],
  extraHosts: string[] = [],
): ResolvedSiteRule {
  const normalizedSite = normalizeHost(siteId);
  const builtin = BUILTIN_RULES[normalizedSite];
  const fallbackSource: 'builtin' | 'generic' = builtin ? 'builtin' : 'generic';
  const fallbackSpec: KeepLoginRuleSpec = builtin
    ? builtin.spec
    : { ...GENERIC_RULE_SPEC, hosts: getRegisteredHosts(normalizedSite, extraHosts) };
  const fallbackVersion = builtin ? builtin.version : 'generic:1';

  const parsed: KeepLoginRuleVersion[] = [];
  const byId = new Map<string, KeepLoginRuleVersion>();
  for (const r of rawVersions) {
    const v = parseRuleVersion(r, normalizedSite);
    if (!v || byId.has(v.id)) continue;
    byId.set(v.id, v);
    parsed.push(v);
  }
  parsed.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));

  if (parsed.length === 0) {
    return {
      siteId: normalizedSite,
      source: fallbackSource,
      fallbackSource,
      version: fallbackVersion,
      spec: fallbackSpec,
      forked: false,
      heads: [],
      versions: [],
    };
  }

  // 所有被其他版本通过 parent 或 mergedParents 指向的版本，都不再是 head
  const supersededIds = new Set<string>();
  for (const v of parsed) {
    if (v.parent) supersededIds.add(v.parent);
    if (v.mergedParents) {
      for (const mp of v.mergedParents) supersededIds.add(mp);
    }
  }
  const heads = parsed.filter((v) => !supersededIds.has(v.id));

  if (heads.length > 1) {
    return {
      siteId: normalizedSite,
      source: fallbackSource,
      fallbackSource,
      version: fallbackVersion,
      spec: fallbackSpec,
      forked: true,
      heads,
      versions: parsed,
      error: '检测到多设备规则版本分叉，已暂退默认规则，请先合并或选择保留版本',
    };
  }

  const active = heads[0] ?? parsed[parsed.length - 1];
  if (active.formatVersion !== RULE_FORMAT_VERSION) {
    return {
      siteId: normalizedSite,
      source: fallbackSource,
      fallbackSource,
      version: fallbackVersion,
      spec: fallbackSpec,
      forked: false,
      heads,
      versions: parsed,
      error: `规则版本格式(${active.formatVersion})不受当前版本支持，已回退默认规则`,
    };
  }

  // 回滚到默认/内置规则（rule === null）
  if (active.rule === null) {
    return {
      siteId: normalizedSite,
      source: fallbackSource,
      fallbackSource,
      version: active.id,
      spec: fallbackSpec,
      forked: false,
      heads,
      versions: parsed,
    };
  }

  const check = validateRuleSpec(active.rule, normalizedSite, extraHosts);
  if (!check.ok) {
    return {
      siteId: normalizedSite,
      source: fallbackSource,
      fallbackSource,
      version: fallbackVersion,
      spec: fallbackSpec,
      forked: false,
      heads,
      versions: parsed,
      error: `自定义规则无效（${check.errors[0]}），已回退默认规则`,
    };
  }

  return {
    siteId: normalizedSite,
    source: 'user',
    fallbackSource,
    version: active.id,
    spec: active.rule,
    forked: false,
    heads,
    versions: parsed,
  };
}

/**
 * 仅从当前身份可见控件（snap.account / snap.userId）提取账号，
 * 严禁扫描页面正文或标题中的任意邮箱或公开主页文本。
 */
function extractCurrentIdentity(
  snap: PageSnapshot,
  spec: KeepLoginRuleSpec,
): { account: string; userId: string } {
  let account = String(snap.account ?? '').trim();
  const userId = String(snap.userId ?? '').trim();

  if (!account && spec.accountPattern) {
    const re = compileSafeRegex(spec.accountPattern);
    const source = userId;
    const m = source && re ? source.match(re) : null;
    if (m?.[1]) account = m[1].trim();
  }

  return { account, userId };
}

/**
 * 使用单一结构化规则对只读页面快照进行判定。
 * 原则：无明确当前身份信号绝不判 'in'；允许精确主机匹配，禁止跨站子域误判。
 */
export function evaluateWithRule(
  snap: PageSnapshot,
  expectedAccount: string,
  verifiedId: string | undefined,
  spec: KeepLoginRuleSpec,
): RuleEvalOutcome {
  if (snap.status !== null && snap.status >= 400) {
    const risk = snap.status === 429;
    return {
      status: 'error',
      reason: risk ? '触发站点限流（HTTP 429），已进入冷却' : `页面返回 HTTP ${snap.status}`,
      evidenceSource: 'http_status',
      ...(risk ? { risk: true } : {}),
    };
  }

  const finalHost = parseUrlHost(snap.finalUrl);
  const title = String(snap.title ?? '');
  const text = String(snap.text ?? '');
  const hasHostList = spec.hosts.length > 0;
  const inAllowedHost = !hasHostList || spec.hosts.some((h) => exactHostMatches(finalHost, h));

  // 1. 明确退出域名（精确主机）
  if (spec.loggedOutHosts?.some((h) => exactHostMatches(finalHost, h))) {
    return {
      status: 'out',
      reason: '已跳转到登录页',
      evidenceSource: 'logged_out_host',
    };
  }

  // 2. 不确定/拦截页（人机验证等）
  if (matchesAnyPattern(title, spec.uncertainTextPatterns) || matchesAnyPattern(text, spec.uncertainTextPatterns)) {
    return {
      status: 'unknown',
      reason: '页面处于安全验证或中间状态，无法确认登录态',
      evidenceSource: 'uncertain_pattern',
    };
  }

  // 3. 明确的登录页标题或退出正文
  if (matchesAnyPattern(title, spec.loggedOutTitlePatterns)) {
    return {
      status: 'out',
      reason: '页面标题显示需要登录',
      evidenceSource: 'logged_out_title',
    };
  }
  if (matchesAnyPattern(text, spec.loggedOutTextPatterns)) {
    return {
      status: 'out',
      reason: '页面显示未登录状态',
      evidenceSource: 'logged_out_text',
    };
  }

  // 4. 域名不在站点精确主机范围内：无法确认
  if (!inAllowedHost) {
    return {
      status: 'unknown',
      reason: `页面域名(${finalHost || '未知'})不在站点精确主机范围内`,
      evidenceSource: 'off_host',
    };
  }

  // 5. 提取当前身份可见信号（仅限 snap.account / snap.userId，绝不读正文任意邮箱）
  const { account: actualAccount, userId } = extractCurrentIdentity(snap, spec);
  const expectedNorm = normalizeAccountId(expectedAccount);
  const actualNorm = normalizeAccountId(actualAccount);
  const verifiedNorm = normalizeAccountId(verifiedId ?? '');
  const userIdNorm = normalizeAccountId(userId);
  const matchMode = spec.accountMatch ?? 'verified_id_first';

  // 5a. verifiedId 优先比对
  if (matchMode === 'verified_id_first' && verifiedNorm && userIdNorm) {
    if (userIdNorm === verifiedNorm) {
      return {
        status: 'in',
        reason: '已登录（匹配已确认身份标识）',
        actual: actualAccount || userId,
        evidenceSource: 'verified_id',
      };
    }
    return {
      status: 'mismatch',
      reason: '当前浏览器身份登录了其他账号',
      actual: actualAccount || userId,
      evidenceSource: 'verified_id',
    };
  }

  // 5b. 直接账号比对
  if (actualNorm) {
    if (!expectedNorm || actualNorm === expectedNorm) {
      return {
        status: 'in',
        reason: '已登录目标账号',
        actual: actualAccount,
        evidenceSource: 'visible_account',
      };
    }
    return {
      status: 'mismatch',
      reason: '当前浏览器身份登录了其他账号',
      actual: actualAccount,
      evidenceSource: 'visible_account',
    };
  }

  // 5c. 仅见用户 ID 但尚未人工确认归属：返回未确认并携带候选 ID
  if (userIdNorm && !verifiedNorm) {
    return {
      status: 'unknown',
      reason: '仅识别到未确认归属的用户标识，请确认是否对应本账号',
      candidateUserId: userId,
      evidenceSource: 'unverified_id',
    };
  }

  // 5d. 规则声明的已登录可见标志或页面控件已登录标志：无具体账号时，仅在未绑定具体账号时才可判 'in'，
  // 否则保持 'unknown' 避免公开主页或他人账号误报成功。
  const hasLoggedInMarker = Boolean(snap.signedIn) || matchesAnyPattern(text, spec.loggedInTextPatterns);
  if (hasLoggedInMarker) {
    if (!expectedNorm) {
      return {
        status: 'in',
        reason: '页面显示已登录',
        evidenceSource: snap.signedIn ? 'signed_in_control' : 'logged_in_pattern',
      };
    }
    return {
      status: 'unknown',
      reason: '页面显示已登录但未找到当前账号可见标识，无法确认是否目标账号',
      evidenceSource: 'missing_account_evidence',
    };
  }

  // 6. 缺少可靠证据：宁可返回未确认，绝不猜已登录
  if (!snap.complete) {
    return {
      status: 'unknown',
      reason: '页面未加载完成，无法确认登录态',
      evidenceSource: 'incomplete',
    };
  }

  return {
    status: 'unknown',
    reason: '缺少可靠登录态证据，无法确认',
    evidenceSource: 'insufficient_evidence',
  };
}

/** 从一次真实检查快照构建脱敏证据（供规则建议与回归使用，不存原始邮箱/令牌/正文） */
export function buildSanitizedEvidence(
  snap: PageSnapshot,
  expectedAccount: string,
  verifiedId: string | undefined,
  capturedAt: number,
): SanitizedPageEvidence {
  const expectedNorm = normalizeAccountId(expectedAccount);
  const actualNorm = normalizeAccountId(snap.account ?? '');
  const verifiedNorm = normalizeAccountId(verifiedId ?? '');
  const userIdNorm = normalizeAccountId(snap.userId ?? '');

  let accountKind: 'matched' | 'mismatch' | 'none' = 'none';
  if (actualNorm) {
    accountKind = !expectedNorm || actualNorm === expectedNorm ? 'matched' : 'mismatch';
  }
  let userIdKind: 'matched' | 'mismatch' | 'none' = 'none';
  if (userIdNorm) {
    userIdKind = verifiedNorm ? (userIdNorm === verifiedNorm ? 'matched' : 'mismatch') : 'none';
  }

  return {
    finalHost: parseUrlHost(snap.finalUrl),
    // 判定只需主机名，路径可能包含账号或一次性链接。
    finalPath: '/',
    title: sanitizeVisibleText(snap.title, 120),
    sanitizedText: sanitizeVisibleText(snap.text, 400),
    status: snap.status,
    complete: Boolean(snap.complete),
    signedIn: Boolean(snap.signedIn),
    accountKind,
    userIdKind,
    capturedAt,
  };
}

/** 将脱敏证据还原为仅供规则回归的合成快照（使用脱敏占位账号，绝不存真实他人账号） */
export function evidenceToSampleSnapshot(
  evidence: SanitizedPageEvidence,
  expectedAccount: string,
  verifiedId?: string,
): PageSnapshot {
  const account =
    evidence.accountKind === 'matched'
      ? expectedAccount
      : evidence.accountKind === 'mismatch'
        ? 'other-user@example.invalid'
        : '';
  const userId =
    evidence.userIdKind === 'matched'
      ? (verifiedId ?? 'verified-id-placeholder')
      : evidence.userIdKind === 'mismatch'
        ? 'other-user-id-placeholder'
        : '';
  return {
    finalUrl: evidence.finalHost ? `https://${evidence.finalHost}${evidence.finalPath || '/'}` : 'about:blank',
    title: evidence.title,
    text: evidence.sanitizedText,
    status: evidence.status,
    complete: evidence.complete,
    signedIn: evidence.signedIn,
    account,
    userId,
  };
}

/** 构造固定四分支安全模拟样例（完全由服务端生成，绝不信任客户端构造样例） */
export function buildFixedSimulatedSamples(
  siteId: string,
  host: string,
  spec: KeepLoginRuleSpec,
  expectedAccount: string,
  verifiedId?: string,
): KeepLoginRuleSample[] {
  const safeHost = normalizeHost(host) || normalizeHost(siteId) || 'example.invalid';
  const loggedOutHost = spec.loggedOutHosts?.[0] ? normalizeHost(spec.loggedOutHosts[0]) : safeHost;
  const targetAccount = expectedAccount || 'sample-user@example.invalid';
  const otherAccount = targetAccount === 'other-user@example.invalid'
    ? 'another-user@example.invalid'
    : 'other-user@example.invalid';

  return [
    {
      id: 'sim:match',
      branch: 'match',
      simulated: true,
      expected: 'in',
      account: targetAccount,
      verifiedId,
      evidence: {
        finalUrl: `https://${safeHost}/`,
        title: 'Dashboard',
        text: 'Account Menu',
        status: 200,
        complete: true,
        signedIn: true,
        account: targetAccount,
        userId: verifiedId,
      },
    },
    {
      id: 'sim:mismatch',
      branch: 'mismatch',
      simulated: true,
      expected: 'mismatch',
      account: targetAccount,
      verifiedId,
      evidence: {
        finalUrl: `https://${safeHost}/`,
        title: 'Dashboard',
        text: 'Account Menu',
        status: 200,
        complete: true,
        signedIn: true,
        account: otherAccount,
        userId: verifiedId ? `${verifiedId}-other` : undefined,
      },
    },
    {
      id: 'sim:logged_out',
      branch: 'logged_out',
      simulated: true,
      expected: 'out',
      account: targetAccount,
      verifiedId,
      evidence: {
        finalUrl: `https://${loggedOutHost}/login`,
        title: 'Sign in',
        text: 'Sign in',
        status: 200,
        complete: true,
        signedIn: false,
      },
    },
    {
      id: 'sim:missing_evidence',
      branch: 'missing_evidence',
      simulated: true,
      expected: 'unknown',
      account: targetAccount,
      verifiedId,
      evidence: {
        finalUrl: `https://${safeHost}/`,
        title: 'Home',
        text: '',
        status: 200,
        complete: true,
        signedIn: false,
      },
    },
  ];
}

/** 在无外部模型路由或模型不可用时，基于脱敏非敏感标志生成确定性安全规则建议 */
export function buildDeterministicRuleProposal(
  currentSpec: KeepLoginRuleSpec,
  expected: KeepLoginStatus,
  marker: string,
  siteId: string,
  extraHosts: string[] = [],
): { summary: string; rule: KeepLoginRuleSpec } {
  const safeMarker = sanitizeMarker(marker);
  const hosts = currentSpec.hosts.length > 0
    ? [...currentSpec.hosts]
    : getRegisteredHosts(siteId, extraHosts).slice(0, 4);
  const next: KeepLoginRuleSpec = {
    hosts,
    ...(currentSpec.loggedOutHosts?.length ? { loggedOutHosts: [...currentSpec.loggedOutHosts] } : {}),
    ...(currentSpec.loggedOutTitlePatterns?.length ? { loggedOutTitlePatterns: [...currentSpec.loggedOutTitlePatterns] } : {}),
    ...(currentSpec.loggedOutTextPatterns?.length ? { loggedOutTextPatterns: [...currentSpec.loggedOutTextPatterns] } : {}),
    ...(currentSpec.loggedInTextPatterns?.length ? { loggedInTextPatterns: [...currentSpec.loggedInTextPatterns] } : {}),
    ...(currentSpec.uncertainTextPatterns?.length ? { uncertainTextPatterns: [...currentSpec.uncertainTextPatterns] } : {}),
    accountMatch: currentSpec.accountMatch ?? 'verified_id_first',
    ...(currentSpec.accountPattern ? { accountPattern: currentSpec.accountPattern } : {}),
  };

  if (safeMarker) {
    const escaped = escapeRegexLiteral(safeMarker);
    if (expected === 'out') {
      const prev = next.loggedOutTextPatterns ?? [];
      if (!prev.includes(escaped)) next.loggedOutTextPatterns = [...prev, escaped].slice(0, 10);
    } else if (expected === 'in') {
      const prev = next.loggedInTextPatterns ?? [];
      if (!prev.includes(escaped)) next.loggedInTextPatterns = [...prev, escaped].slice(0, 10);
    } else if (expected === 'unknown') {
      const prev = next.uncertainTextPatterns ?? [];
      if (!prev.includes(escaped)) next.uncertainTextPatterns = [...prev, escaped].slice(0, 10);
    }
  }

  const label = expected === 'out' ? '未登录' : expected === 'in' ? '已登录' : expected === 'mismatch' ? '其他账号' : '未确认';
  const summary = safeMarker
    ? `补充可见标志「${safeMarker}」用于识别「${label}」`
    : `按「${label}」调整站点规则`;
  return { summary, rule: next };
}

const REQUIRED_BRANCHES: KeepLoginSampleBranch[] = ['match', 'mismatch', 'logged_out', 'missing_evidence'];

/**
 * 规则回归校验：
 * 1. 先检查新规则结构合法性（严格白名单、精确主机、安全正则）
 * 2. 必须覆盖四个核心分支（匹配、不匹配、退出、无证据）
 * 3. 所有样例（含服务端当前脱敏证据与固定四分支模拟样例）必须全部通过，才能自动保存
 */
export function validateRuleProposal(
  siteId: string,
  currentSpec: KeepLoginRuleSpec,
  proposedSpec: KeepLoginRuleSpec,
  samples: KeepLoginRuleSample[],
  extraHosts: string[] = [],
  extraGaps: string[] = [],
): KeepLoginRuleValidation {
  const gaps: string[] = [...extraGaps];
  const specCheck = validateRuleSpec(proposedSpec, siteId, extraHosts);
  if (!specCheck.ok) {
    return {
      ok: false,
      autoSaved: false,
      gaps: [...gaps, ...specCheck.errors],
      cases: [],
    };
  }

  const seenBranches = new Set<KeepLoginSampleBranch>();
  const cases: KeepLoginRuleCaseResult[] = [];
  for (const s of samples) {
    seenBranches.add(s.branch);
    const snap: PageSnapshot = {
      finalUrl: s.evidence.finalUrl,
      title: s.evidence.title,
      text: s.evidence.text,
      status: s.evidence.status,
      complete: s.evidence.complete ?? true,
      signedIn: s.evidence.signedIn ?? false,
      account: s.evidence.account ?? '',
      userId: s.evidence.userId ?? '',
    };
    const before = evaluateWithRule(snap, s.account, s.verifiedId, currentSpec);
    const after = evaluateWithRule(snap, s.account, s.verifiedId, proposedSpec);
    const passed = after.status === s.expected;
    if (!passed) {
      gaps.push(`分支 ${s.branch}${s.simulated ? '（模拟）' : '（当前脱敏证据）'} 期望 ${s.expected}，实际 ${after.status}`);
    }
    cases.push({
      branch: s.branch,
      simulated: Boolean(s.simulated),
      expected: s.expected,
      before: before.status,
      after: after.status,
      passed,
      reason: after.reason,
    });
  }

  for (const b of REQUIRED_BRANCHES) {
    if (!seenBranches.has(b)) {
      gaps.push(`缺少回归样例分支：${b}`);
    }
  }

  const ok = gaps.length === 0 && cases.length > 0 && cases.every((c) => c.passed);
  return {
    ok,
    autoSaved: ok,
    gaps,
    cases,
  };
}

export function createRuleVersionId(): string {
  return `rule_${crypto.randomBytes(6).toString('hex')}`;
}
