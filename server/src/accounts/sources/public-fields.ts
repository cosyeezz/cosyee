import { MODEL_ALIASES, type ApiModelMap, type ApiModelTarget } from '@cosyee/shared';
import type { AccountApi } from '../database.js';
import { codebuddy } from './codebuddy.js';

export function tagOf(api: AccountApi) {
  return api.tag ?? (api.kind === 'kiro' ? 'kiro' : api.kind === codebuddy.family ? 'wb' : '');
}

export function choice<T extends string>(value: unknown, ...allowed: T[]): T | undefined {
  return allowed.find(item => item === value);
}
export function text(value: unknown, max: number) {
  if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f{}]|:\/\/|^[a-z]:[\\/]|^[/\\]/i.test(value)) return;
  if (/\b(?:bearer\s+|(?:token|api[_-]?key|password|secret|authorization)\s*[:=]|sk-[\w-]{6,}|gh[pousr]_|eyJ[\w-]+\.)/i.test(value)) return;
  return value;
}
export function validId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id);
}
export function validTag(tag: unknown): tag is string {
  return typeof tag === 'string' && tag !== '__proto__' && /^[a-z0-9_-]{1,16}$/.test(tag);
}
export function origin(value?: string | null) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    return text(url.host, 255) ? url.origin : null;
  } catch { return null; }
}

export function modelsOf(m?: ApiModelMap, api?: AccountApi): ApiModelMap | undefined {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return;
  // 模型 id 和自定义标题都是自由文本。拒绝与同份输入中的凭据、原始响应等相同的回显。
  const privateValues = new Set<string>();
  function exclude(source: object | undefined) {
    if (!source || typeof source !== 'object') return;
    for (const key of ['raw', 'apiKey', 'keyHint', 'token', 'error']) {
      const value = (source as Record<string, unknown>)[key];
      if (typeof value === 'string' && value) privateValues.add(value);
    }
  }
  exclude(api);
  exclude(m);
  if (typeof api?.authType === 'string' && !choice(api.authType, 'apiKey', 'authToken')) privateValues.add(api.authType);
  const extra = Array.isArray(m.extra) ? m.extra.slice(0, 30) : [];
  for (const key of MODEL_ALIASES) exclude(m.alias?.[key]);
  for (const item of extra) exclude(item);
  function modelId(value: unknown) {
    const id = text(value, 120);
    return id && /^[A-Za-z0-9._:/@+[\]-]+$/.test(id) && !privateValues.has(id) ? id : undefined;
  }
  function target(t?: ApiModelTarget): ApiModelTarget | undefined {
    if (!t || typeof t !== 'object' || Array.isArray(t)) return;
    const id = modelId(t.id);
    if (!id) return;
    const label = text(t.label, 40);
    return {
      id, ...(label !== undefined && !privateValues.has(label) && { label }),
      ...(typeof t.m1 === 'boolean' && { m1: t.m1 }),
    };
  }
  const models: ApiModelMap = {};
  for (const key of MODEL_ALIASES) {
    const t = target(m.alias?.[key]);
    if (t) (models.alias ??= {})[key] = t;
  }
  const fallback = modelId(m.fallback);
  if (fallback) models.fallback = fallback;
  for (const item of extra) {
    const t = target(item);
    if (t) (models.extra ??= []).push(t);
  }
  return models;
}

export function cleanApi(api: AccountApi): AccountApi | undefined {
  const kind = choice(api.kind, 'api', 'kiro', 'codebuddy');
  if (!kind) return;
  const result: AccountApi = {
    kind, authType: choice(api.authType, 'apiKey', 'authToken'), origin: origin(api.origin) ?? undefined,
    tag: validTag(api.tag) || api.tag === '' ? api.tag : undefined,
    models: modelsOf(api.models, api), modelsCustom: api.modelsCustom === true,
  };
  if (kind === 'kiro') {
    result.kiroMethod = choice(api.kiroMethod, 'google', 'github', 'builderId', 'idc', 'kiroIde', 'kiroCli', 'apiKey');
    const email = text(api.kiroEmail, 200);
    if (email && /^[^\s@:]+@[^\s@:]+$/.test(email)) result.kiroEmail = email;
  }
  if (kind === codebuddy.family && validId(api.codebuddyAccountId)) result.codebuddyAccountId = api.codebuddyAccountId;
  return result;
}
