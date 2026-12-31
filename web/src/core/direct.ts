import type { DirectExperience, DirectJob } from '@cosyee/shared';
import { isRemoteHost, reqRemote, shouldUseLocalRemoteBridge } from './api';

export type DirectRequest = (peer: string, action?: 'start' | 'cancel', id?: string) => Promise<{ job: DirectJob | null }>;
export type ExperienceRequest = (action?: 'enable' | 'disable' | 'delete' | 'clear', id?: string) => Promise<{ items: DirectExperience[] }>;

const path = '/api/tailnet/direct';

// reqRemote otherwise falls back to the page origin. Never optimize from a remote web server.
export function canUseLocalDirect() {
  return !new URLSearchParams(location.search).has('dev') && (!isRemoteHost() || shouldUseLocalRemoteBridge());
}

async function local<T>(url: string, body?: object) {
  if (!canUseLocalDirect()) throw new Error('请在本机打开');
  try {
    return await reqRemote<T>(body ? 'POST' : 'GET', url, body);
  } catch (error) {
    if (isRemoteHost()) throw new Error(`本机请求失败，请切回本机重试。${error instanceof Error ? error.message : ''}`);
    throw error;
  }
}

export const directRequest: DirectRequest = (peer, action, id) => action
  ? local(path, { peer, action, id })
  : local(`${path}?peer=${encodeURIComponent(peer)}`);

export const experienceRequest: ExperienceRequest = (action, id) =>
  local(`${path}/experience`, action ? { action, id } : undefined);
