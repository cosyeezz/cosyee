// 仅宿主使用。kit/catalog 只含静态元数据，工具的实际 handler 由 HostServices 持有。
import {
  canonicalCosyeeToolName, engineTools, isFixedBuiltinTool, isHostBlockedTool, isLockedTool, isMainEngineId,
  type EngineToolInfo, type ToolPolicy,
} from '@cosyee/shared';
import type { CapabilityToolSpec, DriverInventory, ResourceRequest } from '../contract.js';
import { adapterPolicy } from '../adapters/declarations.js';
import { buildToolCatalog, hostBridgeTools, staticEngineTools } from '../kit/catalog.js';
import { ORGANIZE_NOTE_TOOL, RECORD_NOTE_TOOL } from '../../notes/prompts.js';
import { SEARCH_TOOL_SPEC } from '../../toolResults/recall.js';
import { agentTools } from '../../delegate/mcp.js';
import { agentToolInScope, retiredTool, toolAllowed, toolCategory } from './tools.js';

const string = { type: 'string', minLength: 1 };
const boolean = { type: 'boolean' };
const schema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object', properties, ...(required.length && { required }),
});

// 与 delegate/mcp 的调用参数一致。动态角色描述、覆盖和 Vault 定义由宿主注入。
const schemas: Record<string, Record<string, unknown>> = {
  Skill: schema({ skill: string, args: { type: 'string' } }, ['skill']),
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
  request_compaction: { type: 'object', properties: {}, additionalProperties: false },
  record_decision: RECORD_NOTE_TOOL.inputSchema,
  organize_decision: ORGANIZE_NOTE_TOOL.inputSchema,
  tool_result_search: SEARCH_TOOL_SPEC.inputSchema,
  ...Object.fromEntries(agentTools([]).map(t => [t.name, t.inputSchema])),
};

function legacyEngine(type: string) {
  return isMainEngineId(type) ? type : undefined;
}

export function defaultCosyeeTools(r: ResourceRequest): CapabilityToolSpec[] {
  // 按属性决定是否带宿主自带工具。Claude 已有原生 Skill 和提问工具，Agy 自带提问。
  if (!r.spec.policy.hostTools) return [];
  const engine = legacyEngine(r.type) ?? 'pi';
  const tools = hostBridgeTools(engine, { vaultEnabled: false })
    .filter(id => agentToolInScope(r.spec, id) && (engineTools(r.type).route !== 'sdk' || id.startsWith('mcp__')));
  const meta = buildToolCatalog({ engine, tools });
  return tools.map(id => {
    const name = id.replace(/^mcp__cosyee__/, '');
    const note = [RECORD_NOTE_TOOL, ORGANIZE_NOTE_TOOL].find(tool => tool.name === name);
    return { name, category: toolCategory(id), description: note?.description ?? meta[id]?.description ?? name, inputSchema: structuredClone(schemas[name]) };
  });
}

const claude = [
  'Read', 'Glob', 'Grep', 'Bash', 'PowerShell', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'WebSearch',
  'Agent', 'ToolSearch', 'Skill', 'AskUserQuestion', 'Monitor', 'TaskStop',
  'TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList', 'TaskOutput', 'TodoWrite',
];

function staticTools(type: string) {
  const engine = legacyEngine(type);
  if (!engine) return [];
  const tools = engineTools(engine).route === 'sdk' ? claude : staticEngineTools(engine);
  const candidates = adapterPolicy(engine)?.catalog?.candidates;
  if (candidates) tools.push(...candidates);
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
  type: string, policy: ToolPolicy, bridge: readonly CapabilityToolSpec[], seen: DriverInventory | null,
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
  return [...tools.values()].filter(tool => !retiredTool(tool.id)).map(tool => {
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
