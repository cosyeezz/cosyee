import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  familyOfKind, isAccountFamily, isAccountKind, isDelegateAccountGroup, MODEL_ALIASES,
  type AccountActionName, type AccountActionPayloadMap, type AccountKind, type ApiModelMap,
  type CancelLoginResult, type LoginFlowEvent, type LoginFlowView, type PreviewApiModelsInput, type Route, type StartLoginInput,
} from '@cosyee/shared';
import { EngineFault } from '../engine/contract.js';
import { testOutput } from '../accountProbeOutput.js';
import { ACCOUNT_ID_RE, HttpError } from '../workspaces.js';
import { AccountRefusal } from './refusal.js';
import { getLoginInProgressInfo, type AccountFacade } from './facade.js';
import { fields, parseGroup } from './manageMutations.js';
import { normalizeApiTag, normalizeModelMap } from './api-config.js';

type Body = Record<string, unknown>;
export interface ManageRouteDeps {
  facade: AccountFacade;
  openLogin?(flowId: string): Promise<{ profile: string; name: string; targetId: string }>;
  beginAccountMutation(): (res: ServerResponse, extra: { value: unknown }) => void;
}

function bad(): never { throw new HttpError(400, '账号请求参数不合法'); }
function object(v: unknown): Body {
  if (!v || typeof v !== 'object' || Array.isArray(v)) bad();
  return v as Body;
}
function allow(b: Body, ...keys: string[]) {
  if (Object.keys(b).some(k => !keys.includes(k))) bad();
}
function text(v: unknown, empty = false): string {
  return typeof v === 'string' && (empty || v.trim()) ? v : bad();
}
function bool(v: unknown) { return typeof v === 'boolean' ? v : bad(); }
function kindOf(v: unknown) { return isAccountKind(v) ? v : bad(); }
function account(v: unknown) { return typeof v === 'string' && ACCOUNT_ID_RE.test(v) ? v : bad(); }
function place(v: unknown) { return v === 'host' || v === 'vm' ? v : bad(); }
function route(v: unknown): Route {
  if (!v || typeof v !== 'object' || !('place' in v) || !['host', 'vm'].includes(String(v.place)))
    throw new AccountRefusal('请明确选择登录位置');
  const r = object(v);
  if (r.place === 'vm' && (!r.vmId || (r.via !== 'direct' && (r.via !== 'node' || !r.nodeId))))
    throw new AccountRefusal('请明确选择虚拟机和线路或直连');
  if (place(r.place) === 'host') { fields(r, 'place'); return { place: 'host' }; }
  const vmId = text(r.vmId);
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(vmId)) bad();
  if (r.via === 'node') {
    fields(r, 'place', 'vmId', 'via', 'nodeId');
    const nodeId = text(r.nodeId);
    if (!/^[a-zA-Z0-9._-]{1,128}$/.test(nodeId)) bad();
    return { place: 'vm', vmId, via: 'node', nodeId };
  }
  fields(r, 'place', 'vmId', 'via');
  if (r.via !== 'direct') bad();
  return { place: 'vm', vmId, via: 'direct' };
}
function tag(v: unknown) { return normalizeApiTag(v) || bad(); }
function modelMap(v: unknown): ApiModelMap | null {
  if (v === null) return null;
  const m = object(v);
  allow(m, 'alias', 'fallback', 'extra');
  function target(value: unknown) {
    const entry = object(value);
    allow(entry, 'id', 'label', 'm1');
    text(entry.id);
    if ('label' in entry) text(entry.label, true);
    if ('m1' in entry) bool(entry.m1);
  }
  if ('fallback' in m) text(m.fallback);
  if ('alias' in m) {
    const alias = object(m.alias);
    allow(alias, ...MODEL_ALIASES);
    Object.values(alias).forEach(target);
  }
  if ('extra' in m) {
    if (!Array.isArray(m.extra)) bad();
    m.extra.forEach(target);
  }
  // 存量读取可以容错，但交互式保存不能静默丢弃部分条目。
  const normalized = normalizeModelMap(m);
  if (('fallback' in m && !normalized?.fallback)
    || ('alias' in m && Object.keys(object(m.alias)).length !== Object.keys(normalized?.alias ?? {}).length)
    || (Array.isArray(m.extra) && m.extra.length !== (normalized?.extra?.length ?? 0))) {
    throw new AccountRefusal('请检查模型 ID：不能含空格或无效字符，最长 120 个字符；自定义模型最多 30 个，不能重复');
  }
  return normalized ?? bad();
}
function models(v: unknown): string[] {
  if (!Array.isArray(v) || !v.length) bad();
  return v.map(x => text(x));
}
function payload(name: AccountActionName, b: Body): AccountActionPayloadMap[AccountActionName] {
  switch (name) {
    case 'reset-probe-enabled': fields(b, 'enabled'); return { enabled: bool(b.enabled) };
    case 'api-tag': fields(b, 'tag'); return { tag: b.tag === null ? null : tag(b.tag) };
    case 'model-map': fields(b, 'models'); return { models: modelMap(b.models) };
    case 'manage-models':
      if (b.mode === 'auto') { fields(b, 'mode'); return { mode: 'auto' }; }
      fields(b, 'mode', 'models');
      return b.mode === 'list' ? { mode: 'list', models: models(b.models) } : bad();
    case 'models-view': allow(b, 'preview'); return 'preview' in b ? { preview: bool(b.preview) } : {};
    case 'create-main': allow(b, 'label'); return 'label' in b ? { label: text(b.label, true) } : {};
    default: fields(b); return undefined;
  }
}
function loginOptions(f: AccountFacade, kind: AccountKind, r: Route, b: Body, mode: LoginFlowView['mode']) {
  const methods = f.capabilities(kind).loginMethods;
  const method = b.method === undefined ? methods.find(m => m.places.includes(r.place)) : methods.find(m => m.id === b.method);
  if (!method || method.disabledReason?.[mode]) bad();
  if (!method.places.includes(r.place)) throw new HttpError(400, '当前位置不支持该登录方式，请重新选择');
  const specs = method.fields.filter(s => !s.places || s.places.includes(r.place));
  const top = ['provider', 'baseUrl', 'apiKey', 'label'];
  allow(b, 'method', 'extra', ...specs.filter(s => top.includes(s.name) && (mode !== 'relocate' || s.name !== 'label')).map(s => s.name));
  const extra = b.extra === undefined ? {} : object(b.extra);
  allow(extra, ...specs.filter(s => !top.includes(s.name)).map(s => s.name));
  for (const s of specs) {
    const obj = top.includes(s.name) ? b : extra;
    const v = obj[s.name];
    if (v === undefined) {
      if (s.required && !(mode === 'relogin' && kind === 'api' && r.place === 'host' && s.name === 'apiKey')) bad();
    } else if (s.type === 'json') {
      let value = v;
      if (typeof v === 'string') { try { value = JSON.parse(v); } catch { bad(); } }
      obj[s.name] = kind === 'api' ? modelMap(value) : models(value);
    } else {
      text(v, !s.required);
      if (s.options && !s.options.some(o => o.value === v)) bad();
    }
  }
  return { ...b, method: method.id } as Omit<StartLoginInput, 'kind' | 'route' | 'accountId'>;
}

