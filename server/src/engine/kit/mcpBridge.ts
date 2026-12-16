import { eagerBridgeTool } from './catalog.js';
import { vaultTools } from '../../vault/mcp.js';
import type { RunnerInit } from '../../claude/runner.js';
import { bareToolName } from './toolNames.js';
import { randomBytes } from 'node:crypto';
import { canonicalCosyeeToolName, type ToolProfile } from '@cosyee/shared';
import { listAgents } from '../../delegate/agents.js';
import {
  CosyeeMcp, DELEGATE_TOOL_NAMES, DELEGATE_TOOL_NAME, mcpForSession, registerSessionMcp,
} from '../../delegate/mcp.js';
import type { Json } from '../../transcript.js';
import type { SkillScope } from '../../systemPrompt/assemble.js';
import { kitTools, type KitCardHost } from './tools.js';

export interface EngineMcpOptions extends Omit<ConstructorParameters<typeof CosyeeMcp>[0], 'agents'> {
  gate?: (name: string, args: Json) => string | undefined;
  exposureEngine?: 'agy' | 'pi';
  naming?: 'cc' | 'bare';
  /** 启动期工具列表快照（用于 tools/list）；缺省时在 registerEngineMcp 调用瞬间深拷贝 opts.profile() */
  bootProfile?: Pick<ToolProfile, 'disabledTools' | 'disabledAgents'>;
  /** 实时执行权限（用于 tools/call） */
  profile: () => Pick<ToolProfile, 'disabledTools' | 'disabledAgents'>;
  /** 桥工具开始执行时回调，返回清理函数用于追踪 in-flight 运行态 */
  onToolStart?: (name: string) => () => void;
  vaultDeps?: RunnerInit['vaultDeps'];
  host: KitCardHost;
  immediate: boolean;
  intentTools: boolean;
  skills?: () => SkillScope;
}

type BridgeProfile = Pick<ToolProfile, 'disabledTools' | 'disabledAgents'>;

function cloneBridgeProfile(p: BridgeProfile): BridgeProfile {
  return {
    disabledTools: [...p.disabledTools],
    disabledAgents: {
      native: [...p.disabledAgents.native],
      delegate: [...p.disabledAgents.delegate],
    },
  };
}

const tokens = new Map<string, {
  sessionId: string;
  delegates: string[];
  exposureEngine?: EngineMcpOptions['exposureEngine'];
  naming: 'cc' | 'bare';
  gate?: EngineMcpOptions['gate'];
  bootProfile: BridgeProfile;
  profile: EngineMcpOptions['profile'];
  onToolStart?: EngineMcpOptions['onToolStart'];
  inFlight: Map<string, number>;
}>();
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
  const lockedBootProfile = cloneBridgeProfile(opts.bootProfile ?? opts.profile());
  const delegates: string[] = [];
  const inFlight = new Map<string, number>();
  tokens.set(token, {
    sessionId,
    delegates,
    gate: opts.gate,
    exposureEngine: opts.exposureEngine,
    naming: opts.naming ?? 'cc',
    bootProfile: lockedBootProfile,
    profile: opts.profile,
    onToolStart: opts.onToolStart,
    inFlight,
  });
  return {
    token, dispose,
    delegateStart: (id: string) => delegates.push(id),
    toolEnd(id: string) {
      const index = delegates.indexOf(id);
      if (index >= 0) delegates.splice(index, 1);
    },
    runningTools: () => [...inFlight.keys()],
  };
}

const prefix = 'mcp__cosyee__';
const kitNames = new Set(['Skill', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode']);

function allowed(name: string, disabled: readonly string[]) {
  const bare = bareToolName(name);
  const canon = canonicalCosyeeToolName(bare);
  const disabledCanon = new Set(disabled.map(canonicalCosyeeToolName));
  if (disabledCanon.has(canon)) return false;
  const full = prefix + bare;
  return !DELEGATE_TOOL_NAMES.includes(full) || !disabledCanon.has(DELEGATE_TOOL_NAME);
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

  // 发现与执行读写分离：tools/list 严格使用启动期 lockedBootProfile，保证存活期内工具定义稳定不变。
  if (method === 'tools/list') {
    const list = await handler.handle(msg);
    const tools = list.result.tools
      .filter((t: Json) => allowed(t.name, session.bootProfile.disabledTools))
      .map((t: Json) => {
        const name = session.naming === 'bare' || kitNames.has(t.name) ? t.name : prefix + t.name;
        const eager = eagerBridgeTool(name);
        if (session.exposureEngine === 'agy' && eager)
          return { ...t, name, _meta: { ...t._meta, 'antigravity/alwaysLoad': true } };
        if (session.exposureEngine === 'pi') return { ...t, name, exposure: eager ? 'direct' : 'deferred' };
        return { ...t, name };
      });
    return { status: 200, body: { jsonrpc: '2.0', id, result: { tools } } };
  }

  // tools/call 校验实时权限 liveProfile + gate，不能依赖客户端刷新工具清单。
  const profile = session.profile();
  const requested = msg.params?.name;
  if (typeof requested !== 'string') return error(-32602, 'Invalid tool name');
  const name = bareToolName(requested);
  const reason = session.gate?.(name, msg.params.arguments ?? {});
  if (reason) return { status: 200, body: { jsonrpc: '2.0', id, result: {
    isError: true, content: [{ type: 'text', text: reason }],
  } } };
  if (!allowed(name, profile.disabledTools)) {
    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: `Tool "${name}" is disabled.` }] },
      },
    };
  }
  const agent = msg.params.arguments?.agent;
  if (name === 'delegate' && typeof agent === 'string' &&
      profile.disabledAgents.delegate.some((a) => a.toLowerCase() === agent.trim().toLowerCase())) {
    return error(-32602, 'Agent disabled. Do not dispatch to disabled agents. Report the blocker if a required capability is unavailable.');
  }
  const params = { ...msg.params, name };
  if (name === 'delegate' && session.delegates.length) {
    const toolUseId = session.delegates.shift();
    params._meta = { 'cosyee/toolUseId': toolUseId, ...params._meta };
  }
  const canon = canonicalCosyeeToolName(name);
  session.inFlight.set(canon, (session.inFlight.get(canon) ?? 0) + 1);
  const finish = session.onToolStart?.(canon);
  try {
    return { status: 200, body: await handler.handle({ ...msg, params }) };
  } finally {
    const left = (session.inFlight.get(canon) ?? 1) - 1;
    if (left <= 0) session.inFlight.delete(canon);
    else session.inFlight.set(canon, left);
    finish?.();
  }
}
