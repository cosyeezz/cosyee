import { randomUUID } from 'node:crypto';
import { engineTools, canonicalCosyeeToolName, type EngineToolActivity, type MainEngineId, type SessionConfig } from '@cosyee/shared';
import { isDelegateBackendId } from '@cosyee/shared';
import { APPEND_ONLY_ERROR, RECORDED_REPLY } from '../../notes/prompts.js';
import type { RunnerInit } from '../../claude/runnerTypes.js';
import { SEARCH_TOOL_SPEC, type ToolResults } from '../../toolResults/index.js';
import { sessionSendOkText } from '../../collab/sessionMsg.js';
import { resolveSecretRequest, vaultTools } from '../../vault/mcp.js';
import { EngineFault, fault, type AccountGate, type CosyeeToolCall, type CosyeeToolResult, type HostServices,
  type CosyeeToolSpec, type ResourceRequest, type ResourceResolver } from '../contract.js';
import type { SessionCards } from '../consumers/cards.js';
import { bridgeId } from '../resources/catalog.js';
import { createResourceResolver } from '../resources/application.js';
import { toolAllowed } from '../resources/tools.js';
import { RuntimeGate } from '../runtime/gate.js';
import { claudeSdk, hostedDefinition, hostedPermission, hostRegistrations } from '../tools/hosted.js';
import { SUBAGENT_GUARDED_MAIN_TOOLS } from '../tools/registry.js';
import { permittedInMode } from '../resources/tools.js';
import { EngineTools, type ToolDefinition, type ToolScope } from '../tools/session.js';
import { appResources, liveDeny } from './appResources.js';
import { appDelegateContext } from './appToolsDelegate.js';
import { readToolOverrides, type ToolOverridesSnapshot } from '../../delegate/texts.js';
import { documentText, searchText, searchTool } from '../../capabilities/bridge.js';
import type { Operation } from '../../capabilities/activity.js';

import type { RunnerIdentity } from './localTypes.js';

export function runnerTools(identity: RunnerIdentity | undefined, current: () => boolean) {
  function denied(): never { throw fault('SESSION_CLOSED', '无法核实主会话身份'); }
  if (!identity) denied();
  if (identity.kind === 'ordinary') {
    let valid = true;
    const check = () => {
      try { if (valid && current() && identity.current() === true) return true; }
      catch { /* 缺少身份回查或归属不可读，不能按普通会话继续。 */ }
      return valid = false;
    };
    if (!check()) denied();
    return { check, hub: undefined, owner: undefined };
  }
  if (!current() || identity.kind !== 'owner' || identity.retired?.aborted !== false) denied();
  const registry = identity.registry;
  let active: AppHubTools | undefined;
  const check = () => current() && registry === identity.registry && !identity.retired.aborted;
  const hub: AppHubTools = Object.freeze<AppHubTools>({
    definitions: id => check() ? active?.definitions(id) ?? [] : [],
    authorize: ref => check() ? active?.authorize(ref) : undefined,
  });
  return { check, hub, owner: { identity, registry, check,
    bind(tools: AppHubTools) {
      if (!check() || active) denied();
      active = tools;
      return () => { if (active === tools) active = undefined; };
    },
  } };
}

export interface AssignmentInput {
  jobs: import('../../delegate/jobs.js').DelegateJobs;
  ctx: import('../../delegate/jobTypes.js').DelegateCtx;
}

export interface AppHubTools {
  /** 仅登记给管家主会话。撤权返回空清单，不回退普通资源。 */
  definitions(sessionId: string): readonly CosyeeToolSpec[];
  /** 由宿主核实原调用来自主会话，绑定原任务版本和稳定操作号。驱动编号仅供查证。 */
  authorize(ref: { sessionId: string; accountId: string; turnId: string; toolUseId: string; name: string }): {
    authorizedMain: true;
    operationId: string;
    execute(args: CosyeeToolCall['args'], signal: AbortSignal, input?: AssignmentInput): CosyeeToolResult | Promise<CosyeeToolResult>;
  } | undefined;
}

const hubName = /^(?:hub_[a-zA-Z0-9_]+|delegate(?:_send|_result|_stop)?)$/;
const hubIdentity = new Set(['sessionId', 'accountId', 'taskId', 'revision', 'role', 'authorizedMain', 'operationId',
  'turnId', 'toolUseId', 'subagent', 'handledLetterId', 'workspaceId']);

