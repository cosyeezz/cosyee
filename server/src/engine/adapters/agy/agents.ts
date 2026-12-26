// Agy 1.6.0 自定义 Agent 工具白名单。
// 证据见 docs/engine-v2/wiring/agy-acp-evidence.md：显式 agent tools 白名单会真实移除未列出的原生工具；
// manage_task 会被 agy 自动加入且无法去掉；call_mcp_tool/list_resources/read_resource 不能写进 tools。
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { HOST_BLOCKED_TOOLS_BY_ENGINE, isHostBlockedTool, isLockedTool, type DelegateTuningPolicy } from '@cosyee/shared';
import { fault, type DriverStart, type ResolvedResources } from '../../contract.js';
import { buildSessionSpec } from '../../spec.js';
import { declaredReadOnly } from '../../resources/planMcp.js';
import { toolAllowed } from '../../resources/tools.js';
import { effectivePolicy } from '../codex/common/resources.js';

/** agy 1.6.0 基线中宿主允许在交互会话白名单中显式声明的原生工具。 */
export const AGY_INTERACTIVE_TOOLS = [
  'read_file',
  'write_file',
  'edit_file',
  'run_command',
  'search_web',
  'manage_task',
  'ask_question',
  'update_steps',
  'schedule',
] as const;

/** agy 1.6.0 基线 15 个已知原生工具名；写入 agent tools 前必须在此名单内。 */
export const AGY_KNOWN_TOOLS = new Set([
  'ask_question', 'define_subagent', 'edit_file', 'invoke_subagent', 'manage_subagents', 'manage_task',
  'read_file', 'run_command', 'run_workflow', 'schedule', 'search_web', 'send_message', 'swarm',
  'update_steps', 'write_file',
]);

/** 旧 hooks.ts 的委派默认放行白名单；manage_task 由 agy 自动补上，不写入 agent files。 */
export const AGY_DELEGATE_TOOLS = [
  'read_file',
  'write_file',
  'edit_file',
  'run_command',
  'search_web',
] as const;

/** 不能写入 agent tools 的 MCP 元工具，挂 MCP 时由 agy 自动加入。 */
export const AGY_MCP_META_TOOLS = ['call_mcp_tool', 'list_resources', 'read_resource'] as const;

const VERSION = 2;
const AGENT_BODY = 'Follow the session instructions and use only the tools allowed by the host policy.';
const SUMMARY_BODY = 'Summarize the supplied conversation history without calling tools.';

export interface AgyAgent {
  name: string;
  tools: string[];
  content: string;
}

export const AGY_LOCKED_BLOCKED_TOOLS: readonly string[] = [
  ...(HOST_BLOCKED_TOOLS_BY_ENGINE.agy ?? []),
  'ask_question',
];

export function agyDelegateEffectiveTools(tuning?: DelegateTuningPolicy): string[] {
  const denied = new Set((tuning?.deny ?? []).filter((id) => !isLockedTool(id, 'agy')));
  const added = (tuning?.allow ?? []).filter(
    (id) => AGY_KNOWN_TOOLS.has(id) && !isHostBlockedTool(id, 'agy') && toolCategoryFor(id) !== 'ask',
  );
  return [...new Set([...AGY_DELEGATE_TOOLS, ...added])].filter((id) => !denied.has(id));
}

export function agyAgentTools(spec: Pick<DriverStart, 'kind' | 'resources' | 'unattended' | 'spec'> & { ephemeral?: boolean }): string[] {
  const sessionSpec = spec.spec ?? buildSessionSpec({
    engine: 'agy',
    mode: spec.kind,
    cwd: '',
    account: { type: 'agy', machine: 'local', accountId: '' },
    unattended: spec.unattended,
    ephemeral: spec.ephemeral,
    toolPolicy: spec.resources.tools,
    tuning: spec.resources.tuning,
  });
  let base: string[];
  if (sessionSpec.launch.pool === 'task') {
    base = agyDelegateEffectiveTools(sessionSpec.persistence !== 'ephemeral' ? spec.resources.tuning : undefined);
  } else {
    base = [...AGY_INTERACTIVE_TOOLS];
  }
  const policy = effectivePolicy(spec.resources.tools, !sessionSpec.policy.interactive);
  return base.filter((id) =>
    !isHostBlockedTool(id, 'agy') &&
    toolAllowed(policy, id, toolCategoryFor(id), isLockedTool(id, 'agy')),
  );
}

function toolCategoryFor(id: string): 'ask' | 'edit' | 'read' | 'shell' | 'task' | 'web' | 'other' {
  if (id === 'ask_question') return 'ask';
  if (id === 'write_file' || id === 'edit_file') return 'edit';
  if (id === 'read_file') return 'read';
  if (id === 'run_command') return 'shell';
  if (id === 'search_web') return 'web';
  if (id === 'manage_task' || id === 'update_steps' || id === 'schedule') return 'task';
  return 'other';
}

