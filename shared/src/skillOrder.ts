// Skill 列表排序：内置组（cosyee: 前缀）整组在前；每组内按 SKILL_MODES（on → user-invocable-only → off）排序；
// 同状态按去掉插件前缀的短名（skillBase）localeCompare，再按全名 localeCompare。
import { SKILL_MODES, type SkillMode } from './protocol.ts';

/** 插件 skill 名去掉前缀：anthropic-skills:pdf -> pdf */
export const skillBase = (name: string): string => name.slice(name.lastIndexOf(':') + 1);

/** 是否属于内置 skill 组（cosyee: 前缀，含锁定项、2fa 等可调项） */
export const isCosyeeSkill = (name: string): boolean => name.startsWith('cosyee:');

export interface SortableSkill {
  name: string;
  mode: SkillMode;
}

const modeRank = (mode: SkillMode): number => {
  const i = SKILL_MODES.indexOf(mode);
  return i >= 0 ? i : SKILL_MODES.length;
};

/** 服务端与前端共用的 skill 排序比较器 */
export function compareSkills(a: SortableSkill, b: SortableSkill): number {
  const ga = isCosyeeSkill(a.name) ? 0 : 1;
  const gb = isCosyeeSkill(b.name) ? 0 : 1;
  if (ga !== gb) return ga - gb;
  const ma = modeRank(a.mode);
  const mb = modeRank(b.mode);
  if (ma !== mb) return ma - mb;
  return skillBase(a.name).localeCompare(skillBase(b.name)) || a.name.localeCompare(b.name);
}