async function readBody(req: IncomingMessage, large: boolean): Promise<{ body: Body; size: number }> {
  const limit = large ? 1024 * 1024 : 4096;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) { req.resume(); throw new HttpError(413, '请求体过大'); }
    chunks.push(chunk);
  }
  try { return { body: object(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')), size }; } catch { return bad(); }
}
function client(req: IncomingMessage) {
  const id = req.headers['x-cosyee-ui-client'];
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{22,128}$/.test(id) || (/^[a-fA-F0-9]+$/.test(id) && id.length < 32)) bad();
  return createHash('sha256').update(id).digest();
}
function json(res: ServerResponse, status: number, value: unknown) {
  if (res.destroyed || res.headersSent) return;
  const body = JSON.stringify(value ?? null);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function fail(res: ServerResponse, e: unknown) {
  const login = getLoginInProgressInfo(e);
  if (login) return json(res, 409, { error: '登录进行中', ...login, message: '登录进行中' });
  if (e instanceof AccountRefusal) return json(res, e.status, { error: e.message });
  const code = e instanceof EngineFault ? e.error.code : '';
  if (code === 'ACCOUNT_ROUTE_FIXED') return json(res, 409, { code, error: '账号位置和线路已固定' });
  const status = e instanceof HttpError ? e.status : code === 'ACCOUNT_NOT_FOUND' ? 404 : code === 'CONFLICT' ? 409
    : code === 'UNSUPPORTED' ? 400 : code === 'ENGINE_UNAVAILABLE' ? 503 : 500;
  const error = new Map([[400, '账号请求参数不合法'], [404, '账号或资源不存在'], [409, '账号占用或状态冲突'], [413, '请求体过大'], [503, '账号服务暂不可用']]).get(status);
  json(res, status, { error: error ?? '账号操作失败' });
}

/** 全局广播只用状态字段，调用方须排除代理连接。 */
export function loginPush(event: LoginFlowEvent) {
  const { error: _error, warning: _warning, ...state } = event;
  return { t: 'accounts.login' as const, event: state };
}

/** 每个门面只创建一次；未命中前缀时交还外层路由。 */
export function createManageRoutes({ facade: f, beginAccountMutation, openLogin }: ManageRouteDeps) {
  const owners = new Map<string, Buffer>();
  function remember(view: LoginFlowView, hash: Buffer) {
    for (const id of owners.keys()) if (!f.getLogin(id)) owners.delete(id);
    owners.set(view.flowId, hash);
  }
  function mine(id: string, hash: Buffer) {
    const owner = owners.get(id);
    return !!owner && timingSafeEqual(owner, hash);
  }
  async function handle(req: IncomingMessage, res: ServerResponse, url: URL, authKind: string | null | undefined): Promise<boolean> {
    if (!url.pathname.startsWith('/api/manage/')) return false;
    res.setHeader('Cache-Control', 'no-store');
    if (authKind !== 'session' || req.headers['x-cosyee-agent-token'] !== undefined) {
      json(res, 403, { error: '仅允许界面会话' }); return true;
    }
    const ac = new AbortController();
    const abort = () => ac.abort();
    res.once('close', abort);
    const signal = ac.signal;
    try {
      const parts = url.pathname.slice('/api/manage/'.length).split('/');
      if (parts.some(p => !p)) bad();
      const [root, key, id, op, action] = parts;
      const get = req.method === 'GET';
      if (!get && req.method !== 'POST') bad();
      const q = Object.fromEntries(url.searchParams);
      if (Object.keys(q).length !== url.searchParams.size) bad();
      if (!get || !['accounts', 'imports', 'model-map'].includes(root)) fields(q);
      const large = root === 'api-models' || root === 'model-map' || (root === 'logins' && !key)
        || (root === 'accounts' && (op === 'route' || (op === 'actions' && ['model-map', 'manage-models'].includes(action))));
      const { body: b, size } = get ? { body: {} as Body, size: 0 } : await readBody(req, large);
      if (size > 4096 && (root === 'logins' || op === 'route')) {
        const opts = op === 'route' ? (b.login === undefined ? {} : object(b.login)) : b;
        if (!('apiKey' in opts || 'baseUrl' in opts || 'models' in object(opts.extra ?? {}))) {
          throw new HttpError(413, '请求体过大');
        }
      }
      const send = (value: unknown) => json(res, 200, value);
      async function write(run: () => unknown) {
        const finish = beginAccountMutation();
        const value = await run();
        if (!res.destroyed) finish(res, { value: value ?? null });
      }
      if (root === 'logins') {
        const hash = client(req);
        if (!key) {
          if (get) send(f.listLogins().map(({ error: _e, warning: _w, ...s }) => ({ ...s, mine: mine(s.flowId, hash) })));
          else {
            const { kind: raw, route: r, accountId, ...opts } = b;
            const kind = kindOf(raw);
            const target = route(r === undefined && accountId !== undefined ? f.get(account(accountId), kind)?.route : r);
            const input = loginOptions(f, kind, target, opts, accountId === undefined ? 'add' : 'relogin');
            const view = f.startLogin({ ...input, kind, route: target, accountId: accountId === undefined ? undefined : account(accountId) });
            remember(view, hash); send(view);
          }
        } else {
          if (parts.length !== (get && id !== 'open' ? 2 : 3)) bad();
          const view = f.getLogin(key);
          if (!view) throw new HttpError(404, '登录不存在');
          const own = mine(key, hash);
          if (!own && id !== 'cancel') json(res, 403, { error: '其他界面发起的登录', code: 'login-owned-elsewhere' });
          else if (get && id === 'open') {
            if (!openLogin || view.route.place !== 'vm' || view.stopping || view.status !== 'waiting' || !view.waiting?.openIn)
              throw new HttpError(404, '登录页不存在');
            send(await openLogin(key));
          } else if (get) send(view);
          else switch (id) {
            case 'cancel': {
              fields(b); const result = await f.cancelLogin(key);
              send((own ? result : { status: result.status }) satisfies CancelLoginResult); break;
            }
            case 'code': fields(b, 'code'); send(await f.submitLoginCode(key, text(b.code))); break;
            case 'answer':
              fields(b, 'promptId', 'value'); text(b.value, true);
              if (text(b.promptId) !== view.waiting?.prompt?.id) throw new HttpError(409, '问题已变化');
              send(await f.submitLoginAnswer(key, b)); break;
            case 'install': fields(b); send(await f.confirmInstallVm(key)); break;
            case 'retry': fields(b); send(await f.retryLogin(key)); break;
            case 'route': fields(b, 'route'); send(await f.updateLoginRoute(key, route(b.route))); break;
            default: bad();
          }
        }
      } else if (root === 'accounts' && key) {
        const kind = kindOf(key); account(id);
        if (parts.length !== (op === 'actions' ? 5 : 4)) bad();
        if (get && op === 'models') {
          allow(q, 'refresh');
          if (q.refresh !== undefined && !['0', '1', 'true', 'false'].includes(q.refresh)) bad();
          send(await f.models(id, { kind, fresh: q.refresh === '1' || q.refresh === 'true', signal }));
        } else if (get) {
          fields(q); if (op !== 'removal') bad(); send(f.previewRemove(id, kind));
        } else switch (op) {
          case 'label': fields(b, 'label'); await write(() => f.setLabel(id, text(b.label, true), kind)); break;
          case 'disabled': fields(b, 'disabled'); await write(() => f.setDisabled(id, bool(b.disabled), kind)); break;
          case 'shown': fields(b, 'shown'); await write(() => f.setShown(id, bool(b.shown), kind)); break;
          case 'max-runs': fields(b, 'maxRuns'); await write(() => f.setMaxRuns(id, b.maxRuns as number | null, kind)); break;
          case 'group': fields(b, 'groupId'); await write(() => f.setDisplayGroup(id, b.groupId === null ? null : text(b.groupId), kind)); break;
          case 'place': fields(b, 'place'); await write(() => f.confirmInitialPlace(id, place(b.place), kind)); break;
          case 'route': {
            allow(b, 'route', 'login');
            const target = route(b.route);
            const current = f.get(id, kind);
            if (!current) throw new HttpError(404, '账号不存在');
            if (current.place === 'host' || (current.route?.place === 'vm' && current.route.vmId)) {
              json(res, 409, { code: 'ACCOUNT_ROUTE_FIXED', error: '账号位置和线路已固定' }); break;
            }
            const hash = target.place === 'host' && !b.login ? null : client(req);
            const login = b.login === undefined ? undefined : loginOptions(f, kind, target, object(b.login), 'relocate');
            const result = await f.setRoute(id, target, kind, { login });
            if (result.status === 'login-started') { if (!hash) bad(); remember(result.flow, hash); }
            send(result); break;
          }
          case 'remove': {
            allow(b, 'force');
            const force = 'force' in b && bool(b.force);
            await write(() => force ? f.remove(id, kind, true) : f.remove(id, kind));
            break;
          }
          case 'purge': fields(b, 'confirm'); if (b.confirm !== 'purge') bad();
            await write(() => f.purge({ family: familyOfKind(kind), id, confirm: 'purge' }, kind)); break;
          case 'test': fields(b); send(testOutput(await f.test(id, { kind, signal }))); break;
          case 'actions': {
            const name = f.capabilities(kind).actions.find(a => a.name === action)?.name ?? bad();
            const data = payload(name, b);
            const run = () => f.runAction(id, name, { kind, payload: data, signal: name === 'models-view' ? signal : undefined });
            if (name === 'models-view' || name === 'service-status') send(await run()); else await write(run);
            break;
          }
          default: bad();
        }
      } else {
        if (parts.length !== 1) bad();
        if (get) switch (root) {
          case 'capabilities': send(Object.values(f.capabilities())); break;
          case 'accounts': allow(q, 'kind'); send(f.list(q.kind === undefined ? undefined : kindOf(q.kind))); break;
          case 'imports': fields(q, 'kind'); send(f.localImports(kindOf(q.kind))); break;
          case 'groups': send(f.displayGroups().map(({ family, id: groupId, name }) => ({ family, groupId, name }))); break;
          case 'model-map':
            if ('tag' in q) { fields(q, 'tag'); send(await f.modelMapOptions({ tag: tag(q.tag) }, signal)); }
            else { fields(q, 'kind', 'id'); send(await f.modelMapOptions({ kind: kindOf(q.kind), id: account(q.id) }, signal)); }
            break;
          default: bad();
        } else switch (root) {
          case 'active': fields(b, 'kind', 'accountId'); await write(() => f.setActive(kindOf(b.kind), b.accountId === null ? null : account(b.accountId))); break;
          case 'delegate-default': {
            fields(b, 'group', 'accountId'); const { group, accountId } = b;
            if (!isDelegateAccountGroup(group)) bad();
            await write(() => f.setDelegateDefault(group, accountId === null ? null : text(accountId, true))); break;
          }
          case 'dedupe': {
            fields(b, 'family'); const { family } = b;
            if (!isAccountFamily(family)) bad(); await write(() => f.dedupe(family)); break;
          }
          case 'groups': {
            const g = parseGroup(b);
            if (g.op === 'set') bad();
            await write(() => g.op === 'create' ? f.createDisplayGroup(g.family, g.name) : g.op === 'rename'
              ? f.renameDisplayGroup(g.family, g.groupId, g.name) : f.deleteDisplayGroup(g.family, g.groupId)); break;
          }
          case 'model-map': fields(b, 'tag', 'models'); await write(() => f.saveGroupModelMap(tag(b.tag), modelMap(b.models))); break;
          case 'api-models':
            allow(b, 'id', 'baseUrl', 'apiKey', 'authType', 'place');
            if ('id' in b) account(b.id);
            if ('baseUrl' in b) text(b.baseUrl, true);
            if ('apiKey' in b) text(b.apiKey);
            if ('authType' in b && b.authType !== 'apiKey' && b.authType !== 'authToken') bad();
            if ('place' in b) place(b.place);
            send(await f.previewApiModels({ baseUrl: b.id === undefined ? '' : undefined, ...b } as PreviewApiModelsInput, signal)); break;
          default: bad();
        }
      }
    } catch (e) { fail(res, e); }
    finally { res.off('close', abort); }
    return true;
  }
  return Object.assign(handle, {
    allowLoginPage(req: IncomingMessage, authKind: string | undefined, flowId: string) {
      return authKind === 'session' && req.headers['x-cosyee-agent-token'] === undefined && mine(flowId, client(req));
    },
  });
}
