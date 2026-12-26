// 委派子代理各后端的禁用名单覆盖：最终名单 = 代码默认 ∪ extraDenied − allowed（state.json delegateTuning）。
// 默认值留在各后端代码里，这里只放覆盖层，探测 skill 发现新增 / 变化的工具时写这里，安装版不用改代码。

import { MAIN_ENGINES, USAGE_ENGINE_IDS, type MainEngineId } from './protocol.ts';

export type TunableDelegateBackend = { [K in MainEngineId]: (typeof MAIN_ENGINES)[K]['tunable'] extends true ? K : never }[MainEngineId];
export const TUNABLE_DELEGATE_BACKENDS: readonly TunableDelegateBackend[] = USAGE_ENGINE_IDS.filter(
  (id): id is TunableDelegateBackend => MAIN_ENGINES[id].tunable,
);

export interface DelegateTuning {
  /** 在默认禁用名单之外再禁用的（工具名 / codex 功能名 / dsh 插件 id） */
  extraDenied: Partial<Record<TunableDelegateBackend, string[]>>;
  /** 从默认禁用名单里放开的 */
  allowed: Partial<Record<TunableDelegateBackend, string[]>>;
}

export const EMPTY_DELEGATE_TUNING: DelegateTuning = { extraDenied: {}, allowed: {} };

export function isTunableDelegateBackend(v: unknown): v is TunableDelegateBackend {
  return typeof v === 'string' && (TUNABLE_DELEGATE_BACKENDS as readonly string[]).includes(v);
}

const NAME_RE = /^[A-Za-z0-9_.:*()/-]{1,120}$/;
const MAX_NAMES = 200;

function sanitizeNames(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== 'string') continue;
    const name = x.trim();
    if (NAME_RE.test(name) && !out.includes(name)) out.push(name);
    if (out.length >= MAX_NAMES) break;
  }
  return out;
}

function sanitizeSide(v: unknown): Partial<Record<TunableDelegateBackend, string[]>> {
  const out: Partial<Record<TunableDelegateBackend, string[]>> = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, names] of Object.entries(v as Record<string, unknown>)) {
    if (!isTunableDelegateBackend(k)) continue;
    const list = sanitizeNames(names);
    if (list.length) out[k] = list;
  }
  return out;
}

/** 校验覆盖配置；非法内容丢弃，同一后端同名同时出现在两边时以 allowed 为准 */
export function sanitizeDelegateTuning(v: unknown): DelegateTuning {
  const o = v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const allowed = sanitizeSide(o.allowed);
  const extraDenied = sanitizeSide(o.extraDenied);
  for (const b of TUNABLE_DELEGATE_BACKENDS) {
    const a = allowed[b];
    const d = extraDenied[b];
    if (!a || !d) continue;
    const kept = d.filter((n) => !a.includes(n));
    if (kept.length) extraDenied[b] = kept;
    else delete extraDenied[b];
  }
  return { extraDenied, allowed };
}

/** 禁用名单：默认 ∪ extraDenied − allowed（保持默认的顺序，新增的接在后面） */
export function tunedDenyList(defaults: readonly string[], backend: TunableDelegateBackend, tuning: DelegateTuning = EMPTY_DELEGATE_TUNING): string[] {
  const allowed = tuning.allowed[backend] ?? [];
  const out: string[] = [];
  for (const n of [...defaults, ...(tuning.extraDenied[backend] ?? [])]) {
    if (!allowed.includes(n) && !out.includes(n)) out.push(n);
  }
  return out;
}

/** 白名单（agy 的子代理工具表）：默认 ∪ allowed − extraDenied */
export function tunedAllowList(defaults: readonly string[], backend: TunableDelegateBackend, tuning: DelegateTuning = EMPTY_DELEGATE_TUNING): string[] {
  const denied = tuning.extraDenied[backend] ?? [];
  const out: string[] = [];
  for (const n of [...defaults, ...(tuning.allowed[backend] ?? [])]) {
    if (!denied.includes(n) && !out.includes(n)) out.push(n);
  }
  return out;
}
