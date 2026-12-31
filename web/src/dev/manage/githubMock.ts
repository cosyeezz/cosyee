import type { GitHubAccount, VaultStatus } from '@cosyee/shared';
import { mockLedgerSummary } from '../ledger-summary-mock';
import { linesMock } from './linesMock';
import { vmMock } from './vmMock';

export function githubMock(scene = '') {
  let state: GitHubAccount['state'] = scene === 'env' || scene === 'missing-cli' || scene === 'signed-in' ? scene : 'signed-out';
  let lastSyncAt = new Date(Date.now() - 600000).toISOString();
  let polls = 0;
  return (path: string, init?: RequestInit) => {
    if (path.startsWith('/api/vault/')) {
      if (path.endsWith('/sync')) lastSyncAt = new Date().toISOString();
      return Response.json({ state: state === 'missing-cli' ? 'gh_missing' : state === 'signed-out' ? 'gh_logged_out' : 'enabled',
        lastSyncAt: state === 'signed-in' || state === 'env' ? lastSyncAt : undefined, syncing: false, alert: false, files: [],
      } satisfies VaultStatus);
    }
    if (path.endsWith('/account')) return Response.json({ state, login: 'sky', name: 'Sky Chen' });
    if (path.endsWith('/logout')) { state = 'signed-out'; return Response.json({ ok: true }); }
    if (path.endsWith('/login')) {
      polls = 0;
      return Response.json({ id: 'mock', userCode: 'ABCD-EFGH', verificationUrl: 'about:blank', expiresAt: Date.now() + (scene === 'expired' ? 3000 : 900000) });
    }
    if (init?.method === 'DELETE') return Response.json({ state: 'cancelled' });
    if (++polls > 2 && scene !== 'pending') {
      if (scene === 'failed') return Response.json({ state: 'failed' });
      state = 'signed-in';
      return Response.json({ state: 'done' });
    }
    return Response.json({ state: 'pending' });
  };
}

export function installManageMocks(client: import('./mock').MockManageClient, scene: string) {
  const query = new URLSearchParams(location.search);
  const lines = linesMock(query.get('lines') ?? scene, client.publishLines);
  const github = githubMock(query.get('github') ?? '');
  const vm = vmMock(scene, client);
  const original = window.fetch;
  window.fetch = (resource, init) => {
    const url = new URL(resource instanceof Request ? resource.url : resource.toString(), location.href);
    const path = url.pathname;
    if (path.startsWith('/api/engine/lines')) return Promise.resolve(lines(path, init));
    if (path.startsWith('/api/github/') || path.startsWith('/api/vault/')) return Promise.resolve(github(path, init));
    if (path === '/api/ledger/summary') {
      const range = url.searchParams.get('range');
      return Promise.resolve(Response.json(mockLedgerSummary(range === '1d' || range === '30d' ? range : '7d', Date.now(), query.get('scene') === 'empty')));
    }
    const machine = vm(url, init);
    if (machine) return Promise.resolve(machine);
    // 预览不得落到代理后面的真实服务上。
    if (path.startsWith('/api/')) return Promise.resolve(Response.json({ error: `预览没有模拟 ${path}` }, { status: 501 }));
    return original(resource, init);
  };
  return () => { window.fetch = original; };
}
