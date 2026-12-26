import { isLockedTool, type ToolCategory, type ToolPolicy } from '@cosyee/shared';
import { toolAllowed, toolCategory } from '../../resources/tools.js';

export function policyAllowed(engine: string, policy: ToolPolicy, id: string, category: ToolCategory = toolCategory(id)) {
  return toolAllowed(policy, id, category, isLockedTool(id, engine));
}
