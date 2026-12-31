import type { ManageClient } from './client';

export function vmServices(id: string): Pick<ManageClient, 'vmCli' | 'vmPolicy' | 'saveVmPolicy'> {
  const query = `?vmId=${encodeURIComponent(id)}`;
  async function request<T>(url: string, method: string, signal?: AbortSignal, body?: unknown): Promise<T> {
    const response = await fetch(url, {
      method, signal, cache: 'no-store', headers: { 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json();
    if (!response.ok) throw new Error(typeof data?.error === 'string' ? data.error : data?.error?.message || '虚拟机请求失败');
    return data;
  }
  return {
    vmCli: (type, method, signal) => request(`/api/vm-cli${query}&type=${encodeURIComponent(type)}`, method, signal),
    vmPolicy: signal => request(`/api/vm-policy${query}`, 'GET', signal),
    saveVmPolicy: policy => request(`/api/vm-policy${query}`, 'PUT', undefined, policy),
  };
}
