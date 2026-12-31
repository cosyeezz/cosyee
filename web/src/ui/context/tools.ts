// 工具列表：init.tools 里的内置工具 + Cosyee 自带的 mcp__cosyee__* 工具（其它 MCP 工具另有 MCP 一节管理），再并上已停用的名单。
// 已停用的工具在新启动的会话里不会出现在 init.tools，必须靠 disabledTools 保留在列表上，否则无法重新启用。
import { canonicalCosyeeToolName, type ToolLoadClass, type ToolLoadEntry, type Turn } from '@cosyee/shared';
import { agentToolName, DELEGATE_TOOL, toolLabel } from '../../core/reducer/util';

/** 与服务端 TOOL_NAME_RE 一致：支持普通工具名、Cosyee 桥工具及命名空间展开的外部 MCP 工具 */
const TOOL_NAME_RE = /^(?:(?!mcp__)[A-Za-z][A-Za-z0-9_-]{0,63}|mcp__[A-Za-z0-9_-]{1,64}__[A-Za-z][A-Za-z0-9_-]{0,63})$/;

/** Cosyee 自带 MCP 服务器的名字：它的工具归到「工具」一节，MCP 一节不再列这个服务器 */
export const COSYEE_MCP_SERVER = 'cosyee';
export { DELEGATE_TOOL, toolLabel };

export interface ToolRow {
  name: string;
  enabled: boolean;
}

export interface ToolGroup {
  load: ToolLoadClass;
  rows: ToolRow[];
}

const GROUP_ORDER: readonly ToolLoadClass[] = ['resident', 'deferred', 'unknown'];

/** 按加载方式分组（常驻 → 懒加载 → 未确定），隐藏空组，组内保持原有顺序（含已停用工具） */
export function groupToolRows(
  rows: readonly ToolRow[],
  toolLoad: Readonly<Record<string, ToolLoadEntry>> | undefined,
): ToolGroup[] {
  const buckets: Record<ToolLoadClass, ToolRow[]> = { resident: [], deferred: [], unknown: [] };
  for (const r of rows) {
    const cls = toolLoad?.[r.name]?.load ?? 'unknown';
    buckets[cls].push(r);
  }
  return GROUP_ORDER.filter((load) => buckets[load].length > 0).map((load) => ({ load, rows: buckets[load] }));
}

export function toolRows(initTools: readonly string[] | undefined, disabled: readonly string[] | undefined, managed = true): ToolRow[] {
  const off = new Set(managed ? disabled?.map(agentToolName) : undefined);
  const seen = new Set<string>();
  const rows: ToolRow[] = [];
  for (const raw of [...(initTools ?? []), ...off]) {
    const name = agentToolName(raw);
    if (seen.has(name) || !TOOL_NAME_RE.test(name)) continue;
    seen.add(name);
    rows.push({ name, enabled: !off.has(name) && !off.has(raw) });
  }
  return rows;
}

/** 某个工具在本会话里被调用的次数：main = 主线程，sub = 子智能体内 */
export interface ToolCalls {
  main: number;
  sub: number;
}

/** 委派启动在 subagents 而不在 steps；子会话内部调用不计入主会话。 */
export function toolCallCounts(turns: readonly Turn[] | undefined): Map<string, ToolCalls> {
  const out = new Map<string, ToolCalls>();
  const add = (name: string, k: keyof ToolCalls): void => {
    const c = out.get(name) ?? { main: 0, sub: 0 };
    c[k]++;
    out.set(name, c);
  };
  for (const t of turns ?? []) {
    for (const s of t.steps) if (s.kind === 'tool') add(s.rawTool ? canonicalCosyeeToolName(s.rawTool) : s.name, 'main');
    for (const run of t.subagents) {
      if (run.delegate) add(DELEGATE_TOOL, 'main');
    }
  }
  return out;
}

export function callsOf(counts: ReadonlyMap<string, ToolCalls>, name: string): ToolCalls {
  return counts.get(name) ?? { main: 0, sub: 0 };
}

/** 所有会话里某个工具的累计调用次数（服务端 ToolStats.counts）。 */
export function totalCallsOf(counts: Readonly<Record<string, number>> | undefined, name: string): number {
  return counts?.[name] ?? 0;
}

/** 某个 skill 在本会话里的加载次数：model = 模型调用 Skill 工具，user = 用户输入 /名字，sub = 子智能体内 */
export interface SkillCalls {
  model: number;
  user: number;
  sub: number;
}

