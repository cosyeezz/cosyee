import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { McpServerSpec } from '@cosyee/shared';
import { discoverMcp } from '../../capabilities/mcpClient.js';
import type { McpConnection } from '../../capabilities/mcpConnection.js';
import { connectProcess } from '../../capabilities/mcpProcess.js';
import { connectWeb } from '../../capabilities/mcpWeb.js';
import { fault, resolvedTools, type CapabilityToolSpec, type CosyeeToolCall, type CosyeeToolResult,
  type DriverContext, type DriverInventory, type DriverSession, type DriverStart, type EngineDriver,
  type ResolvedResources } from '../contract.js';
import { currentStartSignal } from '../shared/startScope.js';
import { bindApprovalPolicy, bindInvocation } from './invocation.js';
import { agentToolInScope, effectivePolicy, toolAllowed, toolCategory } from './tools.js';

const denied = (): CosyeeToolResult => ({ isError: true, content: [{type:'text', text:'工具当前不可用'}] });
const key = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, '_');
const prefix = (name: string) => `mcp__${key(name)}__`;
const bridge = prefix('cosyee');
function privateValues(spec: McpServerSpec) {
  const sensitive = /token|secret|pass(?:word|wd)?|auth|key|cookie|credential|signature|^sig$|^code$/i;
  const values: string[] = [];
  function address(raw: string) {
    if (!/^https?:\/\//i.test(raw)) return;
    values.push(raw);
    if (!URL.canParse(raw)) return;
    const url = new URL(raw);
    for (const part of [url.username, url.password]) {
      if (!part) continue;
      values.push(part);
      try { values.push(decodeURIComponent(part)); } catch { /* malformed escape: keep the literal */ }
    }
    for (const [key,value] of url.searchParams) {
      if (sensitive.test(key) || value.length >= 8) values.push(value, encodeURIComponent(value));
    }
  }
  if (spec.transport === 'stdio') {
    for (const [key,value] of Object.entries(spec.env ?? {})) {
      if (sensitive.test(key) || value.length >= 8) values.push(value);
      address(value);
    }
    const args = spec.args ?? [];
    for (let i = 0; i < args.length; i++) {
      const match = /^--?([\w-]+)(?:=(.*))?$/.exec(args[i]);
      address(match?.[2] ?? args[i]);
      if (match && sensitive.test(match[1])) values.push(match[2] ?? args[i + 1] ?? '');
    }
    return values;
  }
  address(spec.url);
  for (const [header,value] of Object.entries(spec.headers ?? {})) {
    if (/authorization|cookie|token|key|secret/i.test(header)) values.push(value, value.replace(/^(?:Bearer|Basic)\s+/i,''));
    else if (value.length >= 8 && !/^(?:accept|content-type|user-agent)$/i.test(header)) values.push(value);
  }
  return values;
}
function withoutSources(r: ResolvedResources) {
  const tools = publicPolicy(r.tools);
  if (!r.mcp.length && tools === r.tools) return r;
  return bindApprovalPolicy({...r, mcp:[], tools}, r.tools);
}
function publicPolicy<T extends ResolvedResources['tools']>(policy: T) {
  const visible = (id: string) => !id.startsWith('mcp__') || id.startsWith(bridge);
  if ((!policy.only || policy.only.every(visible)) && (!policy.disable || policy.disable.every(visible))) return policy;
  return {...policy, ...(policy.only && {only:policy.only.filter(visible)}),
    ...(policy.disable && {disable:policy.disable.filter(visible)})};
}
type Source = { spec: McpServerSpec; needsAuth?: boolean; controller: AbortController; connection?: McpConnection;
  client?: Awaited<ReturnType<typeof discoverMcp>>; stopping?: Promise<void> };
type Route = { source: Source; original: string; id: string; tool: CapabilityToolSpec; disabled: boolean };

function stop(source: Source) {
  source.controller.abort();
  if (source.connection) source.stopping ??= source.connection.close().catch(() => {});
  return source.stopping;
}

// Bind methods to the original object: some adapters use class instances with private fields.
function override<T extends object>(base: T, changes: Partial<T>): T {
  // 描述符读写也必须落在包装层，否则用 defineProperty 包装 start 会改写底层方法并重入租约申请。
  const owner = (key: PropertyKey) => Object.hasOwn(changes, key) ? changes : base;
  return new Proxy(base, {
    getOwnPropertyDescriptor: (_, key) => Reflect.getOwnPropertyDescriptor(owner(key), key),
    defineProperty: (_, key, descriptor) => Reflect.defineProperty(owner(key), key, descriptor),
    set: (_, key, value) => Reflect.set(owner(key), key, value),
    get(target, property) {
      if (Object.hasOwn(changes, property)) return Reflect.get(changes, property);
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** One lease per driver launch. A configuration change can narrow a lease, never retarget it. */
class Lease {
  readonly routes = new Map<string, Route>();
  readonly sources: Source[] = [];
  readonly restricted: DriverInventory['mcp'] = [];
  readonly calls = new Set<string>();
  private readonly boot: ResolvedResources;
  private readonly lifetime = new AbortController();
  private current: ResolvedResources;
  private ready = false;
  constructor(readonly start: DriverStart) {
    this.boot = this.current = structuredClone(start.resources);
  }
  private permits(resources: ResolvedResources, route: Route) {
    const p = effectivePolicy(resources.tools, !this.start.spec.policy.interactive);
    const {tool, id} = route;
    return !route.source.controller.signal.aborted && !route.disabled && agentToolInScope(this.start.spec, route.original) &&
      toolAllowed(p, id, tool.category, false, route.original) &&
      toolAllowed({...p, only: undefined}, bridge + tool.name, tool.category, false, tool.name);
  }
  async open(ctx: DriverContext) {
    const starting = currentStartSignal();
    starting?.throwIfAborted();
    const {mcp, tools} = this.boot;
    if (this.start.spec.policy.readOnly) return;
    const names = new Set(['cosyee']);
    for (const spec of mcp) {
      const name = key(spec.name);
      // The legacy policy ID uses the first double underscore as a delimiter.
      if (name.includes('__') || name.endsWith('_')) {
        this.restricted.push({name:spec.name, source:'session', state:'failed', toolIds:[], error:'来源名与工具标识分隔符冲突，请重命名来源'});
        continue;
      }
      if (!name || names.has(name)) throw fault('INVALID_ARGUMENT', '工具来源名称冲突');
      names.add(name);
      if (tools.only && !tools.only.some(id => id.startsWith(prefix(name)) && toolAllowed(tools,id,toolCategory(id),false,id.slice(prefix(name).length)))) continue;
      this.sources.push({ spec, controller: new AbortController() });
    }
    const queue = [...this.sources];
    const worker = async () => {
      while (queue.length && !this.lifetime.signal.aborted && !starting?.aborted) {
        const source = queue.shift()!;
        const {spec, controller} = source;
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000), ...(starting ? [starting] : [])]);
        try {
          source.connection = spec.transport === 'stdio'
            ? await connectProcess(spec, ctx, this.start.cwd, this.start.account.unset ?? [], signal)
            : await connectWeb(spec, ctx.fetch, signal, () => { source.needsAuth = true; void stop(source); });
          signal.throwIfAborted();
          source.connection.onToolsChanged?.(() => { void stop(source); });
          source.client = await discoverMcp(source.connection, signal, privateValues(spec));
          signal.throwIfAborted();
        } catch { await stop(source); }
      }
    };
    await Promise.all(Array.from({length: Math.min(6, queue.length)}, worker));
    starting?.throwIfAborted();
    this.lifetime.signal.throwIfAborted();
    const reserved = new Set(resolvedTools(this.boot).map(t => t.name));
    const counts = new Map<string, number>();
    for (const source of this.sources) for (const t of source.client?.tools ?? []) {
      counts.set(t.name, (counts.get(t.name) ?? 0) + 1);
    }
    for (const source of this.sources) for (const t of source.client?.tools ?? []) {
      const id = prefix(source.spec.name) + t.name;
      const category = toolCategory(id);
      // Never let a server claim a native, built-in or protocol-reserved identity.
      const suffix = createHash('sha256').update(JSON.stringify([source.spec.name,t.name])).digest('hex').slice(0,12);
      const safe = /^[a-z][a-z0-9_-]{0,63}$/.test(t.name) && !t.name.startsWith('mcp__') && category === 'other';
      const name = safe && !reserved.has(t.name) && counts.get(t.name) === 1 ? t.name : `tool_${key(t.name).slice(0,43)}_${suffix}`;
      if (reserved.has(name) || (name !== t.name && counts.has(name))) throw fault('INVALID_ARGUMENT', '公开工具名冲突');
      reserved.add(name);
      const route = {source, original:t.name, id, tool:{...t, name, category}, disabled:false};
      route.disabled = !this.permits(this.boot, route);
      this.routes.set(name, route);
    }
    this.ready = true;
  }
  project(r: ResolvedResources): ResolvedResources {
    this.current = structuredClone(r);
    const tools = [...resolvedTools(r)];
    const policy = publicPolicy(r.tools);
    const only = policy.only?.slice();
    for (const source of this.sources) {
      if (!isDeepStrictEqual(r.mcp.filter(m => m.name === source.spec.name), [source.spec])) void stop(source);
    }
    for (const [name, route] of this.routes) {
      if (tools.some(t => t.name === name)) throw fault('INVALID_ARGUMENT','公开工具名冲突');
      if (!this.permits(this.current, route)) { route.disabled = true; continue; }
      tools.push(structuredClone(route.tool));
      only?.push(bridge + name);
    }
    return {...r, mcp:[], cosyeeTools:tools, tools:only ? {...policy, only} : policy};
  }
  needsRestart(r: ResolvedResources) {
    if (this.start.spec.policy.readOnly) return false;
    return r.mcp.some(spec => {
      const source = this.sources.find(s => s.spec.name === spec.name);
      if (!source) return !r.tools.only || r.tools.only.some(id => id.startsWith(prefix(spec.name)) &&
        toolAllowed(r.tools,id,toolCategory(id),false,id.slice(prefix(spec.name).length)));
      return source.controller.signal.aborted;
    });
  }
  async call(ctx: DriverContext, call: CosyeeToolCall, signal?: AbortSignal) {
    const route = this.routes.get(call.name);
    if (call.sessionId !== this.start.sessionId || !this.ready || !route || !this.permits(this.current, route) || !route.source.client || signal?.aborted ||
        !call.turnId || call.subagent || this.lifetime.signal.aborted) return denied();
    if (!call.toolUseId) return denied();
    const id = JSON.stringify([call.turnId,call.toolUseId]);
    if (id) {
      if (this.calls.has(id) || this.calls.size >= 65536) return denied();
      this.calls.add(id);
    }
    const timeout = AbortSignal.timeout(120000);
    const abort = AbortSignal.any([route.source.controller.signal, timeout, ...(signal ? [signal] : [])]);
    const epoch = this.start.capabilityEpoch;
    if (!epoch) return denied();
    const authorized = async () => {
      if (abort.aborted || !this.permits(this.current, route)) return false;
      let cancel!: () => void;
      const cancelled = new Promise<false>(resolve => { cancel = () => resolve(false); });
      abort.addEventListener('abort', cancel, {once:true});
      try {
        const check = ctx.host.call('capability.active', {epoch, turnId:call.turnId, source:route.source.spec.name,
          name:route.original, alias:route.tool.name}, {sessionId:call.sessionId,signal:abort});
        return await Promise.race([check, cancelled]) === true && !abort.aborted && this.permits(this.current, route);
      } catch { return false; }
      finally { abort.removeEventListener('abort', cancel); }
    };
    if (!await authorized()) return denied();
    const result = await route.source.client.call(route.original, call.args, abort);
    const allowed = await authorized();
    const outcome = timeout.aborted ? 'timeout' : signal?.aborted ? 'cancelled' : !allowed ? 'revoked' : result.isError ? 'failed' : 'completed';
    ctx.log('debug','Capability invocation', {sessionId:call.sessionId, turnId:call.turnId, outcome,
      execution: outcome === 'completed' ? 'confirmed' : 'unknown'});
    return allowed ? result : {isError:true, content:[{type:'text' as const, text:'无法确认工具执行结果，请先核实操作状态，不要自动重试。'}]};
  }
  inventory(seen: DriverInventory): DriverInventory {
    const tools = seen.tools.flatMap(t => {
      const route = this.routes.get(t.id.startsWith(bridge) ? t.id.slice(bridge.length) : '');
      if (!route) return [t];
      return this.permits(this.current, route) ? [{...t, id:route.id, name:route.original, source:'mcp' as const, server:route.source.spec.name}] : [];
    });
    const mcp = seen.mcp.map(s => ({...s,toolIds:s.toolIds.filter(id => !id.startsWith(bridge) || !this.routes.has(id.slice(bridge.length)))}));
    for (const s of this.sources) mcp.push({name:s.spec.name, source:'session', state:s.needsAuth ? 'needs-auth' : s.controller.signal.aborted ? 'failed':'connected',
      toolIds:tools.filter(t => t.server === s.spec.name).map(t => t.id)});
    return {tools,mcp:[...mcp,...this.restricted]};
  }
  async close() {
    this.ready = false;
    this.lifetime.abort();
    await Promise.all(this.sources.map(stop));
  }
}

/** Installed at the execution site, before the adapter. Discovery never runs for an idle inventory. */
export async function capabilityDriver(ctx: DriverContext, create: (ctx:DriverContext) => Promise<EngineDriver>): Promise<EngineDriver> {
  const leases = new Map<string, Lease>();
  const driver = await create(ctx);
  function project(lease: Lease, resources: ResolvedResources) {
    return bindInvocation(lease.project(resources), (call, options, rpcId) => {
      if (leases.get(call.sessionId) !== lease) return Promise.resolve(denied());
      if (lease.routes.has(call.name)) {
        const valid = typeof rpcId === 'string' || Number.isSafeInteger(rpcId);
        const toolUseId = call.toolUseId || (valid ? `rpc:${JSON.stringify(rpcId)}` : undefined);
        return lease.call(ctx, {...call, toolUseId}, options?.signal);
      }
      return ctx.host.callTool(call, options);
    }, new Map([...lease.routes].map(([name,route]) => [name,route.id])), resources.tools);
  }
  async function retire(lease: Lease) {
    await lease.close();
    if (leases.get(lease.start.sessionId) === lease) leases.delete(lease.start.sessionId);
  }
  return override(driver, {
    async inventory(account,o) {
      const seen = await driver.inventory(account, {...o, resources:withoutSources(o.resources)});
      return {...seen, mcp:[...seen.mcp, ...o.resources.mcp.map(({name}) => ({name, source:'session' as const, state:'unknown' as const, toolIds:[]}))]};
    },
    async start(start, emit) {
      if (leases.has(start.sessionId)) throw fault('CONFLICT','会话仍有活动工具连接');
      // Avoid cloning catalogues on the common no-source path. Adding a source is a new launch.
      if (!start.resources.mcp.length) {
        const {capabilityEpoch: _proof, ...publicStart} = start;
        const policy = publicPolicy(start.spec.policy);
        const session = await driver.start({...publicStart,
          spec: policy === start.spec.policy ? start.spec : {...start.spec, policy},
          resources: withoutSources(start.resources),
        }, emit);
        return override<DriverSession>(session, {
          async configure(patch) {
            if (!patch.resources) return session.configure(patch);
            const result = await session.configure({...patch,resources:withoutSources(patch.resources)});
            if (!patch.resources.mcp.length) return result;
            return result.mcp?.error ? result : {...result, mcp:{effective:'next-start'}};
          },
        });
      }
      const lease = new Lease(start);
      leases.set(start.sessionId, lease);
      // start 可以在适配器内部挂起；取消后先撤销本代工具连接，不等迟到的会话返回。
      const signal = currentStartSignal();
      const cancel = () => { void retire(lease); };
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        await lease.open(ctx);
        const {capabilityEpoch: _proof, ...publicStart} = start;
        currentStartSignal()?.throwIfAborted();
        const resources = project(lease, start.resources);
        const spec = {...start.spec, policy:{...publicPolicy(start.spec.policy), ...resources.tools}};
        const session = await driver.start({...publicStart, spec, resources}, event => {
          if (event.kind === 'exit') void retire(lease);
          emit(event);
        });
        return override<DriverSession>(session, {
          async configure(patch) {
            if (!patch.resources) return session.configure(patch);
            const resources = project(lease, patch.resources);
            const result = await session.configure({...patch,resources});
            if (!result.mcp?.error && (!isDeepStrictEqual(patch.resources.mcp,start.resources.mcp) || lease.needsRestart(patch.resources))) result.mcp = {effective:'next-start'};
            if (!result.tools?.error && [...lease.routes.values()].some(route => route.disabled &&
              toolAllowed(patch.resources!.tools,route.id,route.tool.category,false,route.original))) result.tools = {effective:'next-start'};
            return result;
          },
          async inventory() { return lease.inventory(await session.inventory()); },
          async close(o) {
            const stopping = retire(lease);
            try { await session.close(o); } finally { await stopping; }
          },
        });
      } catch (e) { await retire(lease); throw e; }
      finally { signal?.removeEventListener('abort', cancel); }
    },
    async release(id) {
      await Promise.all([...leases.values()].filter(l => l.start.account.accountId === id).map(retire));
      return driver.release(id);
    },
    async dispose() { await Promise.all([...leases.values()].map(retire)); await driver.dispose(); },
  });
}
