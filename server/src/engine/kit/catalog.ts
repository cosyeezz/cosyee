// 四引擎静态工具目录与宿主桥工具目录（供冷启动免拉进程、toolCatalog 展示说明/来源/锁定原因）。
import {
  HOST_BLOCKED_TOOLS_BY_ENGINE,
  canonicalCosyeeToolName,
  isFixedBuiltinTool,
  isHostBlockedTool,
  isLockedTool,
  type ToolCatalogEntry,
  type ToolLoadEntry,
} from '@cosyee/shared';
import type { EngineId } from '../types.js';

interface StaticToolMeta {
  description: string;
  source: string;
}

/** 宿主桥工具元数据（归一化名 → 中文说明与来源） */
const HOST_BRIDGE_META: Record<string, StaticToolMeta> = {
  mcp__cosyee__CapabilitySearch: { description: '按需发现可用的工具和技能', source: 'mcp:cosyee' },
  Skill: { description: '加载并调用已启用的技能（Skill）指令', source: 'hosted' },
  EnterPlanMode: { description: '切换到只读计划模式，先拟定方案再执行', source: 'hosted' },
  ExitPlanMode: { description: '提交计划供用户审批并退出计划模式', source: 'hosted' },
  AskUserQuestion: { description: '向用户展示结构化问答卡片并等待回复', source: 'hosted' },
  mcp__cosyee__delegate: { description: '向子代理委派独立任务（支持前台等待或后台并发）', source: 'mcp:cosyee' },
  mcp__cosyee__delegate_send: { description: '向运行中的委派子代理追加消息或指令', source: 'mcp:cosyee' },
  mcp__cosyee__delegate_stop: { description: '终止指定的委派子代理任务', source: 'mcp:cosyee' },
  mcp__cosyee__delegate_result: { description: '查询委派子代理的运行状态与输出结果', source: 'mcp:cosyee' },
  mcp__cosyee__delegate_agents: { description: '列出当前可用的委派子代理类型与路由', source: 'mcp:cosyee' },
  mcp__cosyee__request_compaction: { description: '向宿主申请在安全边界压缩当前会话上下文', source: 'mcp:cosyee' },
  mcp__cosyee__record_decision: { description: '记录关键设计决策与里程碑到会话纪要', source: 'mcp:cosyee' },
  mcp__cosyee__confirm_intent: { description: '执行高影响操作前弹出意图确认卡片', source: 'mcp:cosyee' },
  mcp__cosyee__session_send: { description: '向同机或跨机的其他会话发送协作消息', source: 'mcp:cosyee' },
  mcp__cosyee__tool_result_search: { description: '在被截短的工具结果里查找', source: 'mcp:cosyee' },
  mcp__cosyee__vault_save: { description: '将敏感凭据或私密信息加密存入隐私库', source: 'mcp:cosyee' },
  mcp__cosyee__vault_search: { description: '按关键词检索隐私库中的条目摘要', source: 'mcp:cosyee' },
  mcp__cosyee__vault_get: { description: '读取隐私库条目的非敏感元数据详情', source: 'mcp:cosyee' },
  mcp__cosyee__vault_request_secret: { description: '经用户授权后提取隐私库中的敏感密钥值', source: 'mcp:cosyee' },
};

