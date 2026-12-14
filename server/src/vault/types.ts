// 通用加密存储 vault 类型模型定义：内置类型（login/otp/note/mail）、参数校验、自然键、分片与分组路径工具
import crypto from 'node:crypto';

export type VaultParamKind = 'text' | 'longtext' | 'url' | 'date' | 'number' | 'secret' | 'otp-seed';

export const KNOWN_PARAM_KINDS: ReadonlySet<string> = new Set<VaultParamKind>([
  'text',
  'longtext',
  'url',
  'date',
  'number',
  'secret',
  'otp-seed',
]);

export interface VaultParamDef {
  /** 参数键，如 'username'，创建后不可改、不可删 */
  key: string;
  /** 显示名称 */
  label: string;
  kind: VaultParamKind;
  /** 🔒：字段级加密，只有程序内部入口能解密 */
  sensitive?: boolean;
  /** 多值（值为数组） */
  multi?: boolean;
}

export interface VaultTypeDef {
  /** 类型键，如 'login'，创建后不可改 */
  key: string;
  /** 显示名称，如 '账号密码' */
  label: string;
  params: VaultParamDef[];
  /** 搜索别名（只在内置定义里，如 otp 带 '2FA'、'TOTP'、'两步验证'） */
  aliases?: string[];
  /** 是否内置类型 */
  builtin?: boolean;
}

export const DEFAULT_VAULT_SHARDS = 16;
export const VALID_TYPE_KEY_RE = /^[a-z][a-z0-9_-]{0,39}$/;
export const VALID_PARAM_KEY_RE = /^[a-z][a-z0-9_-]{0,39}$/;

/** 旧版本遇到不认识的 kind 一律按 text 处理 */
export function normalizeParamKind(kind: unknown): VaultParamKind {
  if (typeof kind === 'string' && KNOWN_PARAM_KINDS.has(kind)) {
    return kind as VaultParamKind;
  }
  return 'text';
}

/** secret 与 otp-seed 一律视为敏感参数 */
export function isSensitiveParam(param: Pick<VaultParamDef, 'kind' | 'sensitive'>): boolean {
  return param.sensitive === true || param.kind === 'secret' || param.kind === 'otp-seed';
}

/** 规范化参数定义（保留未知 kind 的原始文本时用 normalizeParamKind 转为 text，强制 secret/otp-seed 敏感） */
export function normalizeParamDef(raw: VaultParamDef): VaultParamDef {
  const kind = normalizeParamKind(raw.kind);
  const sensitive = isSensitiveParam({ kind, sensitive: raw.sensitive });
  const out: VaultParamDef = {
    key: raw.key,
    label: raw.label,
    kind,
  };
  if (sensitive) out.sensitive = true;
  if (raw.multi) out.multi = true;
  return out;
}

