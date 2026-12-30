// 静态工具目录与宿主桥工具目录（供冷启动免拉进程、toolCatalog 展示说明/来源/锁定原因）。
import {
  HOST_BLOCKED_TOOLS_BY_ENGINE,
  canonicalCosyeeToolName,
  engineTools,
  isFixedBuiltinTool,
  isHostBlockedTool,
  isLockedTool,
  type ToolCatalogEntry,
  type ToolLoadEntry,
} from '@cosyee/shared';
import { adapterPolicy } from '../adapters/declarations.js';
import type { EngineId } from '../types.js';
import { retiredTool } from '../resources/tools.js';
import { HOST_TOOLS } from '../tools/registry.js';

interface StaticToolMeta {
  description: string;
  source: string;
}

/** 宿主桥工具元数据（归一化名 → 中文说明与来源，从统一登记表派生） */
const HOST_BRIDGE_META: Record<string, StaticToolMeta> = Object.fromEntries(
  HOST_TOOLS
    .filter((t): t is typeof t & { bridgeDescription: string; bridgeSource: 'mcp:cosyee' | 'hosted' } =>
      Boolean(t.bridgeDescription && t.bridgeSource))
    .map((t) => [t.canonicalName, { description: t.bridgeDescription, source: t.bridgeSource }]),
);

const ORDERED_BRIDGE_TOOLS = HOST_TOOLS
  .filter((t) => t.bridgeOrder !== undefined)
  .sort((a, b) => a.bridgeOrder! - b.bridgeOrder!);

/** 返回指定引擎（与模型）的静态原生工具清单（不含宿主永久封禁项） */
export function staticEngineTools(engine: EngineId, model?: string): string[] {
  return adapterPolicy(engine)?.catalog?.visible(model).filter(name => !retiredTool(name)) ?? [];
}

export interface HostBridgeCatalogOptions {
  vaultEnabled?: boolean;
  intentEnabled?: boolean;
  sessionSendEnabled?: boolean;
}

/** 返回指定引擎启用的 Cosyee 宿主桥工具清单（归一化名，含 delegate 4 项从属工具以便归组） */
export function hostBridgeTools(engine: EngineId, opts: HostBridgeCatalogOptions = {}): string[] {
  const out: string[] = [];
  for (const entry of ORDERED_BRIDGE_TOOLS) {
    if (entry.bridgeExcludeEngines?.includes(engine)) continue;
    if (entry.bridgeOption && opts[entry.bridgeOption] === false) continue;
    out.push(entry.canonicalName);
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
  const meta = adapterPolicy(engine)?.catalog?.meta[name];
  if (meta) return meta;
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
  const sdk = engineTools(engine).route === 'sdk';
  for (const rawName of names) {
    if (!rawName || retiredTool(rawName)) continue;
    const name = sdk ? rawName : canonicalCosyeeToolName(rawName);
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

const coreBridge = new Set(HOST_TOOLS.filter((t) => t.eager).map((t) => t.canonicalName));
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
  const policy = adapterPolicy(engine);
  const active = state.active && new Set(state.active.map(canonicalCosyeeToolName));
  const result: Record<string, ToolLoadEntry> = {};
  for (const raw of names) {
    if (retiredTool(raw)) continue;
    const name = canonicalCosyeeToolName(raw);
    let load: ToolLoadEntry['load'] = 'unknown';
    if (policy?.catalog?.bridgeLoad) {
      load = policy.catalog.bridgeLoad(name, bridge.has(name), state);
    } else if (bridge.has(name)) {
      load = eagerBridgeTool(name) || (active && !active.has('tool_search')) ? 'resident' : 'deferred';
    } else if (policy?.catalog?.resident?.includes(name)
        || (policy?.mainActive && (active ? active.has(name) : policy.mainActive.includes(name)))) load = 'resident';
    result[raw] = { load, ...(load === 'deferred' && active?.has(name) ? { loaded: true as const } : {}) };
  }
  return result;
}
