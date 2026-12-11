// 通用加密存储 vault 第二版（类型模型）纯函数合并（CRDT）：
// 条目 f/p/x/u 按键 LWW、t/g 按元素 LWW、计数器按设备取大、墓碑与复活、类型参数并集、标签字段 LWW、
// 自然键按 otp -> mail -> login 顺序去重（otp 不同而 login 相同不合并）。
// 严格满足交换律、结合律与幂等。
import { isSealedValue } from './fieldcrypt.js';
import { compareHlc, maxHlc } from './hlc.js';
import {
  BUILTIN_TYPE_MAP,
  normalizeParamDef,
  type ItemNaturalKeys,
  type VaultParamDef,
} from './types.js';

/** 单个字段的 LWW 值：[值, hlc] */
export type FieldEntry<T = unknown> = [T, string];

/** 集合成员（类型/标签）的 LWW 标记：[1|0, hlc] */
export type FlagEntry = [0 | 1, string];

/** 条目的自定义字段值（sensitive=true 时 value 为 vf1: 密封串） */
export interface CustomFieldValue {
  name: string;
  value: string;
  sensitive?: boolean;
}

/** 远端传输与合并用的条目结构（不含本机字段 l 与本地 rev） */
export interface VaultWireItem {
  id: string;
  /** 基础字段：title, note */
  f: Record<string, FieldEntry>;
  /** 类型（多选），按元素各自带 HLC */
  t: Record<string, FlagEntry>;
  /** 标签（多选），按元素各自带 HLC */
  g: Record<string, FlagEntry>;
  /** 参数值：'<type>.<param>' -> [值或密封串, hlc] */
  p: Record<string, FieldEntry>;
  /** 自定义字段：'<fieldId>' -> [{name, value, sensitive} | null, hlc] */
  x?: Record<string, FieldEntry<CustomFieldValue | null>>;
  /** 界面显示/排序信息：pinned, sort, color, lastUsedAt 等 */
  u?: Record<string, FieldEntry>;
  /** 计数器：{ uses: { <deviceId>: n } } */
  c?: Record<string, Record<string, number>>;
  /** 墓碑 HLC（deletedAt） */
  del?: string | null;
  /** 自然键去重后指向的根条目 id */
  mergedInto?: string | null;
}

/** 远端传输与合并用的类型定义结构 */
export interface VaultWireType {
  key: string;
  builtin?: boolean;
  label: FieldEntry<string>;
  params: Record<string, FieldEntry<VaultParamDef>>;
  order: FieldEntry<string[]>;
  del?: string | null;
}

/** 远端传输与合并用的标签/分组定义结构 */
export interface VaultWireTag {
  name: string;
  id: FieldEntry<string>;
  kind: FieldEntry<'tag' | 'group'>;
  label: FieldEntry<string>;
  parent: FieldEntry<string | null>;
  color: FieldEntry<string | null>;
  sort: FieldEntry<number>;
  del?: string | null;
}

/** 生成确定性的 JSON 字符串（用于同 HLC 下的平局裁决与深度相等比较） */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJson).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts: string[] = [];
  for (const k of keys) {
    if (obj[k] === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  }
  return '{' + parts.join(',') + '}';
}

/** 合并单个 LWW 字段项：HLC 大的胜，HLC 相同按 canonicalJson 字典序大的胜 */
export function mergeLwwEntry<T>(a: FieldEntry<T> | undefined, b: FieldEntry<T> | undefined): FieldEntry<T> | undefined {
  if (!a) return b ? [structuredClone(b[0]), b[1]] : undefined;
  if (!b) return [structuredClone(a[0]), a[1]];
  const cmp = compareHlc(a[1], b[1]);
  if (cmp > 0) return [structuredClone(a[0]), a[1]];
  if (cmp < 0) return [structuredClone(b[0]), b[1]];
  const winner = canonicalJson(a[0]) >= canonicalJson(b[0]) ? a : b;
  return [structuredClone(winner[0]), winner[1]];
}

