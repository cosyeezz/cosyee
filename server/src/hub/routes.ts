import type { HubApi } from './api.js';

export async function hubRoute(
  api: (Pick<HubApi, 'handle'> & { beginRequest?(): Pick<HubApi, 'handle'> }) | undefined,
  method: string,
  path: string,
  readBody: () => Promise<unknown>,
  current?: () => boolean,
): Promise<ReturnType<HubApi['handle']>> {
  // 按原始路径匹配，不能将多余路径经 URL 归一化后当作用户操作。
  const write = path === '/api/hub/send' || path === '/api/hub/action';
  if (!write && path !== '/api/hub') return { status: 404, body: { error: '未找到' } };
  if (method !== (write ? 'POST' : 'GET')) return { status: 405, body: { error: '请求方法不支持' } };
  if (!api) return { status: 503, body: { error: '管家服务不可用' } };
  let request = api;
  try {
    if (write && api.beginRequest) request = api.beginRequest();
  } catch { return { status: 503, body: { error: '管家服务不可用' } }; }
  const body = write ? await readBody() : undefined;
  try {
    if (write && current && !current()) return { status: 409, body: { error: '管家项目已变化，请刷新后重新确认' } };
    return request.handle(method, path, body);
  } catch {
    return { status: 503, body: { error: '暂时无法核实，请用原操作号重试' } };
  }
}
