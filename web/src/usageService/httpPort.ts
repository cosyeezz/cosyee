import { Denied, type UsagePort } from './port';

async function post(operation: 'query' | 'detail' | 'export', body: object, signal: AbortSignal) {
  const response = await fetch(`/api/usage-v2/${operation}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
  });
  if (response.status === 403) throw new Denied();
  if (!response.ok) throw new Error(`用量请求失败（HTTP ${response.status}）`);
  return response;
}

export const httpPort: UsagePort = {
  query: async (query, signal) => (await post('query', { query }, signal)).json(),
  detail: async (query, id, signal) => (await post('detail', { query, id }, signal)).json(),
  exportPage: async (query, signal) => (await post('export', { query }, signal)).text(),
};