/** 合并两份按键 LWW 映射 */
export function mergeLwwMap<T>(
  a: Record<string, FieldEntry<T>> | undefined,
  b: Record<string, FieldEntry<T>> | undefined,
): Record<string, FieldEntry<T>> {
  const keys = new Set<string>([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
  const out: Record<string, FieldEntry<T>> = {};
  for (const k of [...keys].sort()) {
    const m = mergeLwwEntry(a?.[k], b?.[k]);
    if (m) out[k] = m;
  }
  return out;
}

/** 合并两份计数器：每台设备取较大值 */
export function mergeCounters(
  a?: Record<string, Record<string, number>>,
  b?: Record<string, Record<string, number>>,
): Record<string, Record<string, number>> | undefined {
  if (!a && !b) return undefined;
  const fields = new Set<string>([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
  const out: Record<string, Record<string, number>> = {};
  for (const field of [...fields].sort()) {
    const ba = a?.[field] ?? {};
    const bb = b?.[field] ?? {};
    const devs = new Set<string>([...Object.keys(ba), ...Object.keys(bb)]);
    const merged: Record<string, number> = {};
    for (const dev of [...devs].sort()) {
      const va = typeof ba[dev] === 'number' && Number.isFinite(ba[dev]) ? ba[dev]! : 0;
      const vb = typeof bb[dev] === 'number' && Number.isFinite(bb[dev]) ? bb[dev]! : 0;
      const m = Math.max(va, vb);
      if (m > 0) merged[dev] = m;
    }
    if (Object.keys(merged).length > 0) out[field] = merged;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 计算指定计数字段的总和 */
export function sumCounter(c: Record<string, Record<string, number>> | undefined, field = 'uses'): number {
  const bucket = c?.[field];
  if (!bucket) return 0;
  let total = 0;
  for (const v of Object.values(bucket)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) total += v;
  }
  return total;
}

// ───────────── 条目（VaultWireItem）辅助与合并 ─────────────

function maxMapHlc(m?: Record<string, FieldEntry<unknown>>): string | null {
  if (!m) return null;
  let max: string | null = null;
  for (const entry of Object.values(m)) {
    if (entry && typeof entry[1] === 'string') {
      max = maxHlc(max, entry[1]);
    }
  }
  return max;
}

function minMapHlc(m?: Record<string, FieldEntry<unknown>>): string | null {
  if (!m) return null;
  let min: string | null = null;
  for (const entry of Object.values(m)) {
    if (entry && typeof entry[1] === 'string' && entry[1]) {
      if (!min || compareHlc(entry[1], min) < 0) min = entry[1];
    }
  }
  return min;
}

/** 取条目内所有内容字段（f/t/g/p/x/u）的最大 HLC */
export function itemContentMaxHlc(
  item: Pick<VaultWireItem, 'f' | 't' | 'g' | 'p' | 'x' | 'u'>,
): string | null {
  let max = maxMapHlc(item.f);
  max = maxHlc(max, maxMapHlc(item.t));
  max = maxHlc(max, maxMapHlc(item.g));
  max = maxHlc(max, maxMapHlc(item.p));
  max = maxHlc(max, maxMapHlc(item.x));
  max = maxHlc(max, maxMapHlc(item.u));
  return max;
}

/** 取条目内最早出现的内容 HLC（近似创建时间） */
export function itemMinHlc(
  item: Pick<VaultWireItem, 'f' | 't' | 'g' | 'p' | 'x' | 'u' | 'del'>,
): string {
  const candidates = [
    minMapHlc(item.f),
    minMapHlc(item.t),
    minMapHlc(item.g),
    minMapHlc(item.p),
    minMapHlc(item.x),
    minMapHlc(item.u),
    item.del ?? null,
  ].filter((x): x is string => Boolean(x));
  if (candidates.length === 0) return '';
  candidates.sort();
  return candidates[0]!;
}

/** 取条目所有内容与墓碑的最大 HLC */
export function itemMaxHlc(
  item: Pick<VaultWireItem, 'f' | 't' | 'g' | 'p' | 'x' | 'u' | 'del'>,
): string | null {
  return maxHlc(itemContentMaxHlc(item), item.del ?? null);
}

/** 判断条目是否已删除：del 非空且严格大于条目内所有内容 HLC（或无任何内容时 del 非空） */
export function isItemDeleted(
  item: Pick<VaultWireItem, 'f' | 't' | 'g' | 'p' | 'x' | 'u' | 'del'>,
): boolean {
  if (!item.del) return false;
  const maxC = itemContentMaxHlc(item);
  if (!maxC) return true;
  return compareHlc(item.del, maxC) > 0;
}

/** 提取条目当前激活的类型列表（排序） */
export function extractActiveTypes(item: Pick<VaultWireItem, 't'>): string[] {
  return Object.entries(item.t)
    .filter(([, entry]) => entry && entry[0] === 1)
    .map(([k]) => k)
    .sort();
}

/** 提取条目当前激活的标签列表（排序） */
export function extractActiveTags(item: Pick<VaultWireItem, 'g'>): string[] {
  return Object.entries(item.g)
    .filter(([, entry]) => entry && entry[0] === 1)
    .map(([k]) => k)
    .sort();
}

/** 提取条目参数的原始键值表（敏感参数仍为 vf1: 密封串） */
export function extractRawParams(item: Pick<VaultWireItem, 'p'>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, entry] of Object.entries(item.p)) {
    if (entry && entry[0] !== undefined) out[k] = entry[0];
  }
  return out;
}

function cloneLwwMap<T>(m?: Record<string, FieldEntry<T>>): Record<string, FieldEntry<T>> {
  const out: Record<string, FieldEntry<T>> = {};
  if (!m) return out;
  for (const k of Object.keys(m).sort()) {
    const e = m[k];
    if (!e) continue;
    out[k] = [structuredClone(e[0]), e[1]];
  }
  return out;
}

/** 深拷贝并规范化单条条目 */
export function cloneWireItem(item: VaultWireItem): VaultWireItem {
  const f = cloneLwwMap(item.f);
  const t = cloneLwwMap<0 | 1>(item.t);
  const g = cloneLwwMap<0 | 1>(item.g);
  const p = cloneLwwMap(item.p);
  const x = cloneLwwMap<CustomFieldValue | null>(item.x);
  const u = cloneLwwMap(item.u);
  const c = mergeCounters(item.c, undefined);

  const out: VaultWireItem = { id: item.id, f, t, g, p };
  if (Object.keys(x).length > 0) out.x = x;
  if (Object.keys(u).length > 0) out.u = u;
  if (c) out.c = c;
  if (item.del) out.del = item.del;
  if (item.mergedInto) out.mergedInto = item.mergedInto;
  return out;
}

/** 合并同 id 的两条条目（纯函数，满足交换律、结合律、幂等） */
export function mergeItem(a: VaultWireItem, b: VaultWireItem): VaultWireItem {
  const f = mergeLwwMap(a.f, b.f);
  const t = mergeLwwMap<0 | 1>(a.t, b.t);
  const g = mergeLwwMap<0 | 1>(a.g, b.g);
  const p = mergeLwwMap(a.p, b.p);
  const x = mergeLwwMap<CustomFieldValue | null>(a.x, b.x);
  const u = mergeLwwMap(a.u, b.u);
  const c = mergeCounters(a.c, b.c);
  const del = maxHlc(a.del ?? null, b.del ?? null);
  let mergedInto: string | null = null;
  if (a.mergedInto && b.mergedInto) {
    mergedInto = a.mergedInto <= b.mergedInto ? a.mergedInto : b.mergedInto;
  } else {
    mergedInto = a.mergedInto ?? b.mergedInto ?? null;
  }

  const out: VaultWireItem = { id: a.id, f, t, g, p };
  if (Object.keys(x).length > 0) out.x = x;
  if (Object.keys(u).length > 0) out.u = u;
  if (c) out.c = c;
  if (del) out.del = del;
  if (mergedInto) out.mergedInto = mergedInto;
  return out;
}

/** 判断两条 wire 条目是否完全等价 */
export function wireItemsEqual(a: VaultWireItem, b: VaultWireItem): boolean {
  return canonicalJson(cloneWireItem(a)) === canonicalJson(cloneWireItem(b));
}

export interface MergeItemsOptions {
  /** 计算单条活跃条目的自然键（otp / mail / login） */
  getNaturalKeys?: (item: VaultWireItem) => ItemNaturalKeys;
  /** 当自然键去重将 dup 合并到 canonical 时，把绑定 dup.id 的 vf1: 密封串重密封到 canonical.id */
  resealSecret?: (fromItemId: string, toItemId: string, fieldKey: string, sealedValue: string) => string;
}

const FALLBACK_MERGE_DEL = '0000000000000-0000-merge';

function resealItemForTarget(
  dup: VaultWireItem,
  targetId: string,
  reseal?: MergeItemsOptions['resealSecret'],
): VaultWireItem {
  if (!reseal || dup.id === targetId) return dup;
  const copy = cloneWireItem(dup);
  for (const [pkey, entry] of Object.entries(copy.p)) {
    if (entry && isSealedValue(entry[0])) {
      try {
        copy.p[pkey] = [reseal(dup.id, targetId, pkey, entry[0]), entry[1]];
      } catch {
        // 无法解封时保留原值
      }
    }
  }
  if (copy.x) {
    for (const [xid, entry] of Object.entries(copy.x)) {
      const val = entry?.[0];
      if (val && val.sensitive && isSealedValue(val.value)) {
        try {
          copy.x[xid] = [
            { ...val, value: reseal(dup.id, targetId, xid, val.value) },
            entry[1],
          ];
        } catch {
          // 无法解封时保留原值
        }
      }
    }
  }
  return copy;
}

function absorbIntoCanonical(
  canonical: VaultWireItem,
  dup: VaultWireItem,
  reseal?: MergeItemsOptions['resealSecret'],
): void {
  const prepared = resealItemForTarget(dup, canonical.id, reseal);
  canonical.f = mergeLwwMap(canonical.f, prepared.f);
  canonical.t = mergeLwwMap<0 | 1>(canonical.t, prepared.t);
  canonical.g = mergeLwwMap<0 | 1>(canonical.g, prepared.g);
  canonical.p = mergeLwwMap(canonical.p, prepared.p);
  const mx = mergeLwwMap<CustomFieldValue | null>(canonical.x, prepared.x);
  if (Object.keys(mx).length > 0) canonical.x = mx;
  else delete canonical.x;
  const mu = mergeLwwMap(canonical.u, prepared.u);
  if (Object.keys(mu).length > 0) canonical.u = mu;
  else delete canonical.u;
  const mc = mergeCounters(canonical.c, prepared.c);
  if (mc) canonical.c = mc;
  else delete canonical.c;

  dup.mergedInto = canonical.id;
  dup.del = maxHlc(dup.del ?? null, itemMaxHlc(dup)) ?? FALLBACK_MERGE_DEL;
  dup.f = {};
  dup.t = {};
  dup.g = {};
  dup.p = {};
  delete dup.x;
  delete dup.u;
  delete dup.c;
}

/**
 * 合并两份条目集合，并按方案 6.4 执行自然键去重（otp -> mail -> login）：
 * - 同一自然键保留 id 字典序较小者；
 * - 若两条条目 otp 自然键不同而 login 自然键相同，绝不合并；
 * - 严格保证交换律、结合律与幂等。
 */
export function mergeItems(
  local: readonly VaultWireItem[],
  remote: readonly VaultWireItem[],
  opts: MergeItemsOptions = {},
): VaultWireItem[] {
  const byId = new Map<string, VaultWireItem>();
  const add = (item: VaultWireItem) => {
    const existing = byId.get(item.id);
    byId.set(item.id, existing ? mergeItem(existing, item) : cloneWireItem(item));
  };
  for (const r of local) add(r);
  for (const r of remote) add(r);

  const resolveRoot = (id: string): string => {
    const visited = new Set<string>([id]);
    let cur = id;
    while (true) {
      const rec = byId.get(cur);
      const next = rec?.mergedInto;
      if (!next || visited.has(next) || !byId.has(next)) return cur;
      visited.add(next);
      cur = next;
    }
  };

  // 先把已标记 mergedInto 的残留内容合入根条目
  for (const rec of byId.values()) {
    if (!rec.mergedInto) continue;
    const rootId = resolveRoot(rec.id);
    if (rootId === rec.id) {
      delete rec.mergedInto;
      continue;
    }
    const root = byId.get(rootId)!;
    absorbIntoCanonical(root, rec, opts.resealSecret);
  }

  // 自然键去重：按 otp -> mail -> login 顺序，迭代直至不动点
  if (opts.getNaturalKeys) {
    let changed = true;
    while (changed) {
      changed = false;
      const activeIds = [...byId.keys()]
        .sort()
        .filter((id) => {
          const rec = byId.get(id)!;
          return !rec.mergedInto && !isItemDeleted(rec);
        });

      const nkById = new Map<string, ItemNaturalKeys>();
      for (const id of activeIds) {
        nkById.set(id, opts.getNaturalKeys(byId.get(id)!));
      }

      const dedupeByKey = (kind: 'otp' | 'mail' | 'login'): boolean => {
        const groups = new Map<string, VaultWireItem[]>();
        for (const id of activeIds) {
          const rec = byId.get(id)!;
          if (rec.mergedInto || isItemDeleted(rec)) continue;
          const nk = nkById.get(id)?.[kind];
          if (!nk) continue;
          let list = groups.get(nk);
          if (!list) {
            list = [];
            groups.set(nk, list);
          }
          list.push(rec);
        }

        let roundChanged = false;
        for (const list of groups.values()) {
          if (list.length <= 1) continue;

          if (kind === 'login') {
            // 方案 6.4：若 otp 键不同而 login 键相同，不合并。
            // 若该 login 组内存在 2 个及以上不同的 otp 键，只允许无 otp 的条目互并，避免歧义破坏结合律。
            const distinctOtps = new Set<string>();
            for (const item of list) {
              const otpKey = nkById.get(item.id)?.otp;
              if (otpKey) distinctOtps.add(otpKey);
            }
            if (distinctOtps.size >= 2) {
              const noOtp = list.filter((item) => !nkById.get(item.id)?.otp);
              if (noOtp.length > 1) {
                const canonical = noOtp[0]!;
                for (let i = 1; i < noOtp.length; i++) {
                  absorbIntoCanonical(canonical, noOtp[i]!, opts.resealSecret);
                  roundChanged = true;
                }
              }
              continue;
            }
          }

          // list 已按 id 字典序升序，list[0] 即为 canonical
          const canonical = list[0]!;
          for (let i = 1; i < list.length; i++) {
            absorbIntoCanonical(canonical, list[i]!, opts.resealSecret);
            roundChanged = true;
          }
        }
        return roundChanged;
      };

      // 严格按 otp -> mail -> login 顺序；任一阶段有合并立即重算自然键进入下一轮
      if (dedupeByKey('otp') || dedupeByKey('mail') || dedupeByKey('login')) {
        changed = true;
        for (const rec of byId.values()) {
          if (!rec.mergedInto) continue;
          const rootId = resolveRoot(rec.id);
          if (rootId !== rec.id) rec.mergedInto = rootId;
        }
      }
    }
  }

  // 统一所有去重墓碑的 del 为 max(自身 del, root 最大 HLC)，保证结合律与交换律
  for (const rec of byId.values()) {
    if (!rec.mergedInto) continue;
    const root = byId.get(rec.mergedInto);
    const rootMax = root ? itemMaxHlc(root) : null;
    rec.del = maxHlc(rec.del ?? null, rootMax) ?? FALLBACK_MERGE_DEL;
    rec.f = {};
    rec.t = {};
    rec.g = {};
    rec.p = {};
    delete rec.x;
    delete rec.u;
    delete rec.c;
  }

  return [...byId.keys()]
    .sort()
    .map((id) => cloneWireItem(byId.get(id)!));
}

// ───────────── 类型（VaultWireType）合并 ─────────────

export function typeContentMaxHlc(t: VaultWireType): string | null {
  let max: string | null = t.label?.[1] ?? null;
  max = maxHlc(max, t.order?.[1] ?? null);
  max = maxHlc(max, maxMapHlc(t.params));
  return max;
}

export function typeMaxHlc(t: VaultWireType): string | null {
  return maxHlc(typeContentMaxHlc(t), t.del ?? null);
}

export function isTypeDeleted(t: VaultWireType): boolean {
  if (t.builtin || BUILTIN_TYPE_MAP.has(t.key)) return false;
  if (!t.del) return false;
  const maxC = typeContentMaxHlc(t);
  if (!maxC) return true;
  return compareHlc(t.del, maxC) > 0;
}

export function cloneWireType(t: VaultWireType): VaultWireType {
  const params: Record<string, FieldEntry<VaultParamDef>> = {};
  for (const k of Object.keys(t.params).sort()) {
    const e = t.params[k];
    if (!e) continue;
    params[k] = [structuredClone(e[0]), e[1]];
  }
  const out: VaultWireType = {
    key: t.key,
    label: [t.label[0], t.label[1]],
    params,
    order: [[...t.order[0]], t.order[1]],
  };
  if (t.builtin || BUILTIN_TYPE_MAP.has(t.key)) out.builtin = true;
  if (t.del && !out.builtin) out.del = t.del;
  return out;
}

/** 合并同 key 的两条类型定义：params 按参数 key 取并集，同 key 的定义按 HLC 取新；内置类型不可删 */
export function mergeType(a: VaultWireType, b: VaultWireType): VaultWireType {
  const builtin = Boolean(a.builtin || b.builtin || BUILTIN_TYPE_MAP.has(a.key));
  const label = mergeLwwEntry(a.label, b.label)!;
  const order = mergeLwwEntry(a.order, b.order)!;
  const params: Record<string, FieldEntry<VaultParamDef>> = {};
  const pkeys = new Set<string>([...Object.keys(a.params), ...Object.keys(b.params)]);
  for (const pk of [...pkeys].sort()) {
    const merged = mergeLwwEntry(a.params[pk], b.params[pk]);
    if (merged) {
      params[pk] = [normalizeParamDef(merged[0]), merged[1]];
    }
  }
  const del = builtin ? null : maxHlc(a.del ?? null, b.del ?? null);
  const out: VaultWireType = {
    key: a.key,
    label,
    params,
    order,
  };
  if (builtin) out.builtin = true;
  if (del) out.del = del;
  return out;
}

export function mergeTypes(
  local: readonly VaultWireType[],
  remote: readonly VaultWireType[],
): VaultWireType[] {
  const byKey = new Map<string, VaultWireType>();
  const add = (t: VaultWireType) => {
    const existing = byKey.get(t.key);
    byKey.set(t.key, existing ? mergeType(existing, t) : cloneWireType(t));
  };
  for (const t of local) add(t);
  for (const t of remote) add(t);
  return [...byKey.keys()].sort().map((k) => cloneWireType(byKey.get(k)!));
}

export function wireTypesEqual(a: VaultWireType, b: VaultWireType): boolean {
  return canonicalJson(cloneWireType(a)) === canonicalJson(cloneWireType(b));
}

// ───────────── 标签/分组定义（VaultWireTag）合并 ─────────────

export function tagContentMaxHlc(tag: VaultWireTag): string | null {
  let max: string | null = tag.id?.[1] ?? null;
  max = maxHlc(max, tag.kind?.[1] ?? null);
  max = maxHlc(max, tag.label?.[1] ?? null);
  max = maxHlc(max, tag.parent?.[1] ?? null);
  max = maxHlc(max, tag.color?.[1] ?? null);
  max = maxHlc(max, tag.sort?.[1] ?? null);
  return max;
}

export function tagMaxHlc(tag: VaultWireTag): string | null {
  return maxHlc(tagContentMaxHlc(tag), tag.del ?? null);
}

export function isTagDeleted(tag: VaultWireTag): boolean {
  if (!tag.del) return false;
  const maxC = tagContentMaxHlc(tag);
  if (!maxC) return true;
  return compareHlc(tag.del, maxC) > 0;
}

export function cloneWireTag(tag: VaultWireTag): VaultWireTag {
  const out: VaultWireTag = {
    name: tag.name,
    id: [tag.id[0], tag.id[1]],
    kind: [tag.kind[0], tag.kind[1]],
    label: [tag.label[0], tag.label[1]],
    parent: [tag.parent[0], tag.parent[1]],
    color: [tag.color[0], tag.color[1]],
    sort: [tag.sort[0], tag.sort[1]],
  };
  if (tag.del) out.del = tag.del;
  return out;
}

/** 合并同 name 的两条标签定义（各字段按 HLC 取新，del 取大） */
export function mergeTag(a: VaultWireTag, b: VaultWireTag): VaultWireTag {
  const del = maxHlc(a.del ?? null, b.del ?? null);
  const out: VaultWireTag = {
    name: a.name,
    id: mergeLwwEntry(a.id, b.id)!,
    kind: mergeLwwEntry(a.kind, b.kind)!,
    label: mergeLwwEntry(a.label, b.label)!,
    parent: mergeLwwEntry(a.parent, b.parent)!,
    color: mergeLwwEntry(a.color, b.color)!,
    sort: mergeLwwEntry(a.sort, b.sort)!,
  };
  if (del) out.del = del;
  return out;
}

export function mergeTags(
  local: readonly VaultWireTag[],
  remote: readonly VaultWireTag[],
): VaultWireTag[] {
  const byName = new Map<string, VaultWireTag>();
  const add = (t: VaultWireTag) => {
    const existing = byName.get(t.name);
    byName.set(t.name, existing ? mergeTag(existing, t) : cloneWireTag(t));
  };
  for (const t of local) add(t);
  for (const t of remote) add(t);
  return [...byName.keys()].sort().map((k) => cloneWireTag(byName.get(k)!));
}

export function wireTagsEqual(a: VaultWireTag, b: VaultWireTag): boolean {
  return canonicalJson(cloneWireTag(a)) === canonicalJson(cloneWireTag(b));
}
