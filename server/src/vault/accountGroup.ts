// 账号分组多条目配置解析、校验与保留敏感自定义字段键约定
export const ACCOUNT_UI_PREFIX = 'accounts.';
export const ACCOUNT_PW_CUSTOM_PREFIX = '__account_pw.';
export const ACCOUNT_OTP_CUSTOM_PREFIX = '__account_otp.';

const ACCOUNT_ROW_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_ALIAS_LEN = 120;
const MAX_ACCOUNT_LEN = 512;
const MAX_URL_LEN = 2048;
const MAX_PROFILE_LEN = 128;
const MAX_FIELDS = 32;
const MAX_FIELD_KEY_LEN = 120;
const MAX_FIELD_VALUE_LEN = 2048;

export interface AccountRowField {
  key: string;
  value: string;
}

export interface AccountRowUiView {
  alias: string;
  account: string;
  url: string;
  profile: string;
  fields: AccountRowField[];
  order: number;
  hasPassword: boolean;
  hasOtp: boolean;
  otpPeriod?: number;
  /** 逻辑浏览器身份 ID（跨设备同步） */
  logicalId?: string;
  /** 账号行修订号（每次账号、站点、绑定或核对标识变更递增/更新，用于阻止迟到写入） */
  revision?: string;
  /** 是否暂停自动检查 */
  paused?: boolean;
  /** 用户确认的站点用户 ID */
  verifiedId?: string;
  /** 保留未知字段以兼容新版/旧版往返同步 */
  [extra: string]: unknown;
}

export interface ParsedAccountRowPatch {
  alias: string;
  account: string;
  url: string;
  profile: string;
  fields: AccountRowField[];
  order: number;
  password?: string | null;
  otp?: string | null;
  inheritLegacyPassword?: boolean;
  logicalId?: string;
  revision?: string;
  paused?: boolean;
  verifiedId?: string;
  extra?: Record<string, unknown>;
}

export function isValidAccountRowId(rowId: string): boolean {
  return ACCOUNT_ROW_ID_RE.test(rowId);
}

export function isReservedAccountKey(key: string): boolean {
  return key.startsWith(ACCOUNT_PW_CUSTOM_PREFIX) || key.startsWith(ACCOUNT_OTP_CUSTOM_PREFIX);
}

export function accountPwCustomKey(rowId: string): string {
  return `${ACCOUNT_PW_CUSTOM_PREFIX}${rowId}`;
}

export function accountOtpCustomKey(rowId: string): string {
  return `${ACCOUNT_OTP_CUSTOM_PREFIX}${rowId}`;
}

export function accountRowIdFromReservedKey(key: string): string | null {
  if (key.startsWith(ACCOUNT_PW_CUSTOM_PREFIX)) {
    return key.slice(ACCOUNT_PW_CUSTOM_PREFIX.length) || null;
  }
  if (key.startsWith(ACCOUNT_OTP_CUSTOM_PREFIX)) {
    return key.slice(ACCOUNT_OTP_CUSTOM_PREFIX.length) || null;
  }
  return null;
}

function parseFields(raw: unknown): AccountRowField[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_FIELDS) {
    throw new Error('账号条目扩展字段格式无效');
  }
  const out: AccountRowField[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('账号条目扩展字段格式无效');
    }
    const { key, value } = item as { key?: unknown; value?: unknown };
    if (
      typeof key !== 'string' ||
      key.length > MAX_FIELD_KEY_LEN ||
      typeof value !== 'string' ||
      value.length > MAX_FIELD_VALUE_LEN
    ) {
      throw new Error('账号条目扩展字段格式无效');
    }
    out.push({ key, value });
  }
  return out;
}

/**
 * 解析并校验账号分组单行写入载荷。
 * 错误消息绝不回显 password / otp 原始输入，防止敏感信息进入日志或响应。
 */