/** 内置类型定义（按方案 6.2） */
export const BUILTIN_TYPES: readonly VaultTypeDef[] = [
  {
    key: 'tab', label: '标签归档', builtin: true,
    params: [
      { key: 'url', label: '网址', kind: 'url' },
      { key: 'profile', label: 'Chrome 用户', kind: 'text' },
      { key: 'archivedAt', label: '归档时间', kind: 'number' },
      { key: 'lastActiveAt', label: '最后活跃', kind: 'number' },
      { key: 'labels', label: '标签', kind: 'text', multi: true },
      { key: 'summary', label: '摘要', kind: 'text' },
    ],
  },
  {
    key: 'tabprofile', label: 'Chrome 用户', builtin: true,
    params: [
      { key: 'email', label: '邮箱', kind: 'text' },
      { key: 'shareTo', label: '共享给', kind: 'text', multi: true },
      { key: 'siteThresholds', label: '站点门槛', kind: 'text' },
      { key: 'excludedSites', label: '正文排除名单', kind: 'text', multi: true },
      { key: 'history', label: '恢复记录', kind: 'text' },
    ],
  },
  {
    key: 'login',
    label: '账号密码',
    builtin: true,
    params: [
      { key: 'url', label: '网址', kind: 'url', multi: true },
      { key: 'username', label: '用户名', kind: 'text' },
      { key: 'password', label: '密码', kind: 'secret', sensitive: true },
      { key: 'profile', label: '浏览器身份', kind: 'text' },
    ],
  },
  {
    key: 'otp',
    label: '动态验证码',
    builtin: true,
    aliases: ['2FA', 'TOTP', '两步验证'],
    params: [
      { key: 'seed', label: '密钥种子', kind: 'otp-seed', sensitive: true },
      { key: 'algorithm', label: '算法', kind: 'text' },
      { key: 'digits', label: '位数', kind: 'number' },
      { key: 'period', label: '周期', kind: 'number' },
    ],
  },
  {
    key: 'note',
    label: '备忘',
    builtin: true,
    params: [],
  },
  {
    key: 'mail',
    label: '邮箱',
    builtin: true,
    params: [
      { key: 'address', label: '邮箱地址', kind: 'text' },
      { key: 'host', label: '服务器', kind: 'text' },
      { key: 'port', label: '端口', kind: 'number' },
      { key: 'secure', label: 'TLS', kind: 'number' },
      { key: 'user', label: '登录名', kind: 'text' },
      { key: 'password', label: '密码', kind: 'secret', sensitive: true },
      { key: 'mailbox', label: '文件夹', kind: 'text' },
      { key: 'webPassword', label: '网页密码', kind: 'secret', sensitive: true },
      { key: 'recoveryCodes', label: '恢复码', kind: 'secret', sensitive: true },
      { key: 'webLoginUrl', label: '登录页地址', kind: 'url' },
      { key: 'webUsername', label: '网页登录用户名', kind: 'text' },
      { key: 'otpItemId', label: '关联 2FA', kind: 'text' },
      { key: 'auxEmails', label: '辅助邮箱', kind: 'text' },
      { key: 'recoveryEmail', label: '恢复邮箱', kind: 'text' },
      { key: 'keepLogin', label: '保持登录', kind: 'number' },
      { key: 'profile', label: '浏览器身份', kind: 'text' },
    ],
  },
];

export const BUILTIN_TYPE_MAP: ReadonlyMap<string, VaultTypeDef> = new Map(
  BUILTIN_TYPES.map((t) => [t.key, t]),
);

const BUILTIN_SENSITIVE_PARAM_KEYS: ReadonlySet<string> = new Set(
  BUILTIN_TYPES.flatMap((t) => t.params.filter(isSensitiveParam).map((p) => `${t.key}.${p.key}`)),
);

/** 判断参数键（`<typeKey>.<paramKey>`）是否为敏感参数 */
export function isParamKeySensitive(
  pkey: string,
  types?: ReadonlyMap<string, VaultTypeDef> | readonly VaultTypeDef[],
): boolean {
  if (BUILTIN_SENSITIVE_PARAM_KEYS.has(pkey)) return true;
  const dot = pkey.indexOf('.');
  if (dot <= 0 || dot >= pkey.length - 1) return false;
  const typeKey = pkey.slice(0, dot);
  const paramKey = pkey.slice(dot + 1);
  let def: VaultTypeDef | undefined;
  if (types instanceof Map) {
    def = types.get(typeKey);
  } else if (Array.isArray(types)) {
    def = types.find((t) => t.key === typeKey);
  }
  const param = def?.params.find((p) => p.key === paramKey);
  return param ? isSensitiveParam(param) : false;
}

/** 校验类型键格式 */
export function isValidTypeKey(key: string): boolean {
  return VALID_TYPE_KEY_RE.test(key);
}

/** 校验参数键格式 */
export function isValidParamKey(key: string): boolean {
  return VALID_PARAM_KEY_RE.test(key);
}

/** 规范化 OTP Base32 种子（去空格、横杠、末尾填充，转大写） */
export function normalizeOtpSeed(raw: string): string {
  return raw.toUpperCase().replace(/[\s-]+/g, '').replace(/=+$/, '');
}