/** agy 1.5.30 静态原生与固定内置工具目录 */
const AGY_NATIVE_META: Record<string, StaticToolMeta> = {
  read_file: { description: '读取工作区文件内容（支持按行号范围读取）', source: 'native' },
  write_file: { description: '创建新文件或覆写已有文件内容', source: 'native' },
  edit_file: { description: '在已有文件中精确查找并替换片段', source: 'native' },
  run_command: { description: '在工作区终端执行命令', source: 'native' },
  manage_task: { description: '查看、交互或终止后台命令任务', source: 'native' },
  search_web: { description: '联网搜索最新资料与网页摘要', source: 'native' },
  // 兼容别名
  view_file: { description: '读取工作区文件内容（兼容名）', source: 'native' },
  write_to_file: { description: '写入工作区文件内容（兼容名）', source: 'native' },
  replace_file_content: { description: '局部替换文件内容（兼容名）', source: 'native' },
  multi_replace_file_content: { description: '多处局部替换文件内容（兼容名）', source: 'native' },
  grep_search: { description: '在工作区按文本或正则检索内容', source: 'native' },
  find_by_name: { description: '按文件名模式查找工作区文件', source: 'native' },
  // CLI 闭源固定内置
  ask_question: { description: 'Antigravity CLI 内置多选问答交互', source: 'builtin' },
  update_steps: { description: 'Antigravity CLI 内置任务步骤进度清单', source: 'builtin' },
  schedule: { description: 'Antigravity CLI 内置定时或延时触发调度', source: 'builtin' },
  list_resources: { description: '列出已连接 MCP 服务器暴露的资源', source: 'builtin' },
  read_resource: { description: '读取指定 MCP 服务器的资源内容', source: 'builtin' },
  generate_image: { description: '调用内置图像能力生成或编辑图片', source: 'builtin' },
  call_mcp_tool: { description: '直接调用已接入的 MCP 工具', source: 'builtin' },
  // 宿主永久封禁原生工具
  invoke_subagent: { description: 'CLI 原生子代理启动（由 Cosyee 委派接管，已封禁）', source: 'native' },
  define_subagent: { description: 'CLI 原生子代理定义（由 Cosyee 委派接管，已封禁）', source: 'native' },
  manage_subagents: { description: 'CLI 原生子代理管理（由 Cosyee 委派接管，已封禁）', source: 'native' },
  send_message: { description: 'CLI 原生代理间消息（由 Cosyee 委派接管，已封禁）', source: 'native' },
  swarm: { description: 'CLI 原生多代理协作（由 Cosyee 委派接管，已封禁）', source: 'native' },
  run_workflow: { description: 'CLI 原生工作流编排（由 Cosyee 委派接管，已封禁）', source: 'native' },
  enter_plan_mode: { description: 'CLI 原生计划模式入口（由 Cosyee 计划模式接管，已封禁）', source: 'native' },
  exit_plan_mode: { description: 'CLI 原生计划模式退出（由 Cosyee 计划模式接管，已封禁）', source: 'native' },
  submit_plan: { description: 'CLI 原生计划提交（由 Cosyee 计划模式接管，已封禁）', source: 'native' },
};

/** pi 1.10.0 静态原生工具目录 */
const PI_NATIVE_META: Record<string, StaticToolMeta> = {
  tool_search: { description: '按需查找并加载工具定义', source: 'native' },
  read: { description: '读取文本或图片文件内容', source: 'native' },
  write: { description: '创建或覆写文件内容', source: 'native' },
  edit: { description: '精确替换文件中的指定文本片段', source: 'native' },
  bash: { description: '在 Bash 终端中执行命令', source: 'native' },
  powershell: { description: '在 PowerShell 终端中执行命令', source: 'native' },
  grep: { description: '按正则表达式检索文件内容', source: 'native' },
  find: { description: '按通配模式查找目录中的文件', source: 'native' },
  ls: { description: '列出指定目录下的文件与子目录', source: 'native' },
};

/** codex 0.177.4 静态原生工具目录 */
const CODEX_NATIVE_META: Record<string, StaticToolMeta> = {
  exec_command: { description: '在交互式终端会话中执行命令', source: 'native' },
  write_stdin: { description: '向正在运行的终端会话写入输入或轮询输出', source: 'native' },
  apply_patch: { description: '以补丁格式批量新增、修改或删除文件', source: 'native' },
  web_search: { description: '联网检索实时信息与文档', source: 'native' },
  view_image: { description: '查看并解析本地图片文件', source: 'native' },
};

