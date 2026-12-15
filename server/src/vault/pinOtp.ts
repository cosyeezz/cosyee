// 备忘固定项 OTP 配置解析、校验与保留敏感自定义字段键约定
import {
  normalizeAlgorithm,
  normalizeBase32Secret,
  normalizeDigits,
  normalizePeriod,
  parseImportText,
} from '../twofa/totp.js';
import type { TwoFaAlgorithm } from '../twofa/types.js';

export const PIN_UI_PREFIX = 'pins.';
export const PIN_OTP_CUSTOM_PREFIX = '__pin_otp.';

export interface PinOtpConfig {
  secret: string;
  algorithm: TwoFaAlgorithm;
  digits: 6 | 8;
  period: number;
}

export interface PinOtpUiMeta {
  sync: boolean;
  period: number;
}

export interface VaultPinOtpSummary {
  itemId: string;
  id: string;
  label: string;
  period: number;
  title: string;
}

export interface VaultPinOtpCode {
  code: string;
  period: number;
}

export function isReservedPinOtpKey(key: string): boolean {
  return key.startsWith(PIN_OTP_CUSTOM_PREFIX);
}

export function pinOtpCustomKey(pinId: string): string {
  return `${PIN_OTP_CUSTOM_PREFIX}${pinId}`;
}

export function pinIdFromReservedKey(key: string): string | null {
  return key.startsWith(PIN_OTP_CUSTOM_PREFIX) ? key.slice(PIN_OTP_CUSTOM_PREFIX.length) : null;
}

/**
 * 解析固定项 OTP 输入：仅接受 Base32 密钥或单个 otpauth://totp/... URI。
 * 所有错误消息均不回显原始输入，避免密钥进入日志或响应。
 */
export function parsePinOtpInput(raw: unknown): PinOtpConfig {
  if (typeof raw !== 'string') {
    throw new Error('动态码密钥格式无效');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('动态码密钥不能为空');
  }
  if (/[\r\n]/.test(trimmed)) {
    throw new Error('仅支持 Base32 密钥或单个 otpauth TOTP 链接');
  }

  if (/^otpauth:\/\//i.test(trimmed)) {
    const parsed = parseImportText(trimmed);
    if (parsed.errors.length > 0 || parsed.unsupported > 0 || parsed.entries.length !== 1) {
      throw new Error('仅支持单个有效的 otpauth TOTP 链接');
    }
    const entry = parsed.entries[0]!;
    return {
      secret: entry.secret,
      algorithm: entry.algorithm,
      digits: entry.digits,
      period: entry.period,
    };
  }

  try {
    const secret = normalizeBase32Secret(trimmed);
    return {
      secret,
      algorithm: 'SHA1',
      digits: 6,
      period: 30,
    };
  } catch {
    throw new Error('动态码密钥无效，请输入 Base32 密钥或单个 otpauth TOTP 链接');
  }
}

/** 校验并还原密封存储的 PinOtpConfig JSON */
export function parseStoredPinOtpConfig(rawJson: string): PinOtpConfig | null {
  try {
    const obj = JSON.parse(rawJson) as Record<string, unknown>;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const secret = normalizeBase32Secret(obj.secret);
    const algorithm = normalizeAlgorithm(obj.algorithm);
    const digits = normalizeDigits(obj.digits);
    const period = normalizePeriod(obj.period);
    return { secret, algorithm, digits, period };
  } catch {
    return null;
  }
}

/** 检查 PATCH ui/u 载荷中是否包含固定项 OTP 密钥写入（用于触发会话同源鉴权） */
export function hasPinOtpInputWrite(rawUi: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(rawUi)) {
    if (!k.startsWith(PIN_UI_PREFIX) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    const otp = (v as Record<string, unknown>).otp;
    if (
      otp &&
      typeof otp === 'object' &&
      !Array.isArray(otp) &&
      Object.prototype.hasOwnProperty.call(otp, 'input') &&
      (otp as Record<string, unknown>).input !== undefined
    ) {
      return true;
    }
  }
  return false;
}

/** 视图层防御性清洗：确保 ui['pins.<id>'] 绝不暴露 otp.input 等敏感键 */
export function sanitizePinUiValue(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return structuredClone(raw);
  }
  const pin = raw as Record<string, unknown>;
  if (!pin.otp || typeof pin.otp !== 'object' || Array.isArray(pin.otp)) {
    return structuredClone(raw);
  }
  const otp = pin.otp as Record<string, unknown>;
  const period = typeof otp.period === 'number' && Number.isInteger(otp.period) && otp.period >= 1 && otp.period <= 3600
    ? otp.period
    : 30;
  return {
    label: typeof pin.label === 'string' ? pin.label : '',
    text: '',
    at: typeof pin.at === 'number' ? pin.at : 0,
    otp: {
      sync: Boolean(otp.sync),
      period,
    },
  };
}
