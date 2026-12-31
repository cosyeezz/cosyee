// 宿主提供的工具唯一登记表：供引擎层与业务层共同派生权限、桥目录、预览清单与覆盖白名单。
// 本文件仅依赖 @cosyee/shared 类型，不引用任何业务代码；引擎自带的原生工具表不并入此处。
import type { EngineToolPermission } from '@cosyee/shared';
import { AGENT_HOST_TOOL_NAMES } from '../shared/agentToolNames.js';
export { AGENT_HOST_TOOL_NAMES };

export type HostBridgeOptionKey = 'vaultEnabled' | 'sessionSendEnabled';

export interface HostToolEntry {
  /** 裸工具名（不含 mcp__cosyee__ 前缀） */
  readonly name: string;
  /** 归一化后的规范名称（供工具策略、禁用列表、目录索引使用） */
  readonly canonicalName: string;
  /** 宿主读写分类；未设置表示不走 hostedPermission（如 Skill 文档工具） */
  readonly permission?: EngineToolPermission;
  /** true 表示仅主会话可用；false 表示主会话与子代理都可用 */
  readonly mainOnly: boolean;
  /** 是否在 appTools.dispatch 入口对子代理直接返回中文提示拒绝 */
  readonly subagentGuard?: boolean;
  /** 是否属于常驻（eager）桥工具 */
  readonly eager: boolean;
  /** 是否支持通过 delegate/tools.json 覆盖工具说明与 Schema */
  readonly overridable: boolean;
  /** 自我优化提示词目标名（仅 overridable 为 true 时存在） */
  readonly promptTarget?: `tool:${string}`;
  /** 是否属于 delegate 系列工具（用于 delegate/mcp.ts 名单派生） */
  readonly delegateGroup?: boolean;
  /** 在 appResources.ts definitions() 中的排列顺序（未设置则不经 MCP definitions 下发） */
  readonly definitionsOrder?: number;
  /** 在宿主桥目录 HOST_BRIDGE_META 中的来源标记 */
  readonly bridgeSource?: 'mcp:cosyee' | 'hosted';
  /** 在宿主桥目录 HOST_BRIDGE_META 中的中文说明 */
  readonly bridgeDescription?: string;
  /** 在 hostBridgeTools() 中的排列顺序（未设置则不进入 hostBridgeTools） */
  readonly bridgeOrder?: number;
  /** 在 hostBridgeTools() 中排除的引擎 */
  readonly bridgeExcludeEngines?: readonly string[];
  /** 在 hostBridgeTools() 中受哪个开关控制 */
  readonly bridgeOption?: HostBridgeOptionKey;
  /** 在主会话提示词预览 MAIN_TOOL_SPECS 中的排列顺序 */
  readonly previewOrder?: number;
  /** 在主会话提示词预览中的启用条件文案 */
  readonly previewCondition?: string;
}