const AGY_STATIC_VISIBLE: readonly string[] = [
  'read_file',
  'write_file',
  'edit_file',
  'run_command',
  'manage_task',
  'search_web',
  'ask_question',
  'update_steps',
  'schedule',
  'list_resources',
  'read_resource',
];

const PI_STATIC_VISIBLE: readonly string[] = [
  'read',
  'write',
  'edit',
  'bash',
  'powershell',
  'grep',
  'find',
  'ls',
];

function codexSupportsApplyPatch(model?: string): boolean {
  return typeof model === 'string' && /gpt-5\.5/i.test(model);
}

/** 返回指定引擎（与模型）的静态原生工具清单（不含宿主永久封禁项） */
export function staticEngineTools(engine: EngineId, model?: string): string[] {
  switch (engine) {
    case 'agy':
      return [...AGY_STATIC_VISIBLE];
    case 'pi':
      return [...PI_STATIC_VISIBLE];
    case 'codex':
      return codexSupportsApplyPatch(model)
        ? ['exec_command', 'write_stdin', 'apply_patch', 'web_search', 'view_image']
        : ['exec_command', 'write_stdin', 'web_search', 'view_image'];
    default:
      return [];
  }
}

export interface HostBridgeCatalogOptions {
  vaultEnabled?: boolean;
  intentEnabled?: boolean;
  sessionSendEnabled?: boolean;
}

/** 返回指定引擎启用的 Cosyee 宿主桥工具清单（归一化名，含 delegate 4 项从属工具以便归组） */
export function hostBridgeTools(engine: EngineId, opts: HostBridgeCatalogOptions = {}): string[] {
  const out: string[] = [
    'Skill',
    'EnterPlanMode',
    'ExitPlanMode',
  ];
  if (engine !== 'agy') out.push('AskUserQuestion');
  out.push(
    'mcp__cosyee__delegate',
    'mcp__cosyee__delegate_send',
    'mcp__cosyee__delegate_stop',
    'mcp__cosyee__delegate_result',
    'mcp__cosyee__delegate_agents',
    'mcp__cosyee__request_compaction',
    'mcp__cosyee__record_decision',
    'mcp__cosyee__tool_result_search',
  );
  if (opts.intentEnabled !== false) out.push('mcp__cosyee__confirm_intent');
  if (opts.sessionSendEnabled !== false) out.push('mcp__cosyee__session_send');
  if (opts.vaultEnabled !== false) {
    out.push(
      'mcp__cosyee__vault_save',
      'mcp__cosyee__vault_search',
      'mcp__cosyee__vault_get',
      'mcp__cosyee__vault_request_secret',
    );
  }
  return out;
}