function agentContent(name: string, tools: readonly string[], body = AGENT_BODY): string {
  return [
    '---',
    `name: ${name}`,
    'description: Managed tool whitelist.',
    `tools: [${tools.join(', ')}]`,
    'excludeDefaultComponents: false',
    '---',
    '',
    body,
    '',
  ].join('\n');
}

/** 由工具白名单确定性生成 agent 名与文件内容；同名必然同内容。 */
export function agyAgentForTools(tools: readonly string[], kind: 'policy' | 'summary' = 'policy'): AgyAgent {
  const sorted = [...new Set(tools)].sort();
  // 名称会进入 agy 的代理列表并可能发给模型，只用中性前缀；字符限于 --agent 允许的 [A-Za-z0-9._-]。
  const hash = createHash('sha256').update(JSON.stringify({ v: VERSION, kind, tools: sorted })).digest('hex').slice(0, 16);
  const name = kind + '-' + hash;
  return { name, tools: sorted, content: agentContent(name, sorted, kind === 'summary' ? SUMMARY_BODY : AGENT_BODY) };
}

export function agyAgentForSpec(spec: Pick<DriverStart, 'kind' | 'resources' | 'unattended' | 'spec'> & { ephemeral?: boolean }): AgyAgent {
  return agyAgentForTools(agyAgentTools(spec));
}

/** 专用摘要 Agent：tools: []（agy 仍会自动加 manage_task），不暴露任何工作区原生工具。 */
export function agySummaryAgent(): AgyAgent {
  return agyAgentForTools([], 'summary');
}

/** 账号 home 为 --app-data-dir；--gemini-dir 是它的父目录。 */
export function agyConfigDir(accountHome: string): string {
  return path.join(path.dirname(accountHome), 'config');
}

export function agyAgentFile(accountHome: string, name: string): string {
  return path.join(agyConfigDir(accountHome), 'agents', name + '.md');
}

