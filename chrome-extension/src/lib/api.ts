import * as T from '@cosyee/shared';

export type Connection = T.TabsPairResponse & { port: number };
export class ApiError extends Error {
  constructor(public code: T.TabsErrorCode | 'OFFLINE' | 'UNPAIRED', message: string) {
    super(message);
  }
}

export async function connection(): Promise<Connection | undefined> {
  return (await chrome.storage.local.get('connection')).connection;
}

async function request<R>(port: number, path: string, token?: string, body?: unknown): Promise<R> {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口无效');
  const headers: Record<string, string> = {};
  if (token) headers[T.TABS_EXT_TOKEN_HEADER] = token;
  if (body) headers['Content-Type'] = 'application/json';
  const result = await fetch('http://127.0.0.1:' + port + T.TABS_EXT_PREFIX + path, {
    headers, method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    redirect: 'error', credentials: 'omit', cache: 'no-store',
    signal: AbortSignal.timeout(body && path !== 'check' ? 28000 : 5000),
  }).catch(() => { throw new ApiError('OFFLINE', 'Cosyee 未运行'); });
  if (result.ok) return result.json();
  const error: Partial<T.TabsErrorResponse> = await result.json().catch(() => ({}));
  if (token && [401, 403].includes(result.status)) {
    if ((await connection())?.token === token) await chrome.storage.local.remove(['connection', 'settings']);
    throw new ApiError('UNPAIRED', '请重新配对');
  }
  if (result.status === 409 && error.code === 'VAULT_DISABLED')
    throw new ApiError('VAULT_DISABLED', '保险箱未启用');
  throw new ApiError(error.code ?? 'INVALID_REQUEST', error.error || '请求失败 ' + result.status);
}

export async function pair(port: number, data: T.TabsPairRequest) {
  const result = await request<T.TabsPairResponse>(port, 'pair', undefined, data);
  await chrome.storage.local.remove(['settings', 'minutes']);
  await chrome.storage.local.set({ connection: { ...result, port } });
  return result.profileId;
}

export function api(c: Connection) {
  const get = <R>(path: string, query: Record<string, string | undefined> = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, value);
    return request<R>(c.port, path + (params.size ? '?' + params : ''), c.token);
  };
  const post = <R>(path: string, body: unknown) => request<R>(c.port, path, c.token, body);
  return {
    async settings() {
      const settings = await get<T.TabsSettingsResponse>('settings');
      await chrome.storage.local.set({ settings });
      return settings;
    },
    items: (q: T.TabsItemsQuery) => get<T.TabsItemsResponse>('items', { ...q }),
    stats: (q: T.TabsStatsQuery) => get<T.TabsStatsResponse>('stats', { ...q }),
    check: (b: T.TabsCheckRequest) => post<T.TabsCheckResponse>('check', b),
    archive: (b: T.TabsArchiveRequest) => post<T.TabsArchiveResponse>('archive', b),
    restore: (b: T.TabsRestoreRequest) => post<T.TabsRestoreResponse>('restore', b),
    undo: (b: T.TabsUndoArchiveRequest) => post<T.TabsUndoArchiveResponse>('undo-archive', b),
    ai: (b: T.TabsAiSearchRequest) => post<T.TabsAiSearchResponse>('ai-search', b),
    classify: (b: T.TabsClassifyBookmarksRequest) =>
      post<T.TabsClassifyBookmarksResponse>('classify-bookmarks', b),
  };
}
export type Client = ReturnType<typeof api>;