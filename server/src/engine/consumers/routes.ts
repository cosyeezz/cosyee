import {
  ENGINE_ROUTES, type ConfigureResult, type ConfigureSession, type EngineApiResponses, type EngineError,
  type EngineSessionInfo, type HistoryQuery, type McpServerSpec, type ResourcePolicy,
} from '@cosyee/shared';
import { EngineFault, fault, type EngineRegistry, type EngineSession } from '../contract.js';
import { accountRef } from './session.js';

function invalid(): never {
  throw fault('INVALID_ARGUMENT', '引擎请求参数不合法');
}

function record(value: unknown, keys?: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && (!keys || Object.keys(value).every((k) => keys.includes(k)));
}

function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !value.includes('\0');
}

function strings(value: unknown) {
  return value === undefined || (Array.isArray(value) && value.every(text));
}

function stringMap(value: unknown) {
  return value === undefined || (record(value) && Object.values(value).every((v) => typeof v === 'string'));
}

function server(s: unknown): s is McpServerSpec {
  if (!record(s) || !text(s.name)) return false;
  if (s.transport === 'stdio') {
    return record(s, ['name', 'transport', 'command', 'args', 'env']) && text(s.command)
      && (s.args === undefined || (Array.isArray(s.args) && s.args.every((v) => typeof v === 'string')))
      && stringMap(s.env);
  }
  if ((s.transport !== 'http' && s.transport !== 'sse') || !text(s.url) || !URL.canParse(s.url)) return false;
  return record(s, ['name', 'transport', 'url', 'headers']) && /^https?:$/.test(new URL(s.url).protocol)
    && stringMap(s.headers);
}

function stripReadOnly(value: ResourcePolicy): ResourcePolicy {
  if (!('readOnly' in value)) return value;
  const { readOnly: _, ...rest } = value;
  return rest;
}

function policy(value: unknown): value is ResourcePolicy {
  if (!record(value, ['tools', 'skills', 'mcp', 'readOnly'])) return false;
  const { tools, skills, mcp } = value;
  if (tools !== undefined && (!record(tools, ['only', 'disable', 'disableCategories'])
    || !Object.values(tools).every(strings))) return false;
  if (skills !== undefined && (!record(skills) || !Object.entries(skills).every(([k, v]) =>
    text(k) && (v === 'on' || v === 'off' || v === 'user-invocable-only')))) return false;
  return mcp === undefined || (record(mcp, ['add', 'remove']) && strings(mcp.remove)
    && (mcp.add === undefined || (Array.isArray(mcp.add) && mcp.add.every(server))));
}

function patch(value: unknown): value is ConfigureSession {
  if (!record(value, ['account', 'model', 'effort', 'resources', 'systemPrompt', 'title'])) return false;
  const { account, model, effort, resources, systemPrompt, title } = value;
  return (account === undefined || (record(account, ['machine', 'type', 'accountId'])
      && text(account.machine) && text(account.type) && text(account.accountId)))
    && (model === undefined || text(model)) && (effort === undefined || effort === null || text(effort))
    && (resources === undefined || policy(resources))
    && (systemPrompt === undefined || typeof systemPrompt === 'string')
    && (title === undefined || typeof title === 'string');
}

function history(q: unknown): q is HistoryQuery | undefined {
  const count = (n: unknown) => n === undefined || (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0);
  return q === undefined || (record(q, ['turns', 'limit', 'before', 'locate', 'since'])
    && (q.turns === 'all' || count(q.turns)) && count(q.limit) && count(q.before)
    && (q.locate === undefined || text(q.locate)) && (q.since === undefined || text(q.since)));
}

