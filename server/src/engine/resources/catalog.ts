// 仅宿主使用。kit/catalog 只含静态元数据，工具的实际 handler 由 HostServices 持有。
import {
  canonicalCosyeeToolName, isFixedBuiltinTool, isHostBlockedTool, isLockedTool, isMainEngineId,
  type EngineToolInfo, type ToolPolicy,
} from '@cosyee/shared';
import type { CosyeeToolSpec, DriverInventory, ResourceRequest } from '../contract.js';
import { buildSessionSpec } from '../spec.js';
import { buildToolCatalog, hostBridgeTools, staticEngineTools } from '../kit/catalog.js';
import { SEARCH_TOOL_SPEC } from '../../toolResults/recall.js';
import { toolAllowed, toolCategory } from './tools.js';

const string = { type: 'string', minLength: 1 };
const boolean = { type: 'boolean' };
const mode = { type: 'string', enum: ['steer', 'queue'] };
const schema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object', properties, ...(required.length && { required }),
});

// 与 delegate/mcp 的调用参数一致。动态角色描述、覆盖和 Vault 定义由宿主注入。
const schemas: Record<string, Record<string, unknown>> = {
  Skill: schema({ skill: string, args: { type: 'string' } }, ['skill']),
  EnterPlanMode: schema({}),
  ExitPlanMode: schema({ plan: string, planFilePath: string }, ['plan']),
  AskUserQuestion: schema({
    questions: {
      type: 'array', minItems: 1, maxItems: 4,
      items: schema({
        question: string, header: string, multiSelect: boolean,
        options: {
          type: 'array', minItems: 2, maxItems: 4,
          items: schema({ label: string, description: string, preview: string }, ['label', 'description']),
        },
      }, ['question', 'header', 'options', 'multiSelect']),
    },
  }, ['questions']),
  delegate: schema({
    description: string, prompt: string, agent: string, account_id: string, conversation_id: string,
    run_in_background: boolean, cwd: string, skills: { type: 'array', items: string }, no_auto_skills: boolean,
  }, ['description', 'prompt']),
  delegate_send: schema({ conversation_id: string, message: string, mode }, ['conversation_id', 'message']),
  delegate_stop: schema({ conversation_id: string }, ['conversation_id']),
  delegate_result: schema({ result_id: string, offset: { type: 'number' } }, ['result_id']),
  delegate_agents: schema({ query: string }),
  request_compaction: schema({ focus: string }, ['focus']),
  record_decision: schema({ text: string, all: { type: 'string' } }),
  confirm_intent: schema({ understanding: string }, ['understanding']),
  tool_result_search: SEARCH_TOOL_SPEC.inputSchema,
  session_send: schema({ session_id: string, machine: string, cwd: string, message: string, mode }, ['message']),
};

function legacyEngine(type: string) {
  return isMainEngineId(type) ? type : undefined;
}

export function defaultCosyeeTools(r: ResourceRequest): CosyeeToolSpec[] {
  // 按属性决定是否带宿主自带工具。Claude 已有原生 Skill、提问和计划工具，Agy 自带提问。
  const spec = r.spec ?? buildSessionSpec({
    engine: r.type,
    mode: r.kind,
    sessionId: r.sessionId ?? '',
    cwd: r.cwd,
    account: { type: r.type, machine: 'local', accountId: r.accountId },
    ephemeral: r.ephemeral,
    unattended: r.unattended,
    toolPolicy: r.policy?.tools,
    tuning: r.policy?.tuning,
  });
  if (!spec.policy.hostTools) return [];
  const engine = legacyEngine(r.type) ?? 'pi';
  const tools = hostBridgeTools(engine, { vaultEnabled: false })
    .filter(id => r.type !== 'claude' || id.startsWith('mcp__'));
  const meta = buildToolCatalog({ engine, tools });
  return tools.map(id => {
    const name = id.replace(/^mcp__cosyee__/, '');
    return { name, category: toolCategory(id), description: meta[id]?.description ?? name, inputSchema: structuredClone(schemas[name]) };
  });
}

const claude = [
  'Read', 'Glob', 'Grep', 'Bash', 'PowerShell', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'WebSearch',
  'Agent', 'ToolSearch', 'Skill', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', 'Monitor', 'TaskStop',
  'TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList', 'TaskOutput', 'TodoWrite',
];

function staticTools(type: string) {
  const engine = legacyEngine(type);
  if (!engine) return [];
  const tools = engine === 'claude' ? claude : staticEngineTools(engine);
  // ResourceRequest 没有 model，apply_patch 作为候选，实际可见性由 inventory 决定。
  if (engine === 'codex') tools.push('apply_patch');
  const meta = buildToolCatalog({ engine, tools });
  return Object.keys(meta).map(id => ({ id, description: meta[id].description }));
}

export const bridgeId = (name: string) => 'mcp__cosyee__' + name;

function lock(type: string, id: string) {
  if (isHostBlockedTool(id, type)) return '宿主已禁用';
  if (isFixedBuiltinTool(id, type)) return '引擎固定内置';
  if (isLockedTool(id, type)) return '核心工具';
  return undefined;
}

export function toolCatalog(
  type: string, policy: ToolPolicy, bridge: readonly CosyeeToolSpec[], seen: DriverInventory | null,
  removed: ReadonlySet<string>,
): EngineToolInfo[] {
  const tools = new Map<string, Omit<EngineToolInfo, 'enabled'>>();
  const visible = seen ? false : null;
  for (const { id, description } of staticTools(type)) {
    tools.set(id, { id, name: id, description, category: toolCategory(id), source: 'builtin', visible });
  }
  for (const { name, description, category } of bridge) {
    const id = bridgeId(name);
    tools.set(id, { id, name, description, category, source: 'cosyee', server: 'cosyee', visible });
  }
  for (const tool of seen?.tools ?? []) {
    const id = tool.source === 'cosyee'
      ? bridgeId(canonicalCosyeeToolName(tool.id).replace(/^mcp__cosyee__/, '')) : tool.id;
    const old = tools.get(id);
    const category = tool.category === 'other' ? old?.category ?? toolCategory(id) : tool.category;
    tools.set(id, { ...old, ...tool, id, category });
  }
  const available = new Set(bridge.map(t => bridgeId(t.name)));
  return [...tools.values()].map(tool => {
    const locked = tool.locked ?? lock(type, tool.id);
    return {
      ...tool, locked,
      enabled: (tool.source !== 'cosyee' || available.has(tool.id))
        && (!tool.server || !removed.has(tool.server))
        && !isHostBlockedTool(tool.id, type)
        && toolAllowed(policy, tool.id, tool.category, locked !== undefined),
    };
  });
}