// 角色工具只使用封闭对象、数组和标量。逐层拒绝夹带的身份字段，业务值由角色端校验。
function hubFields(value: unknown, schema: unknown): boolean {
  if (!schema || typeof schema !== 'object') return false;
  if (Array.isArray(value)) return 'items' in schema && value.every(item => hubFields(item, schema.items));
  if (value === null || typeof value !== 'object') return true;
  if (Object.getPrototypeOf(value) !== Object.prototype || !('properties' in schema)) return false;
  const props = schema.properties as Record<string, unknown>;
  return !!props && Object.entries(value).every(([key, item]) => !hubIdentity.has(key) && Object.hasOwn(props, key) && hubFields(item, props[key]));
}

export interface AppToolContext {
  hub?: AppHubTools;
  engine: MainEngineId;
  init: RunnerInit & { capabilities?: import('../../capabilities/session.js').CapabilitySession };
  accountId: string;
  nativeId?: string;
  onNativeId(id: string): void;
  config?(): SessionConfig;
  /** 拼好系统提示时上报所用的权限模式 */
  onPromptMode?(mode: string | undefined): void;
  deny?(): readonly string[];
  intent?(text: string, toolUseId: string | undefined, signal: AbortSignal): ReturnType<SessionCards['intent']>;
  requestCompaction?(focus: string): string | undefined;
}

export interface AppToolOptions {
  gate?: AccountGate;
  activity?(sessionId: string, event: EngineToolActivity): void;
  /** 回查被截短的工具结果 */
  recall?: ToolResults['recall'];
}

function text(value: string, isError = false): CosyeeToolResult {
  return { content: [{ type: 'text', text: value }], ...(isError ? { isError } : {}) };
}

function cancelled() { return fault('CANCELLED', '工具请求已取消'); }

// 只捕获本次 add 返回的卡号。不能按会话或 itemId 取消其他并发请求。
async function vaultCall(deps: NonNullable<RunnerInit['vaultDeps']>, call: CosyeeToolCall, signal: AbortSignal, op?: Operation) {
  let id: string | undefined;
  const cards = new Proxy(deps.cards, {
    get(target, key) {
      if (key !== 'add') return Reflect.get(target, key);
      const add: typeof target.add = (session, data) => {
        const card = target.add(session, data);
        if (card.kind === 'secret') { id = card.id; op?.waiting(); }
        return card;
      };
      return add;
    },
  });
  const tool = vaultTools({ ...deps, cards, sessionId: call.sessionId, immediate: false }).find(t => t.def.name === call.name);
  if (!tool) throw fault('UNSUPPORTED', '未知隐私工具');
  const pending = tool.call(call.args, { toolUseId: call.toolUseId });
  if (!id) return await pending as CosyeeToolResult;
  const cardId = id;
  let cleanup: Promise<unknown> | undefined;
  const abort = () => { cleanup = resolveSecretRequest(cardId, null); };
  if (signal.aborted) abort();
  else signal.addEventListener('abort', abort, { once: true });
  try { return await pending as CosyeeToolResult; }
  finally { signal.removeEventListener('abort', abort); await cleanup; }
}

async function intent(c: AppToolContext, call: CosyeeToolCall, signal: AbortSignal, op?: Operation) {
  const value = call.args.understanding;
  if (typeof value !== 'string' || !value.trim()) return text('understanding 不能为空。', true);
  if (!c.intent) throw fault('UNSUPPORTED', '意图确认不可用');
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(cancelled());
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    const result = await Promise.race([stopped, c.intent(value.trim(), call.toolUseId, signal)]);
    op?.answered(result.outcome);
    switch (result.outcome) {
      case 'confirmed': return text('confirmed：用户确认，按以上理解执行。');
      case 'timeout': return text('timeout：倒计时结束用户未反馈，按以上理解执行。');
      case 'corrected': return text(`corrected：用户纠正如下，按纠正执行：\n${result.text}`);
      case 'cancelled': return text('cancelled：本轮已中断。');
    }
  } finally { signal.removeEventListener('abort', abort); }
}

function decision(init: RunnerInit, call: CosyeeToolCall) {
  const sessionId = init.sessionId;
  if (call.sessionId !== sessionId) throw fault('SESSION_CLOSED', '纪要会话归属不符');
  const args = call.args ?? {};
  if (Object.keys(args).some(key => key !== 'text')) return text(APPEND_ONLY_ERROR, true);
  if (typeof args.text !== 'string') return text('text 必须是字符串', true);
  if (init.decisions) return init.decisions.record_decision(call, sessionId);
  const store = init.decisionStore;
  if (!store) throw fault('UNSUPPORTED', '纪要存储不可用');
  const result = store.append(sessionId, args.text, init.now?.() ?? Date.now());
  if (!result.ok) return text(result.error, true);
  init.hooks.onDecisions?.(result.items);
  return text(RECORDED_REPLY);
}

