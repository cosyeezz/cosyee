// 通用加密存储 vault 纯函数合并（CRDT）：字段 LWW、墓碑/复活、自然键去重、计数器每设备取大
// 满足交换律、结合律和幂等，确保乱序/重复投递与远端回退后各端收敛到同一状态。
import type { VaultCategory } from './categories.js';
import { compareHlc, maxHlc } from './hlc.js';

/** 单个字段的 LWW 值：[值, hlc] */
export type FieldEntry = [unknown, string];

/** 远端传输与合并用的记录结构（不含本机字段 l 与本地 rev） */
export interface VaultWireRecord {
  id: string;
  f: Record<string, FieldEntry>;
  c?: Record<string, Record<string, number>>;
  del?: string | null;
  mergedInto?: string | null;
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

/** 取记录内所有字段的最大 HLC；无字段返回 null */
export function maxFieldHlc(rec: Pick<VaultWireRecord, 'f'>): string | null {
  let max: string | null = null;
  for (const entry of Object.values(rec.f)) {
    if (entry && typeof entry[1] === 'string') {
      max = maxHlc(max, entry[1]);
    }
  }
  return max;
}

/** 取记录内所有字段与墓碑的最大 HLC */
export function recordMaxHlc(rec: Pick<VaultWireRecord, 'f' | 'del'>): string | null {
  return maxHlc(maxFieldHlc(rec), rec.del ?? null);
}

/** 判断记录当前是否处于已删除状态：del 存在且严格大于所有字段 HLC（或无字段时 del 非空） */
export function isRecordDeleted(rec: Pick<VaultWireRecord, 'f' | 'del'>): boolean {
  if (!rec.del) return false;
  const maxF = maxFieldHlc(rec);
  if (!maxF) return true;
  return compareHlc(rec.del, maxF) > 0;
}

/** 提取记录的明文字段键值表 */
export function extractFields(rec: Pick<VaultWireRecord, 'f'>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, entry] of Object.entries(rec.f)) {
    out[k] = entry[0];
  }
  return out;
}

/** 计算指定计数字段的总和 */
export function sumCounter(c: Record<string, Record<string, number>> | undefined, field: string): number {
  const bucket = c?.[field];
  if (!bucket) return 0;
  let total = 0;
  for (const v of Object.values(bucket)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) total += v;
  }
  return total;
}

