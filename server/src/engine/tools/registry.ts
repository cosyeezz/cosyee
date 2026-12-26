// 宿主提供的工具唯一登记表：供引擎层与业务层共同派生权限、桥目录、预览清单与覆盖白名单。
// 本文件仅依赖 @cosyee/shared 类型，不引用任何业务代码；引擎自带的原生工具表不并入此处。
import type { EngineToolPermission } from '@cosyee/shared';

export type HostBridgeOptionKey = 'vaultEnabled' | 'intentEnabled' | 'sessionSendEnabled';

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
  /** 是否属于旧委派/协作工具（用于 appTools.ts 的 legacyAgent 门禁） */
  readonly legacyAgent?: boolean;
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
    name: 'EnterPlanMode',
    canonicalName: 'EnterPlanMode',
    permission: 'control',
    mainOnly: false,
    eager: true,
    overridable: false,
    bridgeSource: 'hosted',
    bridgeDescription: '切换到只读计划模式，先拟定方案再执行',
    bridgeOrder: 2,
  },
  {
    name: 'ExitPlanMode',
    canonicalName: 'ExitPlanMode',
    permission: 'control',
    mainOnly: false,
    eager: true,
    overridable: false,
    bridgeSource: 'hosted',
    bridgeDescription: '提交计划供用户审批并退出计划模式',
    bridgeOrder: 3,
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
  {
    name: 'delegate',
    canonicalName: 'mcp__cosyee__delegate',
    permission: 'control',
    mainOnly: false,
    eager: true,
    overridable: true,
    promptTarget: 'tool:delegate',
    delegateGroup: true,
    legacyAgent: true,
    definitionsOrder: 2,
    bridgeSource: 'mcp:cosyee',
    bridgeDescription: '向子代理委派独立任务（支持前台等待或后台并发）',
    bridgeOrder: 5,
    previewOrder: 1,
    previewCondition: '委派工具启用时',
  },
  {
    name: 'delegate_send',
    canonicalName: 'mcp__cosyee__delegate_send',
    permission: 'control',
    mainOnly: false,
    eager: true,
    overridable: true,
    promptTarget: 'tool:delegate_send',
    delegateGroup: true,
    legacyAgent: true,
    definitionsOrder: 3,
    bridgeSource: 'mcp:cosyee',
    bridgeDescription: '向运行中的委派子代理追加消息或指令',
    bridgeOrder: 6,
    previewOrder: 2,
    previewCondition: '委派工具启用时',
  },
  {
    name: 'delegate_stop',
    canonicalName: 'mcp__cosyee__delegate_stop',
    permission: 'control',
    mainOnly: false,
    eager: true,
    overridable: true,
    promptTarget: 'tool:delegate_stop',
    delegateGroup: true,
    legacyAgent: true,
    definitionsOrder: 4,
    bridgeSource: 'mcp:cosyee',
    bridgeDescription: '终止指定的委派子代理任务',
    bridgeOrder: 7,
    previewOrder: 3,
    previewCondition: '委派工具启用时',
  },
  {
    name: 'delegate_result',
    canonicalName: 'mcp__cosyee__delegate_result',
    permission: 'read',
    mainOnly: false,
    eager: true,
    overridable: true,
    promptTarget: 'tool:delegate_result',
    delegateGroup: true,
    legacyAgent: true,
    definitionsOrder: 5,
    bridgeSource: 'mcp:cosyee',
    bridgeDescription: '查询委派子代理的运行状态与输出结果',
    bridgeOrder: 8,
    previewOrder: 4,
    previewCondition: '委派工具启用时',
  },
  {
    name: 'delegate_agents',
    canonicalName: 'mcp__cosyee__delegate_agents',
    permission: 'read',
    mainOnly: false,
    eager: false,
    overridable: true,
    promptTarget: 'tool:delegate_agents',
    delegateGroup: true,
    legacyAgent: true,
    definitionsOrder: 6,
    bridgeSource: 'mcp:cosyee',
    bridgeDescription: '列出当前可用的委派子代理类型与路由',
    bridgeOrder: 9,
    previewOrder: 5,
    previewCondition: '委派工具启用时',
  },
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
    name: 'confirm_intent',
    canonicalName: 'mcp__cosyee__confirm_intent',
    permission: 'control',
    mainOnly: true,
    subagentGuard: true,
    eager: true,
    overridable: false,
    definitionsOrder: 11,
    bridgeSource: 'mcp:cosyee',
    bridgeDescription: '执行高影响操作前弹出意图确认卡片',
    bridgeOrder: 13,
    bridgeOption: 'intentEnabled',
    previewOrder: 8,
  },
  {
    name: 'session_send',
    canonicalName: 'mcp__cosyee__session_send',
    permission: 'write',
    mainOnly: false,
    eager: true,
    overridable: false,
    legacyAgent: true,
    definitionsOrder: 7,
    bridgeSource: 'mcp:cosyee',
    bridgeDescription: '向同机或跨机的其他会话发送协作消息',
    bridgeOrder: 14,
    bridgeOption: 'sessionSendEnabled',
    previewOrder: 7,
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
  {
    name: 'AgentList',
    canonicalName: 'mcp__cosyee__AgentList',
    permission: 'read',
    mainOnly: true,
    eager: true,
    overridable: false,
  },
  {
    name: 'AgentStart',
    canonicalName: 'mcp__cosyee__AgentStart',
    permission: 'write',
    mainOnly: true,
    eager: true,
    overridable: false,
  },
  {
    name: 'AgentAppend',
    canonicalName: 'mcp__cosyee__AgentAppend',
    permission: 'write',
    mainOnly: true,
    eager: true,
    overridable: false,
  },
  {
    name: 'AgentCancel',
    canonicalName: 'mcp__cosyee__AgentCancel',
    permission: 'write',
    mainOnly: true,
    eager: true,
    overridable: false,
  },
  {
    name: 'AgentResult',
    canonicalName: 'mcp__cosyee__AgentResult',
    permission: 'read',
    mainOnly: true,
    eager: true,
    overridable: false,
  },
] as const;

const BY_NAME = new Map<string, HostToolEntry>(HOST_TOOLS.map((t) => [t.name, t]));

export function hostToolEntry(name: string): HostToolEntry | undefined {
  return BY_NAME.get(name);
}

export function hostToolCanonicalName(name: string): string {
  return BY_NAME.get(name)?.canonicalName ?? `mcp__cosyee__${name}`;
}

/** 允许通过 delegate/tools.json 覆盖说明与 Schema 的工具裸名清单（唯一来源） */
export const OVERRIDABLE_HOST_TOOL_NAMES = HOST_TOOLS.filter((t) => t.overridable).map((t) => t.name) as readonly (
  | 'delegate'
  | 'delegate_send'
  | 'delegate_stop'
  | 'delegate_result'
  | 'delegate_agents'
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

/** 旧委派/协作工具裸名集合（用于 appTools.ts 的 legacyAgent 门禁） */
export const LEGACY_AGENT_HOST_TOOL_NAMES: ReadonlySet<string> = new Set(
  HOST_TOOLS.filter((t) => t.legacyAgent).map((t) => t.name),
);

/** 非 Claude 引擎下发的宿主套件工具名（Skill / 计划模式 / 问答卡） */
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
