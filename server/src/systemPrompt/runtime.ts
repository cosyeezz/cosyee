import { guidanceTemplate } from '../delegate/texts.js';
import { readGlobalInjection } from '../hello/global.js';
import { assembleMainPrompt, enabledDelegateCoreAgents, type MainPromptOptions, type SkillScope } from './assemble.js';

/** 桥接引擎只看本引擎的有效禁用列表，不套用 Claude 的 native 回退规则。 */
export function bridgePromptParts(opts: SkillScope & Pick<MainPromptOptions, 'peer' | 'caveman'> & {
  engine: 'agy' | 'pi' | 'codex';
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
    ...scope, engine, delegate, intentTools: true,
    planMode: engine === 'agy' ? permissionMode === 'plan' : !disabledTools.includes('EnterPlanMode'),
    global: readGlobalInjection('main'), report: '',
  });
}
