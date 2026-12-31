import { TOPOLOGY_ROUTES, VM_INSTANCES_ROUTE, type TopologyView, type VmInstanceView } from '@cosyee/shared';

async function request<T>(url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method: body ? 'POST' : 'GET', cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  if (!response.ok) {
    const code = data?.error?.code ?? data?.code ?? data?.error;
    if (code === 'UNSUPPORTED' && (body as { action?: string })?.action === 'terminal') throw new Error('只能在运行 Cosyee 的电脑上打开');
    if (code === 'vm_not_running') throw new Error('虚拟机未运行，请先启动');
    throw new Error(typeof data?.error === 'string' ? data.error : data?.error?.message || '虚拟机操作失败');
  }
  return data as T;
}

export const listVms = (target?: { type: string; accountId: string }) => request<VmInstanceView[]>(
  target ? `${VM_INSTANCES_ROUTE}?${new URLSearchParams(target)}` : VM_INSTANCES_ROUTE);
export const vmTopology = (id: string) => request<TopologyView>(`${TOPOLOGY_ROUTES.view}?vmId=${encodeURIComponent(id)}`);
export async function vmAction(id: string, action: string, params?: Record<string, unknown>): Promise<void> {
  await request(VM_INSTANCES_ROUTE, { ...params, id, action });
}
