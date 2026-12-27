import type { UsageLimit } from '@cosyee/shared';

// 只拒绝当前分支。原始响应、异常和校验失败的内容都不进快照。
export const invalid = Symbol('invalid');
export function check(ok: unknown): asserts ok {
  if (!ok) throw invalid;
}
export function read<T>(parse: () => T): T | undefined {
  try { return parse(); } catch (error) {
    if (error !== invalid) throw error;
    return undefined;
  }
}
export function record(value: unknown) {
  check(value !== null && typeof value === 'object' && !Array.isArray(value));
}
export function time(value: number): number {
  check(Number.isSafeInteger(value) && value >= 0);
  return value;
}
export function amount(value: number): number {
  check(Number.isFinite(value));
  return value;
}
export function percent(value: number): number {
  check(Number.isFinite(value) && value >= 0 && value <= 100);
  return value;
}
export function bool(value: boolean): boolean {
  check(typeof value === 'boolean');
  return value;
}
export function nullable<T>(value: T | null, parse: (v: T) => T): T | null {
  return value === null ? null : parse(value);
}
export function choice<T extends string>(value: unknown, options: readonly T[]): T {
  check(typeof value === 'string' && options.includes(value as T));
  return value as T;
}
export function list<T, R>(values: T[], parse: (item: T) => R, min = 1, max = 128): R[] {
  check(Array.isArray(values) && values.length >= min && values.length <= max);
  const result: R[] = [];
  for (const value of values) {
    record(value);
    result.push(parse(value));
  }
  return result;
}

export function text(value: string): string {
  check(typeof value === 'string' && value.length <= 256 && value.trim().length);
  check(/^[\p{L}\p{M}\p{N} ._@+*()（）·#%&,-]+$/u.test(value) && !value.includes('..'));
  check(!/(?:bearer|token|password|secret|credential|authorization|api[_ -]?key|sk-|gh[pousr]_|github_pat_|eyJ[\w-]+\.|[a-z0-9_-]{40}|\b(?:error|exception|failed)\b)/i.test(value));
  return value;
}
export function origin(value: string): string {
  check(typeof value === 'string' && value.length <= 256 && /^https?:\/\/[a-z0-9.-]+(?::\d{1,5})?\/?$/i.test(value));
  let url: URL;
  try { url = new URL(value); } catch { throw invalid; }
  text(url.hostname);
  return url.origin;
}
export function severity(value: UsageLimit['severity']) {
  return choice(value, ['normal', 'warning', 'critical'] as const);
}

/** 与 Manager.unsafeSubagentText 和共享补丁 display 同步，只作用于委派展示文本。 */
export const unsafeSubagentText = /[\x00-\x1f\x7f/\\{}]|\b(?:bearer|password|token|secret|api[_-]?key|authorization)\s*[:= ]|\b(?:sk|ghp|cbk)[_-][\w-]{6,}|\b[A-Za-z]*Error:/i;
