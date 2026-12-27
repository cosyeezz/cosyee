import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CapabilityEdit, CapabilitySettingsInput, SkillScanRow, SkillSyncSelection } from '@cosyee/shared';
import type { Manager } from '../claude/manager.js';
import type { PrivateEndpoint } from '../decisionEngine/service.js';
import { DecisionFailure, record } from '../decisionEngine/protocol.js';
import { assertVaultSessionOnly, type AuthedRequest, type VaultService } from '../vault/index.js';
import { HttpError } from '../workspaces.js';
import { isSafeId } from '../engine/shared/pathIds.js';
import { within } from './files.js';
import type { SkillEnvironment } from './skills.js';

type Input = Record<string,unknown>;
interface Route {
  local: boolean;
  method: string;
  resource: string;
  vault?: VaultService;
  manager: Pick<Manager,'capabilities'|'capabilitySession'>;
  workspace: (id:string, hint:unknown) => Promise<string>;
  body(): Promise<Input>;
}
function validate(ok:unknown): asserts ok {
  if (!ok) throw new HttpError(400, '能力设置不合法');
}
function fields(body:Input, keys:string[]) {
  validate(record(body) && Object.keys(body).every(k=>keys.includes(k)));
}
function display(row:SkillScanRow, env:SkillEnvironment) {
  const base = row.range === 'global' ? env.home : env.project;
  const hint = row.range === 'global' ? '~' : '<项目>';
  const relative = base && within(base,row.source) ? path.relative(base,row.source).replaceAll('\\','/') : '';
  const source = relative && !/synced|accounts|plugins\/cache/.test(relative)
    ? hint+'/'+relative : row.agent+' 已配置目录';
  return {...row, source, target:hint+'/.agents/skills'};
}
function selections(raw:unknown):SkillSyncSelection[] {
  validate(Array.isArray(raw) && raw.length > 0 && raw.length <= 512);
  const seen=new Set<string>();
  for (const row of raw) {
    fields(row,['id','choice','revision']);
    validate(typeof row.id === 'string' && /^[a-f0-9]{64}$/.test(row.id)
      && !seen.has(row.id) && typeof row.revision === 'string' && /^[a-f0-9]{64}$/.test(row.revision)
      && (row.choice === undefined || ['replace','keep'].includes(row.choice)));
    seen.add(row.id);
  }
  return raw;
}

/** Invoked only after the normal host/origin & login checks. No CLI/agent path grants these operations. */
export async function capabilityRoute(req: IncomingMessage, res: ServerResponse, api: Route) {
  const {resource, manager, method} = api;
  if (!api.local) throw new HttpError(403,'能力管理仅限本机');
  const decisions = resource.startsWith('/api/decision-engine');
  const sensitive = decisions && method !== 'GET' || resource === '/api/capabilities/preferences';
  assertVaultSessionOnly(req as AuthedRequest,sensitive ? api.vault : undefined);
  res.setHeader('cache-control','no-store');
  const hub = manager.capabilities;
  if (!hub) throw new HttpError(503, '能力服务未启用');
  const stop = new AbortController();
  const cancel = () => { if (!res.writableEnded) stop.abort(); };
  res.once('close',cancel);
  try {
    if (resource === '/api/decision-engine' && method === 'GET') return hub.decisions.view();
    if (method !== 'POST') throw new HttpError(405,'不支持的操作');
    validate(/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? ''));
    const body = await api.body();
    validate(record(body));
    stop.signal.throwIfAborted();
    if (decisions) {
      if (resource === '/api/decision-engine/configure') {
        fields(body,['endpoints','revision','defaults']);
        validate(Array.isArray(body.endpoints) && record(body.defaults) && typeof body.revision==='string');
        if (body.revision !== hub.decisions.view().revision) throw new HttpError(409,'决策服务已更改，请刷新');
        const view = hub.decisions.configure(body.endpoints as PrivateEndpoint[],body.defaults,body.revision);
        hub.invalidate();
        return view;
      }
      if (resource === '/api/decision-engine/test') {
        fields(body,['id','revision']);
        validate(typeof body.id==='string' && body.revision===hub.decisions.view().revision);
        const checked = await hub.decisions.test(body.id, stop.signal);
        return {...checked, registry:hub.decisions.view()};
      }
      throw new HttpError(404,'未提供此决策操作');
    }
    const {session:id,workspace,...value} = body;
    validate(isSafeId(id));
    const project = await api.workspace(id,workspace);
    const scope = await manager.capabilitySession(id,project);
    validate(path.relative(project,scope.binding.project)==='');
    if (workspace !== undefined) validate(typeof workspace==='string' && path.isAbsolute(workspace)
      && path.relative(workspace,scope.binding.project)==='');
    stop.signal.throwIfAborted();
    switch (resource) {
      case '/api/capabilities/view':
        fields(value,[]);
        return scope.view();
      case '/api/capabilities/events':
        fields(value,[]);
        return scope.activity();
      case '/api/capabilities/search':
        fields(value,['query','type','limit']);
        validate(typeof value.query==='string');
        return await scope.search(value as unknown as import('@cosyee/shared').CapabilityQuery,stop.signal);
      case '/api/capabilities/scan': {
        fields(value,[]);
        const env=scope.environment(false);
        return hub.native(scope).map(row=>display(row,env));
      }
      case '/api/capabilities/sync':
        fields(value,['selections']);
        return hub.synchronize(scope,selections(value.selections));
      case '/api/capabilities/update':
      case '/api/capabilities/preferences': {
        const edit = resource.endsWith('/update');
        fields(value, edit ? ['id','mode','keywords','revision'] :
          ['revision','consentVersion','summaryBudget','allowDecision','allowAuxiliary','allowRecent']);
        if (value.revision !== scope.currentRevision()) throw new HttpError(409,'能力目录已更改，请刷新');
        return edit ? scope.edit(value as unknown as CapabilityEdit) :
          scope.configure(value as unknown as CapabilitySettingsInput);
      }
      default: throw new HttpError(404,'未提供此能力操作');
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error instanceof DecisionFailure) {
      const reason = {invalid:'协议、配置或响应不合法',unavailable:'服务不可用',timeout:'连接超时',unauthorized:'认证失败'};
      throw new HttpError(error.code === 'invalid' ? 400 : 502,reason[error.code]);
    }
    throw new HttpError(400, '能力操作未完成，请检查权限和当前会话');
  } finally { res.off('close',cancel); }
}
