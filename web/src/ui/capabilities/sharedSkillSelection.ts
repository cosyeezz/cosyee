import type { ContextSkill, SharedSkillSelection, SkillMode } from '@cosyee/shared';

export function sharedSkillSelection(
  session: string | null,
  viewId: string | undefined,
  skills: readonly ContextSkill[] | undefined,
  modes: Record<string, SkillMode>,
  remote: boolean,
): SharedSkillSelection | undefined {
  if (remote || !session || session !== viewId || !skills?.length) return undefined;
  const targets: Record<string, string> = Object.create(null);
  const seen = new Set<string>();
  for (const { name, skillPolicy } of skills) {
    if (!Object.hasOwn(modes, name) || modes[name] !== 'on') continue;
    // 同名项不能靠遍历顺序决定选中了哪份文档。
    if (seen.has(name)) {
      delete targets[name];
      continue;
    }
    seen.add(name);
    const version = skillPolicy?.selection;
    if (skillPolicy?.block === 'collision' || typeof version !== 'string' || !/^[0-9a-f]{64}$/i.test(version)) continue;
    targets[name] = version;
  }
  return Object.keys(targets).length ? { session, targets } : undefined;
}
