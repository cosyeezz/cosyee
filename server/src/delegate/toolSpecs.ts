import { posix, win32 } from 'node:path';
import { isSafeId } from '../paths.js';
import type { CosyeeToolResult } from '../engine/contract.js';
import { permittedInMode } from '../engine/resources/tools.js';
import type { ToolDefinition } from '../engine/tools/session.js';
import {
  agentNames, type AgentAccess, type AgentInvocation, type AgentName, type AgentPorts,
  type AgentRender, type AgentRoute, type AgentScope,
} from './toolSpecs.contract.js';
import { agentText } from './toolSpecs.text.js';

const required: Record<AgentName, string[]> = {
  AgentList: [], AgentStart: ['description', 'message'], AgentAppend: ['sessionId', 'message'],
  AgentCancel: ['sessionId'], AgentResult: ['resultId'],
};
const selectors = ['type', 'machine', 'engine', 'model', 'effort', 'account'] as const;
const sorted = (values: readonly string[]) => [...new Set(values)].sort();
const permission = (name: AgentName) => name === 'AgentList' || name === 'AgentResult' ? 'read' : 'write';
const authorizedRoute = (r: AgentRoute) => !r.disabled && r.modes.length > 0;
const available = (a: AgentAccess, name: AgentName) => a.enabled.includes(name)
  && permittedInMode(a.plan ? 'plan' : undefined, permission(name))
  && (name !== 'AgentStart' || a.routes.some(authorizedRoute));

function blocked(route: AgentRoute): string | undefined {
  if (!authorizedRoute(route)) return 'Agent route disabled.';
  if (route.quotaExhausted || /^(?:0+(?:\.0+)?\s*%?|exhausted)$/i.test(route.quota?.trim() ?? '')) {
    return 'Agent quota exhausted.';
  }
  if (!Number.isSafeInteger(route.capacity) || !Number.isSafeInteger(route.active)
    || route.active < 0 || route.active >= route.capacity) return 'No agent capacity available.';
}

function definition(name: AgentName, routes: readonly AgentRoute[], render: AgentRender): ToolDefinition {
  const text = agentText[name];
  const properties: Record<string, Record<string, unknown>> = {};
  for (const [key, fallback] of Object.entries(text.fields)) {
    properties[key] = { type: 'string', pattern: '\\S', description: render(name, key, fallback) };
  }
  if (name === 'AgentStart') {
    properties.type.enum = sorted(routes.filter(authorizedRoute).map(r => r.type));
    properties.mode.enum = ['delegate', 'independent'];
    properties.skills = { type: 'array', uniqueItems: true, description: properties.skills.description,
      items: { type: 'string', pattern: '\\S' } };
  }
  if (name === 'AgentAppend') properties.mode.enum = ['queue', 'steer'];
  if (name === 'AgentResult') properties.offset = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER,
    description: properties.offset.description };
  return {
    name, description: render(name, undefined, text.description), source: 'cosyee', category: 'agent',
    mode: 'resident', permission: permission(name), mainOnly: true,
    inputSchema: { type: 'object', properties, required: [...required[name]], additionalProperties: false },
  };
}

const nonempty = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
function parse(name: AgentName, data: unknown) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  const proto = Object.getPrototypeOf(data);
  if (proto !== null && proto !== Object.prototype) return;
  const fields: Record<string, string> = Object.create(null);
  let skills: string[] = [], offset = 0;
  for (const [key, value] of Object.entries(data)) {
    if (!Object.hasOwn(agentText[name].fields, key)) return;
    if (key === 'skills') {
      if (!Array.isArray(value) || !value.every(nonempty) || new Set(value).size !== value.length) return;
      skills = [...value];
    } else if (key === 'offset') {
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return;
      offset = value;
    } else if (nonempty(value)) fields[key] = value;
    else return;
  }
  if (required[name].every(key => fields[key])) return { fields, skills, offset };
}

// Host-only metadata follows the exact mapped object, never model-supplied keys or session IDs.
const sessionSends = new WeakMap<object, { machine?: string; mode: 'steer' | 'queue' }>();

