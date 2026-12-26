// 技能模式唯一规则：管理页目录、能力会话与运行时资源解析共用同一份判定逻辑。
import { BUILTIN_SKILLS, isCosyeeSkill, skillBase, type SkillMode } from '@cosyee/shared';

/** 官方的 agent-browser skill：内置 cosyee:browser 关掉时仍默认关掉（用户显式设置时以用户为准） */
export const OFFICIAL_BROWSER_SKILL = 'agent-browser';

/** 默认仅手动的内置 skill：模型不可见，只能通过显式触发使用 */
export const BUILTIN_MANUAL_SKILLS = [
  'cosyee:2fa',
  'cosyee:delegate-probe',
  'cosyee:builtin-skill-creator',
  'cosyee:engine-onboarding',
] as const;

const BUILTIN_MANUAL_SET: ReadonlySet<string> = new Set(BUILTIN_MANUAL_SKILLS);

/** 内置 skill 已整合的外部 skill 短名：内置非 off 时同类外部 skill 强制关闭 */
export const BUILTIN_OVERLAP_SKILLS: Readonly<Record<string, readonly string[]>> = {
  'cosyee:offices': ['docx', 'pdf', 'pptx', 'xlsx', 'markitdown', 'mineru'],
  'cosyee:toolkit': ['find-docs', 'context7', 'tailscale-direct', 'android-mirror'],
  'cosyee:browser': ['agent-browser'],
  'cosyee:ui-design': ['interaction-motion', 'impeccable', 'frontend-design'],
  'cosyee:evolve': ['skill-creator'],
};

export const CLOUD_SYNC_PREFIX = 'anthropic-skills:';

/** 云端同步、在本应用 CLI 会话里不可用的 skill 短名 */
export const UNUSABLE_CLOUD_SKILLS: ReadonlySet<string> = new Set([
  'built-in-browser',
  'chrome-browser',
  'computer-use',
  'import-memory',
  'docs',
  'google-workspace',
  'morning',
  'setup-writing-style',
  'artifact-emulator',
]);

export const UNUSABLE_CLOUD_SKILL_NAMES: readonly string[] = [...UNUSABLE_CLOUD_SKILLS].map(
  (n) => `${CLOUD_SYNC_PREFIX}${n}`,
);

/** CLI 自带、在本应用不可用的 skill 裸名（磁盘无同名自建 skill 时强制关闭） */
export const UNUSABLE_BUNDLED_SKILLS: ReadonlySet<string> = new Set(['claude-approvals']);

export type SkillOriginKind = 'builtin' | 'shared' | 'external';

export interface SkillOverrideSources {
  /** 会话/请求级覆盖（优先级最高，如 r.policy.skills） */
  policyOverrides?: Readonly<Record<string, SkillMode>>;
  /** 默认覆盖（优先级次之） */
  defaultOverrides?: Readonly<Record<string, SkillMode>>;
  /** 用户持久化覆盖（优先级最低） */
  userOverrides?: Readonly<Record<string, SkillMode>>;
  /** 临时纯文本会话（非 policyOverrides 一律为 off） */
  ephemeral?: boolean;
}

export interface SkillModeInput extends SkillOverrideSources {
  name: string;
  origin: SkillOriginKind;
  /** 预先算好的重叠隐藏短名集合；缺省时按当前覆盖源计算 */
  overlapHidden?: ReadonlySet<string>;
  /** 磁盘是否存在同名技能（用于区分无磁盘对应的不可用裸名） */
  onDisk?: boolean;
}

function lookupOverride(
  settings: Readonly<Record<string, SkillMode>> | undefined,
  id: string,
): SkillMode | undefined {
  if (!settings) return undefined;
  if (Object.hasOwn(settings, id)) return settings[id];
  if (isCosyeeSkill(id)) return undefined;
  const base = skillBase(id);
  if (Object.hasOwn(settings, base)) return settings[base];
  return undefined;
}

/** 按优先级查找某技能的显式覆盖值（policy > ephemeral/defaults > user） */
export function configuredSkillMode(id: string, sources: SkillOverrideSources = {}): SkillMode | undefined {
  return (
    lookupOverride(sources.policyOverrides, id) ??
    (sources.ephemeral
      ? 'off'
      : lookupOverride(sources.defaultOverrides, id) ?? lookupOverride(sources.userOverrides, id))
  );
}

/** 计算当前开着（非 off）的内置 skill 所整合的外部 skill 短名集合 */
export function activeOverlapBases(sources: SkillOverrideSources = {}): Set<string> {
  const hidden = new Set<string>();
  for (const [builtin, names] of Object.entries(BUILTIN_OVERLAP_SKILLS)) {
    const mode = configuredSkillMode(builtin, sources);
    if (mode !== 'off') {
      for (const name of names) hidden.add(name);
    }
  }
  return hidden;
}

/** 判断外部 skill 是否属于当前应用不可用的云端/自带名单（同名磁盘自建 skill 除外） */
export function isUnusableSkill(name: string, onDisk = false): boolean {
  if (isCosyeeSkill(name)) return false;
  if (name.startsWith(CLOUD_SYNC_PREFIX)) {
    return UNUSABLE_CLOUD_SKILLS.has(name.slice(CLOUD_SYNC_PREFIX.length));
  }
  return !name.includes(':') && !onDisk && (UNUSABLE_CLOUD_SKILLS.has(name) || UNUSABLE_BUNDLED_SKILLS.has(name));
}

/** 判断外部 skill 是否必须强制关闭（不可用名单，或被当前开启的内置 skill 整合接管） */
export function isForcedOffSkill(input: {
  name: string;
  overlapHidden: ReadonlySet<string>;
  onDisk?: boolean;
}): boolean {
  const { name, overlapHidden, onDisk = false } = input;
  if (isCosyeeSkill(name)) return false;
  return overlapHidden.has(skillBase(name)) || isUnusableSkill(name, onDisk);
}

/** 解析单个技能的有效模式（与真实启动口径一致） */
export function resolveSkillMode(input: SkillModeInput): SkillMode {
  const { name, origin, onDisk = true } = input;
  const configured = configuredSkillMode(name, input);

  if (origin === 'builtin') {
    if (configured !== undefined) return configured;
    if (BUILTIN_MANUAL_SET.has(name)) return 'user-invocable-only';
    return BUILTIN_SKILLS.includes(name) ? 'on' : 'off';
  }

  const base = skillBase(name);
  const hidden = input.overlapHidden ?? activeOverlapBases(input);
  if (isForcedOffSkill({ name, overlapHidden: hidden, onDisk })) {
    return 'off';
  }

  if (base === OFFICIAL_BROWSER_SKILL) {
    return configured ?? 'off';
  }

  return configured ?? 'user-invocable-only';
}