/** 从 login.url（单值或数组）提取第一个可解析的主机名（去掉 www.，小写） */
export function extractLoginHost(urls: unknown): string | null {
  const list = Array.isArray(urls) ? urls : typeof urls === 'string' ? [urls] : [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
    try {
      const u = new URL(candidate);
      const host = u.hostname.toLowerCase().replace(/^www\./, '');
      if (host && (host.includes('.') || host === 'localhost')) {
        return host;
      }
    } catch {
      // 忽略无法解析的 URL
    }
  }
  return null;
}

export interface ItemNaturalKeys {
  otp?: string;
  mail?: string;
  login?: string;
}

/**
 * 计算条目的自然键（方案 6.2 & 6.4）：
 * - otp：发行方（标题）+ 账号（login.username）+ 规范化种子（种子非空时）
 * - mail：邮箱地址小写（mail.address 非空时）
 * - login：域名（去 www. 小写）+ 用户名小写（两者都非空时）
 */
export function computeItemNaturalKeys(input: {
  types: ReadonlySet<string> | readonly string[];
  title: string;
  params: Readonly<Record<string, unknown>>;
  revealOtpSeed?: () => string | null;
}): ItemNaturalKeys {
  const typeSet = input.types instanceof Set ? input.types : new Set(input.types);
  const out: ItemNaturalKeys = {};

  if (typeSet.has('otp')) {
    const rawSeed = input.revealOtpSeed ? input.revealOtpSeed() : null;
    const seed = rawSeed ? normalizeOtpSeed(rawSeed) : '';
    if (seed) {
      const issuer = input.title.trim().toLowerCase();
      const account = typeof input.params['login.username'] === 'string'
        ? input.params['login.username'].trim().toLowerCase()
        : '';
      out.otp = `otp|${issuer}|${account}|${seed}`;
    }
  }

  if (typeSet.has('mail')) {
    const addr = typeof input.params['mail.address'] === 'string'
      ? input.params['mail.address'].trim().toLowerCase()
      : '';
    if (addr) {
      out.mail = `mail|${addr}`;
    }
  }

  if (typeSet.has('login')) {
    const host = extractLoginHost(input.params['login.url']);
    const username = typeof input.params['login.username'] === 'string'
      ? input.params['login.username'].trim().toLowerCase()
      : '';
    if (host && username) {
      out.login = `login|${host}|${username}`;
    }
  }

  return out;
}

/** 计算条目的远端分片号：SHA-256(id) 首字节 mod 分片数 */
export function computeItemShard(id: string, shards: number = DEFAULT_VAULT_SHARDS): number {
  const count = Math.max(1, Math.min(256, Math.floor(shards)));
  const digest = crypto.createHash('sha256').update(id, 'utf8').digest();
  return digest[0]! % count;
}

/** 分片号转远端文件名（不含 .json），如 0 -> 'items-00' */
export function shardFileName(shard: number): string {
  return `items-${String(shard).padStart(2, '0')}`;
}

/** 解析分片文件名，如 'items-03' -> 3，不匹配返回 null */
export function parseShardFileName(file: string): number | null {
  const m = /^items-(\d{2,3})$/.exec(file);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n >= 0 && n < 256 ? n : null;
}

// ───────────── 分组路径转义与拼接（\ -> \\，/ -> \/） ─────────────

export function escapeTagSegment(seg: string): string {
  return seg.replace(/\\/g, '\\\\').replace(/\//g, '\\/');
}

export function unescapeTagSegment(seg: string): string {
  let out = '';
  for (let i = 0; i < seg.length; i++) {
    if (seg[i] === '\\' && i + 1 < seg.length) {
      out += seg[i + 1];
      i++;
    } else {
      out += seg[i];
    }
  }
  return out;
}

export function joinTagPath(segments: readonly string[]): string {
  return segments.map(escapeTagSegment).join('/');
}

export function splitTagPath(tagPath: string): string[] {
  const segments: string[] = [];
  let cur = '';
  for (let i = 0; i < tagPath.length; i++) {
    const ch = tagPath[i]!;
    if (ch === '\\' && i + 1 < tagPath.length) {
      cur += tagPath[i + 1]!;
      i++;
    } else if (ch === '/') {
      segments.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  segments.push(cur);
  return segments;
}