export function parseAccountRowPatch(raw: unknown): ParsedAccountRowPatch {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('账号条目格式无效');
  }
  const obj = raw as Record<string, unknown>;
  const alias = obj.alias === undefined ? '' : obj.alias;
  const account = obj.account === undefined ? '' : obj.account;
  const url = obj.url === undefined ? '' : obj.url;
  const profile = obj.profile === undefined ? '' : obj.profile;
  const order = obj.order === undefined ? 0 : obj.order;

  if (
    typeof alias !== 'string' || alias.length > MAX_ALIAS_LEN ||
    typeof account !== 'string' || account.length > MAX_ACCOUNT_LEN ||
    typeof url !== 'string' || url.length > MAX_URL_LEN ||
    typeof profile !== 'string' || profile.length > MAX_PROFILE_LEN ||
    typeof order !== 'number' || !Number.isFinite(order) || order < 0
  ) {
    throw new Error('账号条目格式无效');
  }

  const fields = parseFields(obj.fields);

  let password: string | null | undefined;
  if (Object.prototype.hasOwnProperty.call(obj, 'password') && obj.password !== undefined) {
    if (obj.password === null) {
      password = null;
    } else if (typeof obj.password === 'string') {
      password = obj.password;
    } else {
      throw new Error('账号密码格式无效');
    }
  }

  let otp: string | null | undefined;
  if (Object.prototype.hasOwnProperty.call(obj, 'otp') && obj.otp !== undefined) {
    if (obj.otp === null) {
      otp = null;
    } else if (typeof obj.otp === 'string') {
      otp = obj.otp;
    } else {
      throw new Error('动态码密钥格式无效');
    }
  }

  let inheritLegacyPassword: boolean | undefined;
  if (Object.prototype.hasOwnProperty.call(obj, 'inheritLegacyPassword') && obj.inheritLegacyPassword !== undefined) {
    if (typeof obj.inheritLegacyPassword !== 'boolean') {
      throw new Error('账号条目格式无效');
    }
    inheritLegacyPassword = obj.inheritLegacyPassword;
  }

  let logicalId: string | undefined;
  if (Object.prototype.hasOwnProperty.call(obj, 'logicalId') && obj.logicalId !== undefined) {
    if (typeof obj.logicalId !== 'string' || obj.logicalId.length > MAX_PROFILE_LEN) {
      throw new Error('账号条目格式无效');
    }
    logicalId = obj.logicalId;
  }

  let revision: string | undefined;
  if (Object.prototype.hasOwnProperty.call(obj, 'revision') && obj.revision !== undefined) {
    if (typeof obj.revision !== 'string' || obj.revision.length > 128) {
      throw new Error('账号条目格式无效');
    }
    revision = obj.revision;
  }

  let paused: boolean | undefined;
  if (Object.prototype.hasOwnProperty.call(obj, 'paused') && obj.paused !== undefined) {
    if (typeof obj.paused !== 'boolean') {
      throw new Error('账号条目格式无效');
    }
    paused = obj.paused;
  }

  let verifiedId: string | undefined;
  if (Object.prototype.hasOwnProperty.call(obj, 'verifiedId') && obj.verifiedId !== undefined) {
    if (typeof obj.verifiedId !== 'string' || obj.verifiedId.length > MAX_ACCOUNT_LEN) {
      throw new Error('账号条目格式无效');
    }
    verifiedId = obj.verifiedId;
  }

  // 保留未知非敏感扩展键，防止旧/普通编辑往返丢弃新版本字段
  const KNOWN_PATCH_KEYS = new Set([
    'alias', 'account', 'url', 'profile', 'fields', 'order',
    'password', 'otp', 'inheritLegacyPassword', 'hasPassword', 'hasOtp', 'otpPeriod',
    'logicalId', 'revision', 'paused', 'verifiedId',
  ]);
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (KNOWN_PATCH_KEYS.has(k) || v === undefined) continue;
    extra[k] = structuredClone(v);
  }

  return {
    alias,
    account,
    url,
    profile,
    fields,
    order,
    ...(password !== undefined ? { password } : {}),
    ...(otp !== undefined ? { otp } : {}),
    ...(inheritLegacyPassword !== undefined ? { inheritLegacyPassword } : {}),
    ...(logicalId !== undefined ? { logicalId } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(paused !== undefined ? { paused } : {}),
    ...(verifiedId !== undefined ? { verifiedId } : {}),
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
  };
}

/** 检查 PATCH ui/u 载荷中是否包含账号分组敏感写入（用于触发会话同源鉴权） */
export function hasAccountGroupSecretWrite(rawUi: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(rawUi)) {
    if (!k.startsWith(ACCOUNT_UI_PREFIX) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    const obj = v as Record<string, unknown>;
    if (
      (Object.prototype.hasOwnProperty.call(obj, 'password') && obj.password !== undefined) ||
      (Object.prototype.hasOwnProperty.call(obj, 'otp') && obj.otp !== undefined) ||
      obj.inheritLegacyPassword === true
    ) {
      return true;
    }
  }
  return false;
}

/** 视图层防御性清洗：确保 ui['accounts.<id>'] 绝不暴露 password / otp 等敏感键 */
export function sanitizeAccountUiValue(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return structuredClone(raw);
  }
  const obj = raw as Record<string, unknown>;
  const fields: AccountRowField[] = [];
  if (Array.isArray(obj.fields)) {
    for (const item of obj.fields) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const { key, value } = item as { key?: unknown; value?: unknown };
      if (typeof key === 'string' && typeof value === 'string') {
        fields.push({ key, value });
      }
    }
  }
  const hasOtp = Boolean(obj.hasOtp);
  const otpPeriod =
    hasOtp && typeof obj.otpPeriod === 'number' && Number.isInteger(obj.otpPeriod) && obj.otpPeriod >= 1 && obj.otpPeriod <= 3600
      ? obj.otpPeriod
      : undefined;

  const out: AccountRowUiView = {
    alias: typeof obj.alias === 'string' ? obj.alias : '',
    account: typeof obj.account === 'string' ? obj.account : '',
    url: typeof obj.url === 'string' ? obj.url : '',
    profile: typeof obj.profile === 'string' ? obj.profile : '',
    fields,
    order: typeof obj.order === 'number' && Number.isFinite(obj.order) && obj.order >= 0 ? obj.order : 0,
    hasPassword: Boolean(obj.hasPassword),
    hasOtp,
    ...(otpPeriod !== undefined ? { otpPeriod } : {}),
    ...(typeof obj.logicalId === 'string' && obj.logicalId ? { logicalId: obj.logicalId } : {}),
    ...(typeof obj.revision === 'string' && obj.revision ? { revision: obj.revision } : {}),
    ...(typeof obj.paused === 'boolean' && obj.paused ? { paused: true } : {}),
    ...(typeof obj.verifiedId === 'string' && obj.verifiedId ? { verifiedId: obj.verifiedId } : {}),
  };
  const KNOWN_VIEW_KEYS = new Set([
    'alias', 'account', 'url', 'profile', 'fields', 'order',
    'password', 'otp', 'inheritLegacyPassword', 'hasPassword', 'hasOtp', 'otpPeriod',
    'logicalId', 'revision', 'paused', 'verifiedId',
  ]);
  for (const [k, v] of Object.entries(obj)) {
    if (KNOWN_VIEW_KEYS.has(k) || v === undefined) continue;
    out[k] = structuredClone(v);
  }
  return out;
}