/** 深拷贝单条记录（规范化空 c / null 字段） */
export function cloneWireRecord(rec: VaultWireRecord): VaultWireRecord {
  const f: Record<string, FieldEntry> = {};
  for (const k of Object.keys(rec.f).sort()) {
    const entry = rec.f[k];
    if (!entry) continue;
    f[k] = [structuredClone(entry[0]), entry[1]];
  }
  let c: Record<string, Record<string, number>> | undefined;
  if (rec.c) {
    const cOut: Record<string, Record<string, number>> = {};
    for (const field of Object.keys(rec.c).sort()) {
      const devs = rec.c[field];
      if (!devs) continue;
      const dOut: Record<string, number> = {};
      let hasAny = false;
      for (const dev of Object.keys(devs).sort()) {
        const n = devs[dev];
        if (typeof n === 'number' && Number.isFinite(n) && n > 0) {
          dOut[dev] = n;
          hasAny = true;
        }
      }
      if (hasAny) cOut[field] = dOut;
    }
    if (Object.keys(cOut).length > 0) c = cOut;
  }
  const out: VaultWireRecord = { id: rec.id, f };
  if (c) out.c = c;
  if (rec.del) out.del = rec.del;
  if (rec.mergedInto) out.mergedInto = rec.mergedInto;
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

/** 合并两份字段表：同一字段取 HLC 较大者；HLC 相同时按 canonicalJson 字典序较大者裁决 */
export function mergeFields(
  a: Record<string, FieldEntry>,
  b: Record<string, FieldEntry>,
): Record<string, FieldEntry> {
  const keys = new Set<string>([...Object.keys(a), ...Object.keys(b)]);
  const out: Record<string, FieldEntry> = {};
  for (const k of [...keys].sort()) {
    const ea = a[k];
    const eb = b[k];
    if (!ea) {
      out[k] = [structuredClone(eb![0]), eb![1]];
    } else if (!eb) {
      out[k] = [structuredClone(ea[0]), ea[1]];
    } else {
      const cmp = compareHlc(ea[1], eb[1]);
      if (cmp > 0) {
        out[k] = [structuredClone(ea[0]), ea[1]];
      } else if (cmp < 0) {
        out[k] = [structuredClone(eb[0]), eb[1]];
      } else {
        const winner = canonicalJson(ea[0]) >= canonicalJson(eb[0]) ? ea : eb;
        out[k] = [structuredClone(winner[0]), winner[1]];
      }
    }
  }
  return out;
}

/** 合并同 id 的两条记录（纯函数，满足交换律、结合律、幂等） */
export function mergeRecord(a: VaultWireRecord, b: VaultWireRecord): VaultWireRecord {
  const f = mergeFields(a.f, b.f);
  const c = mergeCounters(a.c, b.c);
  const del = maxHlc(a.del ?? null, b.del ?? null);
  let mergedInto: string | null = null;
  if (a.mergedInto && b.mergedInto) {
    mergedInto = a.mergedInto <= b.mergedInto ? a.mergedInto : b.mergedInto;
  } else {
    mergedInto = a.mergedInto ?? b.mergedInto ?? null;
  }
  const out: VaultWireRecord = { id: a.id, f };
  if (c) out.c = c;
  if (del) out.del = del;
  if (mergedInto) out.mergedInto = mergedInto;
  return out;
}

/** 判断两条 wire 记录是否完全等价 */
export function wireRecordsEqual(a: VaultWireRecord, b: VaultWireRecord): boolean {
  return canonicalJson(cloneWireRecord(a)) === canonicalJson(cloneWireRecord(b));
}

const FALLBACK_MERGE_DEL = '0000000000000-0000-merge';

/**
 * 合并同一类别下两份记录集合，并执行自然键去重：
 * 1. 按 id 合并同 id 记录；
 * 2. 将已标记 mergedInto 的记录解析到最终根目标（若有字段残留则一并合入根目标）；
 * 3. 对未删除且自然键相同的记录，保留 id 字典序较小者作为 canonical，
 *    其余记录的字段和计数器合入 canonical，并打上墓碑、清空字段、记录 mergedInto = canonical.id；
 * 4. 所有指向同一 canonical 的去重墓碑统一将 del 对齐到 max(自身 del, canonical 最大 HLC)，
 *    从而严格保证交换律、结合律与幂等。
 */
export function mergeCategoryRecords(
  local: readonly VaultWireRecord[],
  remote: readonly VaultWireRecord[],
  category?: Pick<VaultCategory, 'naturalKey'>,
): VaultWireRecord[] {
  const byId = new Map<string, VaultWireRecord>();
  const add = (rec: VaultWireRecord) => {
    const existing = byId.get(rec.id);
    byId.set(rec.id, existing ? mergeRecord(existing, rec) : cloneWireRecord(rec));
  };
  for (const r of local) add(r);
  for (const r of remote) add(r);

  // 解析 mergedInto 链（防环）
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

  // 若已有 mergedInto 指向某根记录，先将其残留字段与计数器合入根记录
  for (const rec of byId.values()) {
    if (!rec.mergedInto) continue;
    const rootId = resolveRoot(rec.id);
    if (rootId === rec.id) {
      delete rec.mergedInto;
      continue;
    }
    const root = byId.get(rootId)!;
    root.f = mergeFields(root.f, rec.f);
    const mc = mergeCounters(root.c, rec.c);
    if (mc) root.c = mc;
    else delete root.c;
    rec.mergedInto = rootId;
    rec.f = {};
    delete rec.c;
  }

  // 自然键去重（只针对未删除且非 mergedInto 的活跃记录）
  if (category?.naturalKey) {
    // 迭代直至不动点（合并字段后可能改变某条记录的自然键，按字典序遍历确保确定性）
    let changed = true;
    while (changed) {
      changed = false;
      const groups = new Map<string, VaultWireRecord[]>();
      const ids = [...byId.keys()].sort();
      for (const id of ids) {
        const rec = byId.get(id)!;
        if (rec.mergedInto || isRecordDeleted(rec)) continue;
        const nk = category.naturalKey(extractFields(rec));
        if (!nk) continue;
        let list = groups.get(nk);
        if (!list) {
          list = [];
          groups.set(nk, list);
        }
        list.push(rec);
      }

      for (const list of groups.values()) {
        if (list.length <= 1) continue;
        // list 已按 id 字典序升序排列，list[0] 即为 canonical
        const canonical = list[0]!;
        for (let i = 1; i < list.length; i++) {
          const dup = list[i]!;
          canonical.f = mergeFields(canonical.f, dup.f);
          const mc = mergeCounters(canonical.c, dup.c);
          if (mc) canonical.c = mc;
          else delete canonical.c;
          dup.mergedInto = canonical.id;
          dup.del = maxHlc(dup.del ?? null, recordMaxHlc(dup)) ?? FALLBACK_MERGE_DEL;
          dup.f = {};
          delete dup.c;
          changed = true;
        }
      }

      if (changed) {
        // 压缩所有 mergedInto 链到最新根
        for (const rec of byId.values()) {
          if (!rec.mergedInto) continue;
          const rootId = resolveRoot(rec.id);
          if (rootId !== rec.id) {
            rec.mergedInto = rootId;
          }
        }
      }
    }
  }

  // 统一所有去重墓碑的 del 为 max(自身 del, root 最大 HLC)，保证结合律与交换律
  for (const rec of byId.values()) {
    if (!rec.mergedInto) continue;
    const root = byId.get(rec.mergedInto);
    const rootMax = root ? recordMaxHlc(root) : null;
    rec.del = maxHlc(rec.del ?? null, rootMax) ?? FALLBACK_MERGE_DEL;
    rec.f = {};
    delete rec.c;
  }

  return [...byId.keys()]
    .sort()
    .map((id) => cloneWireRecord(byId.get(id)!));
}
