// Skill 按来源分组与组内排序（右侧栏 ContextPanel 与自我优化 Skill 页共用）：
// 内置（cosyee: 前缀）→ 每个插件一组（组名 = 插件前缀）→ 项目（projectSettings）→ 自装（userSettings）。
// 组内按模式顺序：开（on）→ 手动（user-invocable-only）→ 关（off），同模式按名称排序。
import { isCosyeeSkill, type SkillMode } from '@cosyee/shared';

export interface SkillGroupInfo {
  key: string;
  label: string;
  order: number;
  isPlugin: boolean;
}

export interface GroupedSkills<T> {
  key: string;
  label: string;
  isPlugin: boolean;
  items: T[];
}

const MODE_ORDER: Record<SkillMode, number> = {
  on: 0,
  'user-invocable-only': 1,
  off: 2,
};

export function skillModeOrder(mode: SkillMode | null | undefined): number {
  return mode ? MODE_ORDER[mode] : 3;
}

export function skillGroupOf(item: { name: string; source?: string | null; kind?: 'builtin' | 'user' }): SkillGroupInfo {
  if (isCosyeeSkill(item.name) || item.kind === 'builtin') {
    return { key: 'builtin', label: '内置', order: 0, isPlugin: false };
  }
  const idx = item.name.indexOf(':');
  if (idx > 0) {
    const prefix = item.name.slice(0, idx);
    return { key: `plugin:${prefix}`, label: prefix, order: 1, isPlugin: true };
  }
  if (item.source === 'projectSettings') {
    return { key: 'project', label: '项目', order: 2, isPlugin: false };
  }
  return { key: 'own', label: '自装', order: 3, isPlugin: false };
}

export function skillShortName(name: string): string {
  const idx = name.indexOf(':');
  return idx > 0 ? name.slice(idx + 1) : name;
}

export function groupSkillsBySource<T extends { name: string; source?: string | null; kind?: 'builtin' | 'user'; mode?: SkillMode | null }>(
  items: readonly T[],
): GroupedSkills<T>[] {
  const map = new Map<string, { info: SkillGroupInfo; items: T[] }>();
  for (const item of items) {
    const info = skillGroupOf(item);
    let bucket = map.get(info.key);
    if (!bucket) {
      bucket = { info, items: [] };
      map.set(info.key, bucket);
    }
    bucket.items.push(item);
  }
  const groups = [...map.values()].sort(
    (a, b) => a.info.order - b.info.order || a.info.label.localeCompare(b.info.label),
  );
  return groups.map((g) => ({
    key: g.info.key,
    label: g.info.label,
    isPlugin: g.info.isPlugin,
    items: [...g.items].sort(
      (a, b) => skillModeOrder(a.mode) - skillModeOrder(b.mode) || a.name.localeCompare(b.name),
    ),
  }));
}
