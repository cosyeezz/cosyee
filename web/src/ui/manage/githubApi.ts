import type { GitHubAccount, GitHubLogin, GitHubLoginStatus } from '@cosyee/shared';
import { uiClientHeader } from '../../core/uiClient';

async function request<T>(path: string, method = 'GET'): Promise<T> {
  const res = await fetch(`/api/github/${path}`, {
    method, headers: { ...uiClientHeader(), 'Content-Type': 'application/json' },
    body: method === 'GET' ? undefined : '{}',
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message ?? data.error ?? `GitHub 请求失败（${res.status}）`);
  return data;
}

// 仅保留本页面会话中的设备码。切换页签时即使发码请求尚未返回，也能接续同一个流程。
let pending: Promise<GitHubLogin> | undefined;
export const githubApi = {
  account: () => request<GitHubAccount>('account'),
  resume: () => pending,
  login: () => pending ??= request<GitHubLogin>('login', 'POST').catch(error => { pending = undefined; throw error; }),
  finish: (flow: Promise<GitHubLogin>) => { if (flow === pending) pending = undefined; },
  status: (id: string, cancel = false) => request<GitHubLoginStatus>(`login/${encodeURIComponent(id)}`, cancel ? 'DELETE' : 'GET'),
  logout: () => request<{ ok: true }>('logout', 'POST'),
};