/** 只允许 CapabilityOps 的公开操作，不以网页提供的字段名调用任意会话方法。 */
async function invoke(session: EngineSession, body: unknown) {
  if (!record(body) || !text(body.cap) || !text(body.op) || !record(body.payload)) invalid();
  const { cap, op, payload: p } = body;
  if (cap === 'plan' && op === 'set') {
    if (typeof p.on !== 'boolean') invalid();
    return session.invoke(cap, op, { on: p.on });
  }
  if (cap === 'rewind' && op === 'apply') {
    if (!text(p.messageId)) invalid();
    return session.invoke(cap, op, { messageId: p.messageId });
  }
  if (cap === 'fork' && op === 'create') {
    if ((p.messageId !== undefined && !text(p.messageId))
      || (p.title !== undefined && typeof p.title !== 'string')) invalid();
    return session.invoke(cap, op, { messageId: p.messageId, title: p.title });
  }
  if (cap === 'compact' && op === 'start') {
    if (p.focus !== undefined && typeof p.focus !== 'string') invalid();
    return session.invoke(cap, op, { focus: p.focus });
  }
  if (cap === 'subagents' && op === 'history') {
    if (!text(p.toolUseId) || !history(p.query)) invalid();
    return session.invoke(cap, op, { toolUseId: p.toolUseId, query: p.query });
  }
  if (cap === 'background' && op === 'stop') {
    if (!text(p.taskId)) invalid();
    return session.invoke(cap, op, { taskId: p.taskId });
  }
  throw fault('UNSUPPORTED', '不支持该会话操作');
}

function httpStatus({ code }: EngineError) {
  switch (code) {
    case 'INVALID_ARGUMENT': return 400;
    case 'AUTH_REQUIRED': case 'EGRESS_BLOCKED': return 403;
    case 'SESSION_NOT_FOUND': case 'ACCOUNT_NOT_FOUND': return 404;
    case 'CONFLICT': case 'SESSION_CLOSED': case 'ACCOUNT_UNAVAILABLE': return 409;
    case 'UNSUPPORTED': case 'MODEL_UNAVAILABLE': return 422;
    case 'QUOTA_EXCEEDED': case 'RATE_LIMITED': return 429;
    case 'TRANSPORT_LOST': case 'ENGINE_UNAVAILABLE': return 503;
    case 'TIMEOUT': return 504;
    default: return 500;
  }
}

const engineOps = ['accounts', 'models', 'quota', 'tools', 'skills', 'mcp', 'policy'] as const;
const sessionOps = ['session', 'context', 'invoke'] as const;

function decode(segment: string) {
  try {
    const id = decodeURIComponent(segment);
    if (text(id)) return id;
  } catch { /* 路径编码不完整 */ }
  invalid();
}

type Result = EngineApiResponses[keyof EngineApiResponses] | Awaited<ReturnType<typeof invoke>>;