const NO_SKILL_CALLS: SkillCalls = { model: 0, user: 0, sub: 0 };

/** 统计会话流里每个 skill 的加载次数（含历史与子智能体；加载失败的不算） */
export function skillCallCounts(turns: readonly Turn[] | undefined): Map<string, SkillCalls> {
  const out = new Map<string, SkillCalls>();
  const add = (name: string, k: keyof SkillCalls): void => {
    if (!name) return;
    const c = out.get(name) ?? { ...NO_SKILL_CALLS };
    c[k]++;
    out.set(name, c);
  };
  for (const t of turns ?? []) {
    for (const s of t.skills ?? []) if (s.status !== 'error') add(s.name, s.source);
    for (const run of t.subagents) for (const s of run.turn.skills ?? []) if (s.status !== 'error') add(s.name, 'sub');
  }
  return out;
}

/** 去掉插件前缀：anthropic-skills:pdf -> pdf */
const baseOf = (name: string): string => name.slice(name.lastIndexOf(':') + 1);

/**
 * 计数里属于这个 skill 的键：完整名本身；带插件前缀的 skill 还认不带前缀的写法（模型 / 用户常省略前缀）。
 * 不带前缀的 skill 只认完整名，免得把别的插件里同名的算进来。
 */
function skillKeys<T>(entries: Iterable<[string, T]>, name: string): T[] {
  const bare = name.includes(':') ? baseOf(name) : null;
  const out: T[] = [];
  for (const [k, v] of entries) if (k === name || (bare !== null && k === bare)) out.push(v);
  return out;
}

export function skillCallsOf(counts: ReadonlyMap<string, SkillCalls>, name: string): SkillCalls {
  const out = { ...NO_SKILL_CALLS };
  for (const c of skillKeys(counts, name)) {
    out.model += c.model;
    out.user += c.user;
    out.sub += c.sub;
  }
  return out;
}

/** 所有会话里某个 skill 的累计加载次数（服务端 ToolStats.skills）；服务端没有这项为 null */
export function totalSkillCallsOf(counts: Readonly<Record<string, number>> | undefined, name: string): number | null {
  if (!counts) return null;
  return skillKeys(Object.entries(counts), name).reduce((n, c) => n + c, 0);
}

/** 本地统计里属于进行中轮次的部分：服务端汇总只在空闲时拉取，不含正在跑的这一轮 */
const activeTurns = (turns: readonly Turn[] | undefined): Turn[] =>
  (turns ?? []).filter((t) => t.status === 'understanding' || t.status === 'running');

/** 按字段合并：汇总 + 进行中轮次的本地增量，与本地全量取较大（汇总还没覆盖到的新调用不丢） */
function mergeCounts<T extends { [K in keyof T]: number }>(
  local: Map<string, T>,
  active: Map<string, T>,
  summary: Readonly<Record<string, T>>,
): Map<string, T> {
  const out = new Map<string, T>();
  const names = new Set<string>([...local.keys(), ...Object.keys(summary)]);
  for (const name of names) {
    const l = local.get(name);
    const a = active.get(name);
    const s = summary[name];
    const keys = Object.keys(l ?? a ?? s ?? {}) as (keyof T)[];
    const c = {} as T;
    for (const k of keys) {
      const fromSummary = (s?.[k] ?? 0) + (a?.[k] ?? 0);
      c[k] = Math.max(fromSummary, l?.[k] ?? 0) as T[keyof T];
    }
    out.set(name, c);
  }
  return out;
}

/** 本会话工具调用次数：有服务端汇总时以汇总为准（懒加载下已加载轮次不全），没有时退回本地统计 */
export function sessionToolCallCounts(
  turns: readonly Turn[] | undefined,
  summary: { toolCalls: Readonly<Record<string, ToolCalls>> } | null | undefined,
): Map<string, ToolCalls> {
  const local = toolCallCounts(turns);
  if (!summary) return local;
  return mergeCounts(local, toolCallCounts(activeTurns(turns)), summary.toolCalls);
}

/** 本会话技能加载次数：有服务端汇总时以汇总为准，没有时退回本地统计 */
export function sessionSkillCallCounts(
  turns: readonly Turn[] | undefined,
  summary: { skillCalls: Readonly<Record<string, SkillCalls>> } | null | undefined,
): Map<string, SkillCalls> {
  const local = skillCallCounts(turns);
  if (!summary) return local;
  return mergeCounts(local, skillCallCounts(activeTurns(turns)), summary.skillCalls);
}
