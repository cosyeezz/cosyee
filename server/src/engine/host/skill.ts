import type { ResourceRequest, ResourceResolver } from '../contract.js';
import type { ToolHandler } from './tools.js';

export interface SkillHandlerDeps {
  resolver: Pick<ResourceResolver, 'skillContent'>;
  requestFor(sessionId: string): ResourceRequest | Promise<ResourceRequest>;
}

const MISSING = '技能不存在或未启用';

/** 非 Claude 引擎的 Skill 宿主处理器：只经 resolver 读取 on 状态的技能，不附加 args。 */
export function createSkillHandler(deps: SkillHandlerDeps): ToolHandler {
  return async (call) => {
    const skill = call.args?.skill;
    if (typeof skill !== 'string' || skill.trim() === '') throw new Error(MISSING);
    const request = await deps.requestFor(call.sessionId);
    const hit = await deps.resolver.skillContent?.(request, skill, 'model');
    if (!hit) throw new Error(MISSING);
    const dir = hit.dir.replaceAll('\\', '/');
    return { content: [{ type: 'text', text: 'Base directory for this skill: ' + dir + '\n\n' + hit.body }] };
  };
}
