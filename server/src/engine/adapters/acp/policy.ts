import { canonicalCosyeeToolName, isLockedTool, type ToolCategory, type ToolPolicy } from '@cosyee/shared';
import { toolAllowed, toolCategory, type EffectiveToolPolicy } from '../../resources/tools.js';

const BRIDGE_KIT_BARE = new Set(['Skill', 'EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion']);

/** ResolvedResources 已是最终策略；仅在 DriverStart.unattended 为真且上游未带标记时补 unattended。 */
export function effectivePolicy(policy: ToolPolicy, unattended: boolean): EffectiveToolPolicy {
  const current = policy as EffectiveToolPolicy;
  return unattended && !current.unattended ? { ...current, unattended: true } : current;
}

/** 按引擎类型套用共享锁定表与工具策略：only → unattended → locked → disable/disableCategories。 */
export function policyAllowed(engine: string, policy: EffectiveToolPolicy, id: string, category: ToolCategory = toolCategory(id)) {
  return toolAllowed(policy, id, category, isLockedTool(id, engine));
}

/** 是否指向 MCP 或宿主桥工具（含 Cosyee 前缀别名与桥裸名）；原生禁用配置不处理这些 id。 */
export function bridgeTool(id: string) {
  const canonical = canonicalCosyeeToolName(id);
  return canonical.startsWith('mcp__') || BRIDGE_KIT_BARE.has(canonical);
}
