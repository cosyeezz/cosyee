// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { TailnetAdminMachine, TailnetAdminState, TailnetNode, TailnetOverview } from '@cosyee/shared';
import TailnetPanel, { matchMachine, staleMachines } from './TailnetPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
function mount(el: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(el));
}
const flush = async () => { await act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); }); };
const buttons = () => [...document.body.querySelectorAll('button')];
const click = async (text: string) => {
  const b = buttons().find((x) => x.textContent?.includes(text));
  if (!b) throw new Error(`没有按钮：${text}`);
  await act(async () => { b.click(); });
  await flush();
};

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  vi.unstubAllGlobals();
});

const NOW = Date.parse('2026-12-02T00:00:00Z');
const node = (o: Partial<TailnetNode>): TailnetNode => ({
  id: 'n', name: 'x', dns: 'x.t.ts.net', hostName: 'x', ip: '100.64.0.9', ips: [], os: 'linux', self: false, online: true,
  lastSeen: null, keyExpiry: null, expired: false, cosyee: null, ...o,
});
const machine = (o: Partial<TailnetAdminMachine>): TailnetAdminMachine => ({
  id: 'm', nodeId: '', name: 'x', addresses: [], os: 'linux', clientVersion: '', lastSeen: null, online: false, keyExpiryDisabled: false, expires: null, ...o,
});

const overview: TailnetOverview = {
  backendState: 'Running', version: '1.106.1-t', tailnet: 'tail1234.ts.net',
  self: node({ id: 'nSelf', name: 'mac', ip: '100.64.0.1', os: 'macOS', self: true }),
  peers: [
    node({ id: 'nWin', name: 'win', ip: '100.64.0.2', os: 'windows', cosyee: { builtin: '1.106.1', cli: true, daemon: null, relayPort: 41642, os: 'windows' } }),
    node({ id: 'nOld', name: 'old', ip: '100.64.0.4', online: false, lastSeen: '2026-09-01T00:00:00Z' }),
  ],
};
const admin: TailnetAdminState = {
  loggedIn: true, consoleUrl: 'https://login.tailscale.com/admin/machines',
  machines: [
    machine({ id: 'm-old', nodeId: 'nOld', name: 'old', addresses: ['100.64.0.4'], lastSeen: '2026-09-01T00:00:00Z' }),
    machine({ id: 'm-win', name: 'win', addresses: ['100.64.0.2'], online: true }),
  ],
};

function stub(handler: (url: string, init?: RequestInit) => unknown) {
  const f = vi.fn(async (url: string, init?: RequestInit) => ({ ok: true, status: 200, json: async () => handler(String(url), init) }));
  vi.stubGlobal('fetch', f);
  return f;
}

describe('TailnetPanel 工具函数', () => {
  it('后台机器按节点 ID 或 IP 对应', () => {
    expect(matchMachine(overview.peers[1]!, admin.machines)?.id).toBe('m-old');
    expect(matchMachine(overview.peers[0]!, admin.machines)?.id).toBe('m-win');
    expect(matchMachine(overview.self!, admin.machines)).toBeUndefined();
  });

  it('只把离线超过天数的机器列入清理', () => {
    const list = [...admin.machines, machine({ id: 'recent', lastSeen: '2026-11-30T00:00:00Z' }), machine({ id: 'never' })];
    expect(staleMachines(list, 30, NOW).map((m) => m.id)).toEqual(['m-old']);
    expect(staleMachines(list, 120, NOW)).toEqual([]);
  });
});

describe('TailnetPanel', () => {
  it('列出节点，装了 Cosyee 的节点标出中继', async () => {
    stub(() => overview);
    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();
    const text = document.body.textContent!;
    expect(text).toContain('tail1234.ts.net · 3 台机器 · v1.106.1');
    expect(text).toContain('win');
    expect(text).toContain('Cosyee');
    expect(text).toContain('中继');
    expect(text).toMatch(/离线 · \d+ 天前/);
  });

  it('批量清理先列清单，确认后才发删除请求', async () => {
    const f = stub((url) => {
      if (url.includes('/api/tailnet/admin/delete')) return { done: ['m-old'] };
      if (url.includes('/api/tailnet/admin')) return admin;
      return overview;
    });
    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();
    await click('连接后台');
    expect(document.body.textContent).toContain('已连接 · 2 台');
    await click('查看 1 台');
    expect(document.body.querySelector('.cz-tn-confirm')?.textContent).toContain('old');
    expect(f.mock.calls.some(([u]) => String(u).includes('/admin/delete'))).toBe(false);
    await click('删除 1 台');
    const call = f.mock.calls.find(([u]) => String(u).includes('/admin/delete'))!;
    expect(JSON.parse(String(call[1]!.body))).toEqual({ ids: ['m-old'] });
    expect(document.body.textContent).toContain('已删除 1 台机器');
  });

  it('后台未登录时提示在内置浏览器里登录', async () => {
    stub((url) => (url.includes('/api/tailnet/admin') ? { ...admin, loggedIn: false, machines: [] } : overview));
    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();
    await click('连接后台');
    expect(document.body.textContent).toContain('还没有登录 Tailscale 后台');
    const seen: string[] = [];
    window.addEventListener('cosyee:browser-open', (e) => { seen.push((e as CustomEvent<{ url: string }>).detail.url); e.preventDefault(); }, { once: true });
    await click('在内置浏览器里登录');
    expect(seen).toEqual(['https://login.tailscale.com/admin/machines']);
  });
});