/** Host migration only. Never register legacy names. Pass mapped.data directly to callTool without cloning. */
export function adaptLegacyAgentCall(legacy: string, data: Record<string, unknown>, ids: {
  session(conversationId: string): string | undefined;
  result(resultId: string): string | undefined;
}): { name: AgentName; data: Record<string, unknown> } | undefined {
  const only = (...keys: string[]) => Object.keys(data).every(k => keys.includes(k));
  const mapped = (name: AgentName, fields: Record<string, unknown>) => {
    const values = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    return parse(name, values) ? { name, data: values } : undefined;
  };
  const { conversation_id, message, mode, cwd, machine } = data;
  switch (legacy) {
    case 'delegate_agents':
      if (only('query')) return mapped('AgentList', { query: data.query });
      return;
    case 'delegate':
      if (conversation_id !== undefined) {
        if (!only('conversation_id', 'description', 'prompt') || !nonempty(conversation_id)) return;
        return mapped('AgentAppend', { sessionId: ids.session(conversation_id), message: data.prompt });
      }
      if (!only('description', 'prompt', 'agent', 'account_id', 'cwd', 'skills')) return;
      return mapped('AgentStart', { description: data.description, message: data.prompt, type: data.agent,
        account: data.account_id, cwd, skills: data.skills });
    case 'delegate_send':
      if (!only('conversation_id', 'message', 'mode') || !nonempty(conversation_id)) return;
      return mapped('AgentAppend', { sessionId: ids.session(conversation_id), message, mode });
    case 'delegate_stop':
      if (!only('conversation_id') || !nonempty(conversation_id)) return;
      return mapped('AgentCancel', { sessionId: ids.session(conversation_id) });
    case 'delegate_result':
      if (!only('result_id', 'offset') || !nonempty(data.result_id)) return;
      return mapped('AgentResult', { resultId: ids.result(data.result_id), offset: data.offset });
    case 'session_send': {
      if (!only('session_id', 'message', 'mode', 'machine', 'cwd')
        || [data.session_id, machine, cwd].some(v => v !== undefined && typeof v !== 'string')
        || (mode != null && mode !== 'steer' && mode !== 'queue')) return;
      const sessionId = typeof data.session_id === 'string' ? data.session_id.trim() : '';
      if (sessionId && !isSafeId(sessionId)) return;
      const destination = typeof machine === 'string' ? machine.trim() || undefined : undefined;
      // Existing sessions keep their own cwd, as in SessionMessenger.send.
      const call = sessionId
        ? mapped('AgentAppend', { sessionId, message, mode: mode ?? undefined })
        : mapped('AgentStart', { description: 'Independent session', message, mode: 'independent',
          cwd: typeof cwd === 'string' ? cwd.trim() || undefined : undefined, machine: destination });
      if (call) sessionSends.set(Object.freeze(call.data), { machine: destination, mode: mode ?? 'steer' });
      return call;
    }
  }
}

function reply(value: unknown): CosyeeToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}
function failure(text = 'Agent operation unavailable.'): CosyeeToolResult {
  return { isError: true, content: [{ type: 'text', text }] };
}

