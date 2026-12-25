import type { EngineId } from '../engine/types.js';
import { guidanceTemplate } from '../delegate/texts.js';
import { readGlobalInjection } from '../hello/global.js';
import { assembleMainPrompt, enabledDelegateCoreAgents, type MainPromptOptions, type SkillScope } from './assemble.js';

/** 桥接引擎按本引擎的有效禁用列表拼装，委派段仅在 delegate 工具启用时加入。 */
export function bridgePromptParts(opts: SkillScope & Pick<MainPromptOptions, 'peer' | 'caveman' | 'notesPrompt'> & Partial<Pick<MainPromptOptions, 'report'>> & {
  engine: Exclude<EngineId, 'claude'>;
  disabledTools: readonly string[];
  disabledAgents: readonly string[];
  permissionMode?: string;
}) {
  const { engine, disabledTools, disabledAgents, permissionMode, ...scope } = opts;
  const delegate = disabledTools.includes('mcp__cosyee__delegate') ? null : {
    enabled: enabledDelegateCoreAgents(disabledAgents),
    template: guidanceTemplate(),
  };
  return assembleMainPrompt({
    report: '', ...scope, engine, delegate, intentTools: true,
    planMode: engine === 'agy' ? permissionMode === 'plan' : !disabledTools.includes('EnterPlanMode'),
    global: readGlobalInjection('main'),
  });
}
