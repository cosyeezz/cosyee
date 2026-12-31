import { agentSchemas } from '../delegate/agentSchemas.js';
import { AGENT_HOST_TOOL_NAMES, agentRegistration } from '../engine/shared/agentToolNames.js';
import { PromptService, type PromptContext, type PromptUnit } from './service.js';

export type DelegateTools = PromptContext['tools'];

/** 只采用本引擎登记且经过宿主最终过滤的名称。 */
export function delegateTools(engine: string, allowed: (name: string) => boolean): DelegateTools {
  return Object.fromEntries(AGENT_HOST_TOOL_NAMES.flatMap(name => {
    const registered = agentRegistration(engine, name);
    return registered && allowed(name) ? [[name, registered]] : [];
  }));
}

const templateToken = new RegExp(`\\{\\{ROUTING\\}\\}|\\b(?:mcp__cosyee__|mcp_cosyee_)?(${AGENT_HOST_TOOL_NAMES.join('|')})\\b`, 'g');
const base = { at: 'system', audience: 'main', event: 'delegate-guidance' } as const;

function register() {
  const entries: PromptUnit['entries'] = [
    ...AGENT_HOST_TOOL_NAMES.map((name, order) => ({ ...base, key: name.toLowerCase(), order,
      text: `{{tool:${name}}}`, vars: { [`tool:${name}`]: 'string' as const },
      optional: name !== 'AgentStart' && name !== 'AgentList' })),
    { ...base, key: 'list', order: 10, text: '- 用 {{tool:AgentList}} 查角色和资源，不查进度。任务自包含，不共享主会话历史。跨机使用目标工作区。{{fact:paths}}',
      vars: { 'tool:AgentList': 'string', 'fact:paths': 'string' } },
    { ...base, key: 'receipt', order: 20, text: '- 受理不等于完成。' },
    { ...base, key: 'cancel', order: 30, optional: true, text: '{{tool:AgentCancel}} 请求取消不等于已停止，不回滚已发生的操作',
      vars: { 'tool:AgentCancel': 'string' } },
    { ...base, key: 'result', order: 40, optional: true,
      text: '- 收到终态通知后用 result_id 调 {{tool:AgentResult}}，按返回的 offset 续读。读完仍须验收；不因切换上下文重复派工。',
      vars: { 'tool:AgentResult': 'string' } },
  ];
  const schemas = Object.fromEntries(agentSchemas([]).map(t => [t.name, Object.keys(t.inputSchema.properties ?? {})]));
  return new PromptService([{ format: 1, id: 'guidance', version: 1, entries }], schemas);
}

let service: PromptService | undefined;
export function delegateGuidance(main: string, enabled: ReadonlyMap<string, string>, paths: string,
  tools: DelegateTools = Object.fromEntries(AGENT_HOST_TOOL_NAMES.map(name => [name, name]))): string {
  const result = (service ??= register()).compose({ ...base, mode: 'standard', roles: [...enabled.keys()], tools,
    facts: { 'fact:paths': paths } });
  if (result.blocked) return '';
  const parts = new Map(result.parts.map(p => [p.id, p.text]));
  const get = (key: string) => parts.get('guidance/' + key.toLowerCase());
  const routing = Array.from(enabled, ([name, facts]) => `${name}: ${facts.replace(/[，,；;。.]+$/, '')}。`).join('');
  // 只解释模板中的工具引用，不能再扫描角色事实或物理名。
  const lines = main.split('\n').flatMap(line => {
    let missing = false;
    const text = line.replace(templateToken, (_, name?: string) => {
      if (!name) return routing;
      const mapped = get(name);
      if (!mapped) missing = true;
      return mapped ?? '';
    });
    if (!missing) return [text];
    // 不猜测用户自由文案的分句；缺少工具的整行不推荐。
    return [];
  });
  const follow = get('AgentAppend') ? '按 session_id 接续原代理，纠偏绑定 task_id' : '';
  const actions = [follow, get('cancel')].filter(Boolean).join('；');
  const receipt = get('receipt')! + (actions ? actions + '。' : '');
  return [lines.join('\n').trim(), get('list'), receipt, get('result')].filter(Boolean).join('\n');
}