export function createAgentTools(scope: AgentScope, ports: AgentPorts, render: AgentRender = (_, __, text) => text) {
  const owner = { ...scope };
  function current() {
    const a = ports.current();
    if (a && a.subagent === false && typeof a.plan === 'boolean' &&
      (['sessionId', 'accountId', 'projectId', 'role', 'revision'] as const).every(k => nonempty(owner[k]) && owner[k] === a[k])) return a;
  }
  function definitions(): ToolDefinition[] {
    const a = current();
    return a ? agentNames.filter(name => available(a, name)).map(name => definition(name, a.routes, render)) : [];
  }
  async function callTool(raw: string, data: unknown, invocation: AgentInvocation): Promise<CosyeeToolResult> {
    try {
      const name = agentNames.find(n => n === raw);
      const access = current();
      if (!name || !access || invocation.subagent || invocation.signal.aborted) return failure();
      if (!available(access, name)) return failure(`${name} disabled by current policy or route permissions.`);
      const parsed = parse(name, data);
      if (!parsed) return failure('Invalid agent arguments.');
      const ctx = { ...invocation, access };
      if (ports.authorize(name, ctx) !== true) return failure();
      const legacySend = sessionSends.get(data as object);
      const { fields: f, skills, offset } = parsed;
      const { sessionId, resultId, message, description } = f;
      switch (name) {
        case 'AgentList': {
          const query = f.query?.trim().toLowerCase();
          if (f.machine && !access.routes.some(r => r.machine === f.machine)) return failure();
          return reply(access.routes.filter(r => (!f.machine || r.machine === f.machine) && !blocked(r)
            && (!query || `${r.type} ${r.detail}`.toLowerCase().includes(query)))
            .map(({ type, detail, machine, engine, model, effort, account, quota, active, capacity, modes, skills }) =>
              ({ type, detail, machine, engine, model, effort, account, quota, active, capacity, modes, skills })));
        }
        case 'AgentStart': {
          const mode = f.mode ?? 'delegate';
          if (mode !== 'delegate' && mode !== 'independent') return failure();
          f.type ??= access.defaultType;
          f.machine ??= access.local;
          if (legacySend) {
            const machine = f.machine.toLowerCase();
            f.machine = machine === access.local.toLowerCase() ? access.local
              : access.routes.find(r => r.machine.toLowerCase() === machine)?.machine ?? f.machine;
          }
          if (!nonempty(f.type) || !nonempty(f.machine)) return failure();
          let reason: string | undefined;
          const route = access.routes.find(r => {
            if (!selectors.every(k => f[k] === undefined || f[k] === r[k])
              || !skills.every(skill => r.skills.includes(skill)) || (r.modes.length && !r.modes.includes(mode))) return false;
            const error = blocked(r);
            reason ??= error;
            return !error;
          });
          if (!route) return failure(reason ?? 'No authorized route matches these settings.');
          const cwd = f.cwd ?? (route.machine === access.local ? access.cwd : undefined);
          if (cwd !== undefined && (cwd.includes('\0') || (!posix.isAbsolute(cwd) && win32.parse(cwd).root.length < 3))) return failure();
          const started = await ports.start({ description, message, mode, route, skills, ...(cwd && { cwd }),
            ...(legacySend && { firstMessageMode: legacySend.mode }) }, ctx);
          const { taskId, attemptId, messageId } = started;
          return reply({ sessionId: started.sessionId, taskId, attemptId, messageId });
        }
        case 'AgentAppend': case 'AgentCancel': {
          const target = legacySend ? ports.target(sessionId, ctx, legacySend.machine ?? access.local) : ports.target(sessionId, ctx);
          if (!target || target.sessionId !== sessionId || !nonempty(target.version)
            || !['delegate', 'independent'].includes(target.relation)) return failure();
          if (legacySend) {
            const machine = (legacySend.machine ?? access.local).toLowerCase();
            if ((target.machine ?? access.local).toLowerCase() !== machine
              || (machine === access.local.toLowerCase() && sessionId === access.sessionId)) {
              return failure('Invalid session_send destination.');
            }
          }
          if (name === 'AgentCancel') {
            if (!target.running) return failure('No current execution to cancel.');
            const receipt = await ports.cancel(target, ctx);
            if (receipt !== true && (!receipt || receipt.requested !== true)) return failure('Cancellation not accepted.');
            return reply({ sessionId, requested: true, partialResultId: receipt === true ? undefined : receipt.partialResultId });
          }
          const mode = f.mode ?? 'steer';
          if (mode !== 'steer' && mode !== 'queue') return failure();
          const sent = await ports.append(target, message, mode, ctx);
          return reply({ sessionId, messageId: sent.messageId });
        }
        case 'AgentResult': {
          const page = await ports.read(resultId, offset, ctx);
          // A read can cross a revocation. Do not release content on a stale grant.
          const live = current();
          if (invocation.signal.aborted || !live || live.cwd !== access.cwd || !available(live, name) ||
              ports.authorize(name, { ...invocation, access: live }) !== true) return failure();
          if (page?.terminal !== true || page.resultId !== resultId || typeof page.text !== 'string') return failure();
          return reply({ resultId, text: page.text, nextOffset: page.nextOffset });
        }
      }
    } catch { return failure(); }
  }
  return { definitions, callTool };
}