export function createAppTools(options: AppToolOptions = {}) {
  const gate = options.gate ?? new RuntimeGate();
  type Entry = { execution?: ReturnType<typeof runnerTools>; context: AppToolContext; hub?: AppHubTools; stop: AbortController; request?: ResourceRequest; checklist: boolean;
    enabled?: Set<string>; only?: string[]; tools?: EngineTools; resolving?: ResourceRequest;
    /** 进程/会话内冻结的 tools.json 覆盖与来源标记：首次解析读一次，会话中途改文件不破坏提示词缓存也不重复上报 */
    toolOverrides?: ToolOverridesSnapshot;
    accountId: string; engine: AppToolContext['engine']; cwd: string; dir?: string | null };
  const sessions = new Map<string, Entry>();
  function register(context: AppToolContext, execution?: ReturnType<typeof runnerTools>) {
    if (execution && (!execution.check() || context.hub !== execution.hub)) throw fault('SESSION_CLOSED', '主会话已失效');
    const { init, engine, accountId } = context;
    const id = init.sessionId;
    if (!id.trim() || !accountId.trim() || !init.cwd.trim() || (init.account && init.account.id !== accountId)) {
      throw fault('INVALID_ARGUMENT', '会话或账号归属不符');
    }
    if (sessions.has(id)) throw fault('CONFLICT', '会话已登记');
    const entry: Entry = { execution, context, hub: context.hub, engine, accountId, cwd: init.cwd, dir: init.account?.dir,
      stop: new AbortController(), checklist: false };
    sessions.set(id, entry);
    return () => {
      if (sessions.get(id) !== entry) return;
      sessions.delete(id);
      init.decisions?.resetCycle(id);
      entry.tools?.close();
      entry.stop.abort();
    };
  }
  function owner(id?: string) {
    const entry = id && sessions.get(id);
    if (!entry) throw fault('SESSION_CLOSED', '会话未登记');
    const { init, accountId, engine } = entry.context;
    if (entry.execution && !entry.execution.check()) throw fault('SESSION_CLOSED', '主会话已失效');
    if (entry.context.hub !== entry.hub || init.sessionId !== id || accountId !== entry.accountId || engine !== entry.engine || init.cwd !== entry.cwd ||
      init.account?.dir !== entry.dir || (init.account && init.account.id !== accountId)) {
      throw fault('SESSION_CLOSED', '会话归属已变更');
    }
    return entry;
  }
  const scope = (entry: Entry): ToolScope => ({
    engine: 'claude', sessionId: entry.context.init.sessionId, accountId: entry.accountId, cwd: entry.cwd,
  });
  // 只在生成启动资源时固定 SDK 清单。只读目录查询不应覆盖在途会话的许可。
  const staged = new WeakMap<ResourceRequest, ToolDefinition[]>();
  const worker = (r: ResourceRequest) => isDelegateBackendId(r.type) && r.spec.origin.source !== 'user';
  const resolver = createResourceResolver(r => {
    if (worker(r)) {
      // Engine.open resolves the policy before allocating a session id. No parent tools are available here.
      if (r.spec.policy.interactive || !r.accountId || r.policy?.mcp?.add?.length || Object.values(r.policy?.skills ?? {}).some(m => m !== 'off')) {
        throw fault('UNSUPPORTED', '委派资源缺少可信授权');
      }
      const peer = r.spec.origin.source === 'peer';
      if (!peer && (r.spec.persistence === 'ephemeral') !== (r.spec.launch.pool === 'text')) throw fault('UNSUPPORTED', '会话用途与存储方式不符');
      return { configDir: null, definitions: peer && options.recall ? [SEARCH_TOOL_SPEC] : [],
        policy: { ...r.policy, tools: { ...r.policy?.tools, unattended: true } }, prompt: () => '' };
    }
    const entry = owner(r.sessionId);
    const hub = entry.hub;
    if (hub && (engineTools(entry.engine).route !== 'sdk' || r.spec.persistence !== 'durable')) {
      throw fault('UNSUPPORTED', '管家工具仅支持持久主会话');
    }
    const overrides = hub || r.spec.persistence === 'ephemeral' || r.spec.origin.source !== 'user' ? undefined : (entry.toolOverrides ??= readToolOverrides());
    const local = appResources(hub ? { ...entry.context, hubRoleTools: id => hub.definitions(id) ?? [] } : entry.context,
      r, !!options.recall, overrides);
    const defs = staged.get(r);
    const caps = entry.context.init.capabilities;
    if (!hub && caps && entry.resolving === r && r.spec.persistence === 'durable') {
      caps.offer(local.definitions, local.pluginDir ?? undefined);
      local.definitions = local.definitions.filter(d => caps.toolMode(d.name) !== 'disabled');
    }
    if (!defs) return local;
    defs.push(...local.definitions.map((spec): ToolDefinition => {
      if (!hub) return hostedDefinition(spec);
      if (!hubName.test(spec.name)) throw fault('INVALID_ARGUMENT', '管家工具名称无效');
      return { ...spec, source: 'cosyee', mode: 'resident', permission: 'write', mainOnly: true };
    }));
    const registrations = hostRegistrations(scope(entry), claudeSdk, defs, local.policy.tools ?? {}, local.policy.mcp?.remove);
    local.definitions = registrations.flatMap(t => t.definition ? [t.definition] : []);
    return local;
  });
  function mode(entry: Entry) {
    if (entry.request?.permissionMode === 'plan') return 'plan';
    const { context: c } = entry;
    return (c.config?.() ?? c.init.config).permissionMode;
  }
  function sessionTools(entry: Entry, definitions: ToolDefinition[]) {
    const bound = scope(entry);
    return new EngineTools({
      scope: bound, driver: claudeSdk,
      current: () => {
        if (owner(bound.sessionId) !== entry) return;
        const { context: c, request, only } = entry;
        if (!request || !only) return;
        return { ...bound, policy: { only, disable: liveDeny(c) },
          permissionMode: mode(entry) };
      },
      activity: e => options.activity?.(bound.sessionId, e),
    }, definitions);
  }
  const resources: ResourceResolver = {
    ...resolver,
    liveInventoryOnly: true,
    async tools(r, seen) {
      if (worker(r)) return resolver.tools(r, seen);
      const entry = owner(r.sessionId);
      const list = await resolver.tools(r, seen);
      if (!entry.tools || engineTools(r.type).route !== 'sdk') return list;
      if (owner(r.sessionId) !== entry) throw fault('SESSION_CLOSED', '会话已更换');
      const ids = seen?.mcp.find(s => s.name === 'cosyee')?.toolIds;
      const statuses = new Map(entry.tools.status({ registered: ids && new Set(ids) }).map(t => [t.id, t]));
      return list.map(item => {
        const state = item.source === 'cosyee' && statuses.get(item.id);
        if (!state) return item;
        const enabled = item.enabled && state.enabled;
        return { ...item, enabled, permission: state.permission, mode: enabled ? state.mode : 'disabled' as const,
          registered: state.registered, ...(!enabled && (state.registered || item.visible) && { inactive: true as const }) };
      });
    },
    async resolve(r) {
      if (worker(r)) return resolver.resolve(r);
      const entry = owner(r.sessionId);
      const request = { ...r, policy: structuredClone(r.policy) };
      const defs = engineTools(entry.engine).route === 'sdk' ? [] as ToolDefinition[] : undefined;
      if (defs) staged.set(request, defs);
      entry.resolving = request;
      try {
        const result = await resolver.resolve(request);
        if (owner(request.sessionId) !== entry) throw fault('SESSION_CLOSED', '会话已更换');
        if (entry.resolving !== request) throw fault('CONFLICT', '已有更新的工具配置');
        const previous = { request: entry.request, enabled: entry.enabled, only: entry.only };
        entry.request = request;
        entry.enabled = new Set(result.resources.cosyeeTools.map(tool => tool.name));
        entry.only = entry.hub ? [...entry.enabled].map(bridgeId) : [...entry.enabled];
        try {
          if (defs) {
            if (entry.tools) entry.tools.replaceDefinitions(defs);
            else entry.tools = sessionTools(entry, defs);
          }
          if (!entry.hub && request.spec.persistence === 'durable') entry.context.init.capabilities?.boot(
            [...entry.enabled], result.resources.skills.map(skill => skill.name));
        } catch (error) {
          Object.assign(entry, previous);
          throw error;
        }
        return result;
      } finally {
        staged.delete(request);
        if (entry.resolving === request) entry.resolving = undefined;
      }
    },
  };
  const api: HostServices['api'] = async id => {
    const entry = owner(id);
    if (entry.hub || !entry.request || entry.request.spec.persistence === 'ephemeral') throw fault('UNSUPPORTED', '会话未启用技能接口');
    const env = entry.context.init.extraEnv?.();
    if (env?.COSYEE_SESSION_ID !== undefined && env.COSYEE_SESSION_ID !== id) throw fault('SESSION_CLOSED', '接口归属不符');
    if (!env?.COSYEE_API_URL || !env.COSYEE_AGENT_TOKEN) throw fault('UNSUPPORTED', '未配置技能接口');
    return { url: env.COSYEE_API_URL, token: env.COSYEE_AGENT_TOKEN };
  };
  async function dispatch(entry: Entry, call: CosyeeToolCall, signal: AbortSignal, op?: Operation): Promise<CosyeeToolResult> {
    const { context: c, request } = entry;
    const { init } = c;
    const { sessionId, args, name, toolUseId } = call;
    const disable = liveDeny(c);
    if (!request || !entry.enabled?.has(name) ||
      !toolAllowed({ disable }, name)) throw fault('UNSUPPORTED', '工具未启用');
    // 所有到达原宿主分发点的写操作都执行同一检查，不能只依赖驱动的类别门禁。
    const permission = hostedPermission(name);
    if (permission && !permittedInMode(mode(entry), permission)) throw fault('UNSUPPORTED', '计划模式禁止写操作');
    if (call.subagent && SUBAGENT_GUARDED_MAIN_TOOLS.has(name)) {
      return text(`${name} 只能在主会话调用，不能在子代理中调用。`, true);
    }
    if (signal.aborted) throw cancelled();
    if (entry.hub || /^hub_[a-zA-Z0-9_]+$/.test(name)) {
      const { hub } = entry;
      const turnId = call.turnId;
      if (!hub || !hubName.test(name) || call.subagent !== false || !turnId?.trim() || !toolUseId?.trim() ||
          !permittedInMode(mode(entry), 'write') || !toolAllowed({ disable }, bridgeId(name))) {
        throw fault('UNSUPPORTED', '管家工具未授权');
      }
      const spec = hub.definitions(sessionId)?.find(t => t.name === name);
      if (!spec || !args || Array.isArray(args) || typeof args !== 'object' || !hubFields(args, spec.inputSchema)) {
        throw fault('UNSUPPORTED', '管家工具或参数无效');
      }
      const grant = hub.authorize({ sessionId, accountId: entry.accountId, turnId, toolUseId, name });
      if (grant?.authorizedMain !== true || !grant.operationId?.trim()) throw fault('UNSUPPORTED', '无法核实管家调用');
      if (name.startsWith('delegate')) {
        if (!init.delegateJobs || request.policy?.readOnly) throw fault('UNSUPPORTED', '未绑定原委派实例');
        return grant.execute(args, signal, { jobs: init.delegateJobs, ctx: appDelegateContext(init, c.config?.() ?? init.config) });
      }
      return grant.execute(args, signal);
    }
    switch (name) {
      case searchTool.name:
        if (!init.capabilities || call.subagent) break;
        return text(await searchText(init.capabilities, args, signal));
      case 'Skill': {
        if (engineTools(c.engine).route === 'sdk' || typeof args.skill !== 'string' || !args.skill.trim()) return text('技能不存在或未启用', true);
        if (init.capabilities) {
          if (call.subagent) break;
          return text(documentText(init.capabilities, args));
        }
        const hit = await resources.skillContent!(request, args.skill, 'model');
        return hit ? text(`Base directory for this skill: ${hit.dir.replaceAll('\\', '/')}\n\n${hit.body}`) : text('技能不存在或未启用', true);
      }
      case 'delegate': case 'delegate_send': case 'delegate_stop': case 'delegate_result': case 'delegate_agents': {
        if (!init.delegateJobs) break;
        const config = c.config?.() ?? init.config;
        const parent = request.permissionMode === 'plan' ? { ...config, permissionMode: 'plan' as const } : config;
        // Local stop handle for the delegates list only. Never synthesize a native tool event.
        const controlId = engineTools(c.engine).route !== 'sdk' && name === 'delegate' && !(typeof toolUseId === 'string' && toolUseId.trim())
          ? 'host-delegate-' + randomUUID() : toolUseId ?? '';
        return await init.delegateJobs.callTool(name, args, appDelegateContext(init, parent), controlId, signal) as CosyeeToolResult;
      }
      case 'session_send': {
        if (!init.sessionSend) break;
        const result = await init.sessionSend(sessionId, args);
        return result.ok ? text(sessionSendOkText(result)) : text(result.error, true);
      }
      case 'confirm_intent':
        if (c.intent && typeof args.understanding === 'string' && args.understanding.trim()) op?.waiting();
        return intent(c, call, signal, op);
      case 'tool_result_search':
        if (!options.recall) break;
        return options.recall(call, { signal });
      case 'record_decision':
        return decision(init, call);
      case 'request_compaction': {
        if (!init.decisions || !c.requestCompaction) break;
        const result = init.decisions.request_compaction(call);
        // 首次调用即登记安全点压缩，后续调用更新重点。
        const blocked = c.requestCompaction(init.decisions.takeCompactRequest(sessionId) ?? '');
        if (!blocked) return result;
        // 登记被拒时返回实际原因，不回受理提示。
        init.decisions.resetCycle(sessionId);
        return text(blocked, true);
      }
      case 'vault_save': case 'vault_get': case 'vault_search': case 'vault_request_secret':
        if (init.vaultDeps) return vaultCall(init.vaultDeps, call, signal, op);
    }
    throw fault('UNSUPPORTED', '未提供此宿主工具');
  }
  /** 模型只看到统一的失败文字，真正原因记在服务端日志；不写参数，里面可能有隐私内容。 */
  async function execute(entry: Entry, call: CosyeeToolCall, signal: AbortSignal) {
    try { return await run(entry, call, signal); }
    catch (error) {
      if (!(error instanceof EngineFault) && !signal.aborted) {
        console.warn('[engine] 宿主工具执行出错', call.name, error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
  }
  function run(entry: Entry, call: CosyeeToolCall, signal: AbortSignal) {
    const caps = entry.context.init.capabilities;
    if (entry.hub || !caps) return dispatch(entry, call, signal);
    if (call.name === searchTool.name || call.name === 'Skill') {
      if (!caps.permitsTool(call.name)) throw fault('UNSUPPORTED', '入口未启用');
      return dispatch(entry, call, signal);
    }
    return caps.invoke(call.name, signal, (live, op) => dispatch(entry, call, live, op));
  }
  const callTool: HostServices['callTool'] = async (call, o) => {
    const entry = owner(call.sessionId);
    if (entry.hub) {
      const name = call.name.replace(/^mcp__cosyee__/, '');
      if (!hubName.test(name)) throw fault('UNSUPPORTED', '管家会话不提供此工具');
      call = { ...call, name };
    }
    if (engineTools(entry.engine).route === 'sdk') {
      if (!entry.tools || !entry.enabled?.has(call.name)) throw fault('UNSUPPORTED', '工具未启用');
      return entry.tools.invoke<CosyeeToolResult>({
        id: entry.hub ? bridgeId(call.name) : canonicalCosyeeToolName(call.name), toolUseId: call.toolUseId, turnId: call.turnId, signal: o?.signal, subagent: call.subagent,
      }, signal => execute(entry, call, signal));
    }
    const signal = o?.signal ? AbortSignal.any([entry.stop.signal, o.signal]) : entry.stop.signal;
    if (signal.aborted) throw cancelled();
    const result = await execute(entry, call, signal);
    if (signal.aborted) throw cancelled();
    return result;
  };
  function inspect(sessionId: string, expected?: AppToolContext) {
    if (expected && sessions.get(sessionId)?.context !== expected) return;
    const tools = owner(sessionId).tools;
    return tools && { tools: tools.status(), running: tools.running(), driver: { ...claudeSdk } };
  }
  function refreshPermissions(sessionId: string, expected: AppToolContext) {
    if (sessions.get(sessionId)?.context !== expected) return;
    owner(sessionId).tools?.refreshPermissions();
  }
  function recordAllowed(c: AppToolContext): boolean {
    const entry = sessions.get(c.init.sessionId);
    if (!entry || entry.context !== c || entry.request?.spec.persistence !== 'durable' || !entry.enabled?.has('record_decision')) return false;
    try {
      return toolAllowed({ disable: liveDeny(c) }, 'record_decision') &&
        c.init.capabilities?.toolMode('record_decision') !== 'disabled';
    } catch { return false; } // 已失效的能力会话不能提供原件位置。
  }
  return { resources, gate, callTool, api, register, inspect, refreshPermissions, recordAllowed };
}
