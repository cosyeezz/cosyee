import { vaultTools } from '../../vault/mcp.js';
import type { RunnerInit } from '../../claude/runner.js';
import { bareToolName } from './toolNames.js';
import { randomBytes } from 'node:crypto';
import type { ToolProfile } from '@cosyee/shared';
import { listAgents } from '../../delegate/agents.js';
import {
  CosyeeMcp, DELEGATE_TOOL_NAMES, DELEGATE_TOOL_NAME, mcpForSession, registerSessionMcp,
} from '../../delegate/mcp.js';
import type { Json } from '../../transcript.js';
import type { SkillScope } from '../../systemPrompt/assemble.js';
import { kitTools, type KitCardHost } from './tools.js';

export interface EngineMcpOptions extends Omit<ConstructorParameters<typeof CosyeeMcp>[0], 'agents'> {
  gate?: (name: string, args: Json) => string | undefined;
  naming?: 'cc' | 'bare';
  profile: () => Pick<ToolProfile, 'disabledTools' | 'disabledAgents'>;
  vaultDeps?: RunnerInit['vaultDeps'];
  host: KitCardHost;
  immediate: boolean;
  intentTools: boolean;
  skills?: () => SkillScope;
}

const tokens = new Map<string, { sessionId: string; delegates: string[]; naming: 'cc' | 'bare'; gate?: EngineMcpOptions['gate']; profile: EngineMcpOptions['profile'] }>();
const sessions = new Map<string, () => void>();

export function registerEngineMcp(sessionId: string, opts: EngineMcpOptions) {
  const ctx = () => {
    const current = opts.ctx();
    return { ...current, agents: { ...current.agents, disabled: opts.profile().disabledAgents.delegate } };
  };
  const skills = opts.skills ?? (() => ctx().agents);
  const kit = kitTools(opts.host, skills, opts.immediate)
    .filter((t) => opts.intentTools || t.def.name !== 'confirm_intent');
  const vault = opts.vaultDeps ? vaultTools({ ...opts.vaultDeps, sessionId, immediate: opts.immediate }) : [];
  const handler = new CosyeeMcp({
    jobs: opts.jobs, ctx, agents: () => listAgents(ctx().agents),
    extra: [...kit, ...vault, ...(opts.extra ?? []).filter((t) => t.def.name !== 'confirm_intent')],
  });
  const token = randomBytes(32).toString('hex');
  sessions.get(sessionId)?.();
  const unregister = registerSessionMcp(sessionId, handler);
  const dispose = () => {
    if (!tokens.delete(token)) return;
    sessions.delete(sessionId);
    unregister();
  };
  sessions.set(sessionId, dispose);
  const delegates: string[] = [];
  tokens.set(token, { sessionId, delegates, gate: opts.gate, naming: opts.naming ?? 'cc', profile: opts.profile });
  return {
    token, dispose,
    delegateStart: (id: string) => delegates.push(id),
    toolEnd(id: string) {
      const index = delegates.indexOf(id);
      if (index >= 0) delegates.splice(index, 1);
    },
  };
}

const prefix = 'mcp__cosyee__';
const kitNames = new Set(['Skill', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode']);

function allowed(name: string, disabled: string[]) {
  const full = prefix + name;
  if (disabled.includes(name) || disabled.includes(full)) return false;
  return !DELEGATE_TOOL_NAMES.includes(full) ||
    (!disabled.includes(DELEGATE_TOOL_NAME) && !disabled.includes('delegate'));
}

export async function engineRpc(token: string, read: () => Promise<Json>) {
  const session = tokens.get(token);
  if (!session) return { status: 401, body: {} };
  const msg = await read();
  const handler = mcpForSession(session.sessionId);
  if (!handler || !tokens.has(token)) return { status: 401, body: {} };
  const { id, method } = msg;
  if (method === 'notifications/initialized') return { status: 202 };
  const error = (code: number, message: string) => ({
    status: 200, body: { jsonrpc: '2.0', id: id ?? null, error: { code, message } },
  });
  if (!['initialize', 'tools/list', 'tools/call'].includes(method)) return error(-32601, 'Method not found');
  if (typeof id !== 'string' && typeof id !== 'number') return error(-32600, 'Invalid Request');
  if (method === 'initialize') return { status: 200, body: await handler.handle(msg) };

  const profile = session.profile();
  if (method === 'tools/list') {
    const list = await handler.handle(msg);
    const tools = list.result.tools
      .filter((t: Json) => allowed(t.name, profile.disabledTools))
      .map((t: Json) => ({ ...t, name: session.naming === 'bare' || kitNames.has(t.name) ? t.name : prefix + t.name }));
    return { status: 200, body: { jsonrpc: '2.0', id, result: { tools } } };
  }

  // 直接调用也检查实时权限，不能依赖客户端刷新工具清单。
  const requested = msg.params?.name;
  if (typeof requested !== 'string') return error(-32602, 'Invalid tool name');
  const name = bareToolName(requested);
  const reason = session.gate?.(name, msg.params.arguments ?? {});
  if (reason) return { status: 200, body: { jsonrpc: '2.0', id, result: {
    isError: true, content: [{ type: 'text', text: reason }],
  } } };
  if (!allowed(name, profile.disabledTools)) return error(-32602, 'Unknown tool');
  const agent = msg.params.arguments?.agent;
  if (name === 'delegate' && typeof agent === 'string' &&
      profile.disabledAgents.delegate.some((a) => a.toLowerCase() === agent.trim().toLowerCase())) {
    return error(-32602, 'Agent disabled');
  }
  const params = { ...msg.params, name };
  if (name === 'delegate' && session.delegates.length) {
    const toolUseId = session.delegates.shift();
    params._meta = { 'cosyee/toolUseId': toolUseId, ...params._meta };
  }
  return { status: 200, body: await handler.handle({ ...msg, params }) };
}