export const HOST_TOOLS: readonly HostToolEntry[] = [
  {
    name: 'CapabilitySearch',
    canonicalName: 'mcp__cosyee__CapabilitySearch',
    permission: 'read',
    mainOnly: true,
    eager: true,
    overridable: false,
    definitionsOrder: 1,
    bridgeSource: 'mcp:cosyee',
    bridgeDescription: '按需发现可用的工具和技能',
  },
  {
    name: 'Skill',
    canonicalName: 'Skill',
    mainOnly: false,
    eager: true,
    overridable: false,
    bridgeSource: 'hosted',
    bridgeDescription: '加载并调用已启用的技能（Skill）指令',
    bridgeOrder: 1,
  },
  {
    name: 'AskUserQuestion',
    canonicalName: 'AskUserQuestion',
    permission: 'control',
    mainOnly: false,
    eager: true,
    overridable: false,
    bridgeSource: 'hosted',
    bridgeDescription: '向用户展示结构化问答卡片并等待回复',
    bridgeOrder: 4,
    bridgeExcludeEngines: ['agy'],
  },
  ...AGENT_HOST_TOOL_NAMES.map((name, index): HostToolEntry => ({
    name,
    canonicalName: `mcp__cosyee__${name}`,
    permission: name === 'AgentList' || name === 'AgentResult' ? 'read' : 'write',
    mainOnly: true,
    subagentGuard: true,
    eager: true,
    overridable: false,
    delegateGroup: true,
    definitionsOrder: 2 + index,
    bridgeSource: 'mcp:cosyee',
    bridgeDescription: {
      AgentList: '查询可用的代理角色与执行资源',
      AgentStart: '启动独立的代理任务',
      AgentAppend: '向获授权的任务或会话追加消息',
      AgentCancel: '取消代理任务',
      AgentResult: '查询代理任务的状态与结果',
    }[name],
    bridgeOrder: 5 + index,
    previewOrder: 1 + index,
    previewCondition: '委派工具启用时',
  })),
  {
    name: 'request_compaction',
    canonicalName: 'mcp__cosyee__request_compaction',
    permission: 'control',
    mainOnly: true,
    subagentGuard: true,
    eager: true,
    overridable: true,
    promptTarget: 'tool:request_compaction',
    definitionsOrder: 9,
    bridgeSource: 'mcp:cosyee',
    bridgeDescription: '向宿主申请在安全边界压缩当前会话上下文',
    bridgeOrder: 10,
    previewOrder: 6,
  },
  {
    name: 'record_decision',
    canonicalName: 'mcp__cosyee__record_decision',
    permission: 'control',
    mainOnly: true,
    subagentGuard: true,
    eager: true,
    overridable: false,
    definitionsOrder: 8,
    bridgeSource: 'mcp:cosyee',
    bridgeDescription: '记录关键设计决策与里程碑到会话纪要',
    bridgeOrder: 11,
    previewOrder: 9,
  },
  {
    name: 'organize_decision',
    canonicalName: 'mcp__cosyee__organize_decision',
    permission: 'control',
    mainOnly: true,
    subagentGuard: true,
    eager: false,
    overridable: false,
    definitionsOrder: 16,
    bridgeSource: 'mcp:cosyee',
    bridgeDescription: '读取并整理当前会话纪要',
    bridgeOrder: 19,
  },
  {
    name: 'tool_result_search',
    canonicalName: 'mcp__cosyee__tool_result_search',
    permission: 'read',
    mainOnly: false,
    eager: false,
    overridable: false,
    definitionsOrder: 10,
    bridgeSource: 'mcp:cosyee',
    bridgeDescription: '在被截短的工具结果里查找',
    bridgeOrder: 12,
  },
  {
    name: 'vault_save',
    canonicalName: 'mcp__cosyee__vault_save',
    permission: 'write',
    mainOnly: false,
    eager: false,
    overridable: false,
    definitionsOrder: 12,
    bridgeSource: 'mcp:cosyee',
    bridgeDescription: '将敏感凭据或私密信息加密存入隐私库',
    bridgeOrder: 15,
    bridgeOption: 'vaultEnabled',
  },
  {
    name: 'vault_search',
    canonicalName: 'mcp__cosyee__vault_search',
    permission: 'read',
    mainOnly: false,
    eager: false,
    overridable: false,
    definitionsOrder: 13,
    bridgeSource: 'mcp:cosyee',
    bridgeDescription: '按关键词检索隐私库中的条目摘要',
    bridgeOrder: 16,
    bridgeOption: 'vaultEnabled',
  },
  {
    name: 'vault_get',
    canonicalName: 'mcp__cosyee__vault_get',
    permission: 'read',
    mainOnly: false,
    eager: false,
    overridable: false,
    definitionsOrder: 14,
    bridgeSource: 'mcp:cosyee',
    bridgeDescription: '读取隐私库条目的非敏感元数据详情',
    bridgeOrder: 17,
    bridgeOption: 'vaultEnabled',
  },
  {
    name: 'vault_request_secret',
    canonicalName: 'mcp__cosyee__vault_request_secret',
    permission: 'control',
    mainOnly: false,
    eager: false,
    overridable: false,
    definitionsOrder: 15,
    bridgeSource: 'mcp:cosyee',
    bridgeDescription: '经用户授权后提取隐私库中的敏感密钥值',
    bridgeOrder: 18,
    bridgeOption: 'vaultEnabled',
  },
] as const;