async function readExisting(file: string): Promise<string | undefined> {
  try {
    const st = await lstat(file);
    if (st.isSymbolicLink() || !st.isFile()) throw fault('ENGINE_UNAVAILABLE', 'Agy 自定义 Agent 路径不是普通文件');
    if (st.size > 1024 * 1024) throw fault('ENGINE_UNAVAILABLE', 'Agy 自定义 Agent 文件异常过大');
    return await readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

export function validateAgentTools(tools: readonly string[]): void {
  for (const t of tools) {
    if (!AGY_KNOWN_TOOLS.has(t)) throw fault('INVALID_ARGUMENT', 'Agy 自定义 Agent 工具白名单包含未知工具：' + t);
    if (isHostBlockedTool(t, 'agy')) throw fault('INVALID_ARGUMENT', 'Agy 自定义 Agent 工具白名单包含宿主封禁工具：' + t);
    if ((AGY_MCP_META_TOOLS as readonly string[]).includes(t)) {
      throw fault('INVALID_ARGUMENT', 'Agy MCP 元工具不能写入 Agent 白名单：' + t);
    }
  }
}

/**
 * 原子安装并回读校验 agent 文件。内容一致时不重写；只增不删，旧策略文件保留供历史会话继续解析。
 */
export async function ensureAgentFile(accountHome: string, agent: AgyAgent): Promise<string> {
  if (!/^[A-Za-z0-9._-]+$/.test(agent.name)) throw fault('INVALID_ARGUMENT', 'Agy 自定义 Agent 名称不合法');
  validateAgentTools(agent.tools);
  const dir = path.dirname(agyAgentFile(accountHome, agent.name));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const st = await lstat(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw fault('ENGINE_UNAVAILABLE', 'Agy 自定义 Agent 目录无效');
  const file = agyAgentFile(accountHome, agent.name);
  const existing = await readExisting(file);
  if (existing !== agent.content) {
    const temp = file + '.' + randomUUID();
    await writeFile(temp, agent.content, { flag: 'wx', mode: 0o600 });
    try { await rename(temp, file); }
    catch (e) { await unlink(temp).catch(() => {}); throw e; }
  }
  // spawn 前回读校验：文件必须存在且与预期内容一致，绝不带着 fallback 默认工具启动。
  const actual = await readExisting(file);
  if (actual !== agent.content) throw fault('ENGINE_UNAVAILABLE', 'Agy 自定义 Agent 文件校验失败');
  return file;
}

export interface ExternalServer {
  name: string;
  transport: 'http' | 'sse' | 'stdio';
  url?: string;
  headers?: Record<string, string>;
}

async function httpMcpTools(ctx: DriverStartContext, server: ExternalServer): Promise<{ name: string }[]> {
  const signal = AbortSignal.timeout(4000);
  const headers = new Headers(server.headers);
  headers.set('Content-Type', 'application/json');
  headers.set('Accept', 'application/json, text/event-stream');
  const post = async (method: string, params: Record<string, unknown>, id?: number): Promise<Record<string, unknown>> => {
    const res = await ctx.fetch(server.url!, {
      method: 'POST', headers, redirect: 'error', signal,
      body: JSON.stringify({ jsonrpc: '2.0', method, params, id }),
    });
    if (!res.ok || !id || !res.headers.get('content-type')?.includes('application/json')) {
      await res.body?.cancel();
      if (!res.ok || id) throw Error('MCP tools/list failed');
      return {};
    }
    const session = res.headers.get('mcp-session-id');
    if (session) headers.set('Mcp-Session-Id', session);
    const data = await res.json() as { id?: number; result?: Record<string, unknown> };
    if (data.id !== id || !data.result) throw Error('MCP tools/list invalid response');
    return data.result;
  };
  try {
    const init = await post('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'cosyee', version: '1' } }, 1);
    if (init.protocolVersion) headers.set('MCP-Protocol-Version', String(init.protocolVersion));
    await post('notifications/initialized', {});
    const found: { name: string }[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const { tools, nextCursor } = await post('tools/list', { cursor }, 2 + page);
      if (!Array.isArray(tools)) throw Error('MCP tools/list invalid tools');
      for (const tool of tools) {
        const name = tool?.name;
        if (typeof name !== 'string' || !name.trim()) throw Error('MCP tools/list invalid tool name');
        found.push(tool);
      }
      // MCP 游标是原样回传的不透明字符串，空串和空白也有效。仅缺少 nextCursor 才读完。
      if (nextCursor === undefined) return found;
      if (typeof nextCursor !== 'string' || seen.has(nextCursor)) {
        throw Error('MCP tools/list invalid cursor');
      }
      seen.add(nextCursor);
      cursor = nextCursor;
    }
    throw Error('MCP tools/list page limit exceeded');
  } finally {
    if (headers.has('Mcp-Session-Id')) {
      await ctx.fetch(server.url!, { headers, method: 'DELETE', redirect: 'error', signal })
        .then(r => r.body?.cancel()).catch(() => {});
    }
  }
}

export interface DriverStartContext {
  fetch: DriverStartContextFetch;
}
type DriverStartContextFetch = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * 列出某个外部服务声明为只读的工具名，供计划模式放行。
 * Agy 自己连接 stdio 服务，宿主看不到工具声明；为了查询再启动一份会有副作用，所以 stdio、SSE 一律不放行。
 */
export async function agyReadOnlyTools(ctx: DriverStartContext, server: ResolvedResources['mcp'][number]) {
  if (server.transport !== 'http' || !server.url) return new Set<string>();
  return new Set((await httpMcpTools(ctx, server)).filter(declaredReadOnly).map(t => t.name));
}

/**
 * Agy 外部 MCP 只支持整服加入/移除：
 * - only 未引用某服务的工具：整服不传给 agy（模型工具表自然不含该服务）；
 * - only 引用某 HTTP 服务的工具：校验该服务所有工具都在 only 中（等价整服保留），否则拒绝；
 * - stdio 服务无法预先枚举，only 引用其工具时拒绝，避免悄悄放宽白名单。
 * - disableCategories 含 other：外部 MCP 工具都属于 other，整服移除；
 * - 按工具名 disable 在 validate 阶段直接拒绝，不能靠 hook 拦截冒充支持。
 */
export async function agyMcpServers(
  ctx: DriverStartContext,
  resources: Pick<ResolvedResources, 'mcp' | 'tools'>,
): Promise<ResolvedResources['mcp']> {
  const only = resources.tools.only;
  const dropOther = !!resources.tools.disableCategories?.includes('other');
  if (!only) return dropOther ? [] : resources.mcp;
  const out: ResolvedResources['mcp'] = [];
  for (const s of resources.mcp) {
    if (dropOther) continue;
    const prefix = 'mcp__' + s.name + '__';
    const selected = only.filter((id) => id.startsWith(prefix));
    if (!selected.length) continue;
    if (s.transport !== 'http' || !s.url) {
      throw fault('UNSUPPORTED', 'Agy 外部 MCP 仅支持按服务移除；按名裁剪只能走全局配置，会影响所有账号会话');
    }
    let names: string[];
    try { names = (await httpMcpTools(ctx, s)).map(t => t.name); }
    catch (e) {
      if ((e as { code?: string }).code === 'EGRESS_BLOCKED') throw e;
      throw fault('UNSUPPORTED', 'Agy 外部 MCP 仅支持按服务移除；无法验证 only 覆盖整服，拒绝启动');
    }
    const all = names.map((name) => 'mcp__' + s.name + '__' + name);
    if (!all.length || !all.every((id) => only.includes(id))) {
      throw fault('UNSUPPORTED', 'Agy 外部 MCP 仅支持按服务移除；按名裁剪只能走全局配置，会影响所有账号会话');
    }
    out.push(s);
  }
  return out;
}