/** 鉴权和限长由 HTTP 入口统一做。未命中返回 undefined，不读取请求体。 */
export async function engineRoute(
  sessions: {
    readonly registry: Pick<EngineRegistry, 'machine' | 'list' | 'get' | 'session'>;
    updated?: (info: EngineSessionInfo, result?: ConfigureResult) => void;
    ownsChat?: (id: string, machine: string) => boolean;
    defaultInventory?: (kind: 'tools' | 'skills' | 'mcp', type: string, cwd: string, machine?: string) =>
      Promise<EngineApiResponses['tools' | 'skills' | 'mcp']>;
  }, method: string, url: URL, readBody?: () => Promise<unknown>,
) {
  const { pathname: path, searchParams: query } = url;
  const param = (name: string) => {
    const value = query.get(name);
    if (value === null) return;
    if (!text(value) || query.getAll(name).length > 1) invalid();
    return value;
  };
  // 读取也不能通过 registry.session 认领旧历史，否则后续写入会误判归属。
  const checkChat = (id: string, machine = sessions.registry.machine) => {
    if (sessions.ownsChat && !sessions.ownsChat(id, machine)) throw fault('SESSION_NOT_FOUND', '新引擎会话不存在');
  };
  const body = async () => {
    if (!readBody) invalid();
    try { return await readBody(); } catch { invalid(); }
  };
  const ok = (body: Result) => ({ status: 200, body });
  const methodError = () => ({ status: 405, body: { error: fault('INVALID_ARGUMENT', '请求方法不支持').error } });
  try {
    if (path === ENGINE_ROUTES.engines) {
      return method === 'GET' ? ok(await sessions.registry.list(param('machine'))) : methodError();
    }
    const engineMatch = /^\/api\/engines\/([^/]+)\/[^/]+$/.exec(path);
    if (engineMatch) {
      const type = decode(engineMatch[1]);
      const op = engineOps.find((key) => ENGINE_ROUTES[key](type) === path);
      if (!op) return;
      if (method !== 'GET' && !(method === 'PUT' && op === 'policy')) return methodError();
      // 默认清单必须在读取惰性 registry 之前分流；显式会话（包括空值）不得降级。
      if (sessions.defaultInventory && !query.has('sessionId') && (op === 'tools' || op === 'skills' || op === 'mcp')) {
        const cwd = param('cwd');
        if (!cwd || query.has('accountId')) invalid();
        return ok(await sessions.defaultInventory(op, type, cwd, param('machine')));
      }
      const engine = await sessions.registry.get(type, param('machine'));
      if (op === 'accounts') return ok((await engine.accounts()).map(({
        ref: { machine, type, accountId }, label, group, groupLabel, icon, locked, state, isDefault, plan, loginId,
      }) => ({ ref: { machine, type, accountId }, label, group, groupLabel, icon, locked, state, isDefault, plan, loginId })));
      if (op === 'policy') {
        if (method === 'PUT') {
          const next = await body();
          if (!policy(next)) invalid();
          await engine.setPolicy(stripReadOnly(next));
        }
        return ok(await engine.policy());
      }
      const account = () => accountRef({ type, accountId: param('accountId') }, engine.machine);
      if (op === 'quota' || op === 'models') {
        const flag = param('fresh');
        if (flag !== undefined && !['1', '0', 'true', 'false'].includes(flag)) invalid();
        const fresh = flag === '1' || flag === 'true';
        return ok(op === 'quota' ? await engine.quota(account(), { fresh }) : await engine.models({ account: account(), fresh }));
      }
      const sessionId = param('sessionId');
      if (sessionId) checkChat(sessionId, engine.machine);
      const scope = sessionId ? { sessionId } : { account: account(), cwd: param('cwd') };
      try { return ok(await engine[op](scope)); }
      catch (error) {
        if (op !== 'mcp' || error instanceof EngineFault) throw error;
        throw fault('ENGINE_UNAVAILABLE', '暂时无法读取 MCP 清单，请稍后重试', { cause: error });
      }
    }
    const match = /^\/api\/engine\/sessions\/([^/]+)(?:\/[^/]+)?$/.exec(path);
    if (!match) return;
    const id = decode(match[1]);
    const op = sessionOps.find((key) => ENGINE_ROUTES[key](id) === path);
    if (!op) return;
    if (method !== (op === 'invoke' ? 'POST' : 'GET') && !(method === 'PATCH' && op === 'session')) {
      return methodError();
    }
    const machine = param('machine');
    const changes = method === 'GET' ? undefined : await body();
    checkChat(id, machine);
    const registry = sessions.registry;
    const session = await registry.session(id, machine);
    if (op === 'context') return ok(await session.context());
    if (op === 'invoke') return ok(await invoke(session, changes));
    if (method === 'PATCH') {
      if (!patch(changes)) invalid();
      // 这几项要重启进程才生效，而这里不经主会话的命令队列，重启中途会被当成退出而关闭会话；整个请求一起拒绝。
      if (changes.resources?.skills !== undefined || changes.resources?.mcp !== undefined) {
        throw fault('UNSUPPORTED', '请通过应用修改技能或 MCP 配置');
      }
      if (changes.systemPrompt !== undefined) throw fault('UNSUPPORTED', '会话运行中不支持修改系统提示词');
      const sanitized = changes.resources
        ? { ...changes, resources: stripReadOnly(changes.resources) }
        : changes;
      const result = await session.configure(sanitized);
      sessions.updated?.(await session.info(), result);
      return ok(result);
    }
    const info = await session.info();
    const engine = await registry.get(info.account.type, info.account.machine);
    return ok({ info, capabilities: (await engine.describe()).capabilities });
  } catch (error) {
    const safe = error instanceof EngineFault ? error.error : fault('INTERNAL', '引擎请求失败').error;
    return { status: httpStatus(safe), body: { error: safe } };
  }
}