const BY_NAME = new Map<string, HostToolEntry>(HOST_TOOLS.map((t) => [t.name, t]));

export function hostToolEntry(name: string): HostToolEntry | undefined {
  return BY_NAME.get(name);
}

/** 只约束已获准定义的说明出口，不从静态表推断可见性。管家有独立绑定，不能套普通会话权限。 */
export function toolPromptPolicy(name: string, scope: 'host' | 'hub') {
  const entry = BY_NAME.get(name);
  if (scope === 'hub') {
    if (!entry?.delegateGroup && !/^hub_[a-zA-Z0-9_]+$/.test(name)) return;
    return { audience: 'main', editable: false } as const;
  }
  if (scope !== 'host' || !entry) return;
  return { audience: entry.mainOnly ? 'main' : 'both', editable: entry.overridable } as const;
}

export function hostToolCanonicalName(name: string): string {
  return BY_NAME.get(name)?.canonicalName ?? `mcp__cosyee__${name}`;
}

/** 允许通过 delegate/tools.json 覆盖说明与 Schema 的工具裸名清单（唯一来源） */
export const OVERRIDABLE_HOST_TOOL_NAMES = HOST_TOOLS.filter((t) => t.overridable).map((t) => t.name) as readonly (
  | 'request_compaction'
)[];

/** 委派系列工具的裸名列表（顺序由登记表决定） */
export const DELEGATE_HOST_TOOL_NAMES: readonly string[] = HOST_TOOLS
  .filter((t) => t.delegateGroup)
  .map((t) => t.name);

/** 委派系列工具的规范名列表 */
export const DELEGATE_HOST_TOOL_CANONICAL_NAMES: readonly string[] = HOST_TOOLS
  .filter((t) => t.delegateGroup)
  .map((t) => t.canonicalName);

/** 非 Claude 引擎下发的宿主套件工具名（Skill / 问答卡） */
export const HOSTED_KIT_TOOL_NAMES: readonly string[] = HOST_TOOLS
  .filter((t) => t.bridgeSource === 'hosted')
  .map((t) => t.name);

/** appResources.ts definitions() 中宿主 MCP 工具的唯一下发顺序 */
export const HOST_DEFINITION_TOOL_NAMES: readonly string[] = HOST_TOOLS
  .filter((t) => t.definitionsOrder !== undefined)
  .sort((a, b) => a.definitionsOrder! - b.definitionsOrder!)
  .map((t) => t.name);

/** 在 appTools.dispatch 入口直接拦截子代理调用的主会话工具名集合 */
export const SUBAGENT_GUARDED_MAIN_TOOLS: ReadonlySet<string> = new Set(
  HOST_TOOLS.filter((t) => t.subagentGuard).map((t) => t.name),
);

/** 主会话提示词预览展示的工具条目（按 previewOrder 排序，与历史顺序逐项一致） */
export const PREVIEW_MAIN_HOST_TOOLS: readonly HostToolEntry[] = HOST_TOOLS
  .filter((t) => t.previewOrder !== undefined)
  .sort((a, b) => a.previewOrder! - b.previewOrder!);

/** 按登记表顺序提取并校验定义映射与登记表完全一致（缺定义或存在未登记孤立定义时抛错） */
export function selectByRegistry<T>(names: readonly string[], defs: ReadonlyMap<string, T>, label: string): T[] {
  const expected = new Set(names);
  for (const key of defs.keys()) {
    if (!expected.has(key)) throw new Error(`${label}: definition "${key}" is not registered in HOST_TOOLS`);
  }
  return names.map((name) => {
    const def = defs.get(name);
    if (def === undefined) throw new Error(`${label}: missing definition for registered tool "${name}"`);
    return def;
  });
}