/** 返回冷启动时无需拉起 CLI 进程即可展示的完整静态工具清单（原生 + 宿主桥，去重） */
export function staticSessionTools(engine: EngineId, model?: string, opts: HostBridgeCatalogOptions = {}): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const name of [...staticEngineTools(engine, model), ...hostBridgeTools(engine, opts)]) {
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

function metaForTool(engine: EngineId, name: string): StaticToolMeta | null {
  if (HOST_BRIDGE_META[name]) return HOST_BRIDGE_META[name]!;
  if (engine === 'agy' && AGY_NATIVE_META[name]) return AGY_NATIVE_META[name]!;
  if (engine === 'pi' && PI_NATIVE_META[name]) return PI_NATIVE_META[name]!;
  if (engine === 'codex' && CODEX_NATIVE_META[name]) return CODEX_NATIVE_META[name]!;
  if (name.startsWith('mcp__')) {
    const rest = name.slice(5);
    const idx = rest.indexOf('__');
    const server = idx > 0 ? rest.slice(0, idx) : 'unknown';
    return { description: `外部 MCP 服务器「${server}」提供的工具`, source: `mcp:${server}` };
  }
  return null;
}

export interface BuildToolCatalogOptions {
  engine: EngineId;
  model?: string;
  tools: readonly string[];
  disabledTools?: readonly string[];
  bootTools?: readonly string[];
  liveDisabled?: readonly string[];
}

/** 构建 ContextUsage.toolCatalog：记录每个工具的说明、来源、锁定原因与当前激活状态 */
export function buildToolCatalog(opts: BuildToolCatalogOptions): Record<string, ToolCatalogEntry> {
  const { engine } = opts;
  const disabledSet = new Set((opts.disabledTools ?? []).map(canonicalCosyeeToolName));
  const liveDisabledSet = new Set((opts.liveDisabled ?? []).map(canonicalCosyeeToolName));
  const names = new Set<string>();
  for (const n of opts.tools) names.add(n);
  for (const n of opts.disabledTools ?? []) names.add(n);
  for (const n of opts.bootTools ?? []) names.add(n);
  for (const n of HOST_BLOCKED_TOOLS_BY_ENGINE[engine] ?? []) names.add(n);

  const catalog: Record<string, ToolCatalogEntry> = {};
  for (const rawName of names) {
    if (!rawName) continue;
    const name = engine === 'claude' ? rawName : canonicalCosyeeToolName(rawName);
    const meta = metaForTool(engine, name);
    let lockedReason: ToolCatalogEntry['lockedReason'];
    if (isHostBlockedTool(name, engine)) lockedReason = 'host_blocked';
    else if (isFixedBuiltinTool(name, engine)) lockedReason = 'fixed_builtin';
    else if (isLockedTool(name, engine)) lockedReason = 'essential';

    const active = lockedReason === 'host_blocked'
      ? false
      : !disabledSet.has(canonicalCosyeeToolName(name)) && !liveDisabledSet.has(canonicalCosyeeToolName(name));

    const entry: ToolCatalogEntry = {
      ...(meta?.description ? { description: meta.description } : {}),
      source: meta?.source ?? (name.startsWith('mcp__cosyee__') ? 'mcp:cosyee' : 'native'),
      ...(lockedReason ? { lockedReason } : {}),
      active,
    };
    catalog[name] = entry;
  }
  return catalog;
}

const coreBridge = new Set([
  'mcp__cosyee__CapabilitySearch',
  'Skill', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode',
  ...['AgentList', 'AgentStart', 'AgentAppend', 'AgentCancel', 'AgentResult',
    'delegate', 'delegate_send', 'delegate_result', 'delegate_stop', 'request_compaction',
    'confirm_intent', 'record_decision', 'session_send'].map(n => 'mcp__cosyee__' + n),
]);
export function eagerBridgeTool(name: string): boolean {
  return coreBridge.has(canonicalCosyeeToolName(name));
}

export interface EngineExposure {
  active?: readonly string[];
  codexMcp?: 'resident' | 'deferred';
}

/** 非 CC 引擎独立判断，不继承 CC 的历史名单。 */
export function engineToolLoad(engine: EngineId, names: readonly string[], state: EngineExposure = {}) {
  const bridge = new Set(hostBridgeTools(engine));
  const native = new Set(staticEngineTools(engine));
  const active = state.active && new Set(state.active.map(canonicalCosyeeToolName));
  const result: Record<string, ToolLoadEntry> = {};
  for (const raw of names) {
    const name = canonicalCosyeeToolName(raw);
    let load: ToolLoadEntry['load'] = 'unknown';
    if (engine === 'codex') {
      if (bridge.has(name) || name.startsWith('mcp__')) load = state.codexMcp ?? 'unknown';
    } else if (bridge.has(name)) {
      load = eagerBridgeTool(name) || (active && !active.has('tool_search')) ? 'resident' : 'deferred';
    } else if (engine === 'agy' && native.has(name)) load = 'resident';
    else if (engine === 'pi' && (active?.has(name) || (!active && ['read', 'bash', 'edit', 'write'].includes(name)))) load = 'resident';
    result[raw] = { load, ...(load === 'deferred' && active?.has(name) ? { loaded: true as const } : {}) };
  }
  return result;
}
