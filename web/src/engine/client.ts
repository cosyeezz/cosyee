import {
  ENGINE_ROUTES as routes,
  type EngineAccountQuery, type EngineApiBodies, type EngineApiResponses, type EngineError,
  type EngineScopeQuery, type EngineType,
} from '@cosyee/shared';

export class EngineHttpError extends Error {
  constructor(readonly status: number, readonly error: EngineError) {
    super(error.message);
    this.name = 'EngineHttpError';
  }
}

type Query = EngineAccountQuery | EngineScopeQuery;
type Params = Query & { v?: 2 };

async function request<T>(
  path: string, query: Params, signal?: AbortSignal,
  method = 'GET', body?: EngineApiBodies[keyof EngineApiBodies],
): Promise<T> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  const response = await fetch(params.size ? `${path}?${params}` : path, {
    method, signal,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    const error = data?.error;
    throw new EngineHttpError(response.status, typeof error?.message === 'string' ? error : {
      code: 'INTERNAL', message: `请求失败（HTTP ${response.status}）`, retryable: response.status >= 500,
    });
  }
  return response.json();
}

type Result = EngineApiResponses;
type Machine = Pick<Query, 'machine'>;

/** 只请求本机，machine 交给服务端转发。 */
export const engineApi = {
  /** 不带 v=2 时服务端返回旧格式的引擎列表 */
  engines: (q: Machine = {}, signal?: AbortSignal) =>
    request<Result['engines']>(routes.engines, { ...q, v: 2 }, signal),
  accounts: (type: EngineType, q: Machine = {}, signal?: AbortSignal) =>
    request<Result['accounts']>(routes.accounts(type), q, signal),
  models: (type: EngineType, q: EngineAccountQuery = {}, signal?: AbortSignal) =>
    request<Result['models']>(routes.models(type), q, signal),
  quota: (type: EngineType, q: EngineAccountQuery = {}, signal?: AbortSignal) =>
    request<Result['quota']>(routes.quota(type), q, signal),
  tools: (type: EngineType, q: EngineScopeQuery = {}, signal?: AbortSignal) =>
    request<Result['tools']>(routes.tools(type), q, signal),
  skills: (type: EngineType, q: EngineScopeQuery = {}, signal?: AbortSignal) =>
    request<Result['skills']>(routes.skills(type), q, signal),
  mcp: (type: EngineType, q: EngineScopeQuery = {}, signal?: AbortSignal) =>
    request<Result['mcp']>(routes.mcp(type), q, signal),
  policy: (type: EngineType, q: Machine = {}, signal?: AbortSignal) =>
    request<Result['policy']>(routes.policy(type), q, signal),
  setPolicy: (type: EngineType, policy: EngineApiBodies['policy'], q: Machine = {}, signal?: AbortSignal) =>
    request<Result['policy']>(routes.policy(type), q, signal, 'PUT', policy),
  session: (id: string, q: Machine = {}, signal?: AbortSignal) =>
    request<Result['session']>(routes.session(id), q, signal),
  configure: (id: string, patch: EngineApiBodies['configure'], q: Machine = {}, signal?: AbortSignal) =>
    request<Result['configure']>(routes.session(id), q, signal, 'PATCH', patch),
  context: (id: string, q: Machine = {}, signal?: AbortSignal) =>
    request<Result['context']>(routes.context(id), q, signal),
  invoke: (id: string, body: EngineApiBodies['invoke'], q: Machine = {}, signal?: AbortSignal) =>
    request<unknown>(routes.invoke(id), q, signal, 'POST', body),
};
