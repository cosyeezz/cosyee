import { describe, expect, it, vi } from 'vitest';
import type { TsStatus } from './cli.js';
import { ManageCallError, TailnetNodes, validHostname } from './nodes.js';
import { AdminNotLoggedIn, RELAY_MARK, TailnetAdmin, addRelayGrant, parseMachines, removeRelayGrant, type TabRunner } from './admin.js';
import type { BackgroundTab } from '../browser/cdpTab.js';

const status: TsStatus = {
  Version: '1.106.1',
  BackendState: 'Running',
  MagicDNSSuffix: 'tail1234.ts.net.',
  Self: { ID: 'nSelf', HostName: 'mac', DNSName: 'mac.tail1234.ts.net.', OS: 'macOS', TailscaleIPs: ['100.64.0.1', 'fd7a:115c:a1e0::1'] },
  Peer: {
    a: { ID: 'nWin', HostName: 'win', DNSName: 'win.tail1234.ts.net.', OS: 'windows', TailscaleIPs: ['100.64.0.2'], Online: true, LastSeen: '0001-01-01T00:00:00Z' },
    b: { ID: 'nPhone', HostName: 'phone', DNSName: 'phone.tail1234.ts.net.', OS: 'android', TailscaleIPs: ['100.64.0.3'], Online: true },
    c: { ID: 'nOld', HostName: 'old', DNSName: 'old.tail1234.ts.net.', OS: 'linux', TailscaleIPs: ['100.64.0.4'], Online: false, LastSeen: '2026-10-01T00:00:00Z' },
  },
};

const remote = { builtin: '1.106.1', cli: true, daemon: null, relayPort: null, os: 'windows' };

function fakeFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => handler(String(input), init)) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

describe('TailnetNodes', () => {
  it('hostname 规则与客户端一致', () => {
    expect(validHostname('my-pc')).toBe(true);
    expect(validHostname('-x')).toBe(false);
    expect(validHostname('a_b')).toBe(false);
    expect(validHostname('a'.repeat(64))).toBe(false);
  });

  it('列表只探测在线的桌面节点，离线和手机不发请求', async () => {
    const fetch = fakeFetch((url) => {
      if (url.startsWith('http://100.64.0.2:7879/manage/v1/tailnet/status')) return Response.json(remote);
      throw new TypeError('fetch failed');
    });
    const nodes = new TailnetNodes({ readStatus: async () => status, fetch, localBase: 'http://127.0.0.1:1' });
    const o = await nodes.overview();
    expect(o.tailnet).toBe('tail1234.ts.net');
    expect(o.self?.ip).toBe('100.64.0.1');
    expect(o.peers.map((p) => p.name)).toEqual(['phone', 'win', 'old']);
    expect(o.peers.find((p) => p.name === 'win')?.cosyee).toEqual(remote);
    expect(o.peers.find((p) => p.name === 'win')?.lastSeen).toBeNull();
    const urls = fetch.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes('100.64.0.3') || u.includes('100.64.0.4'))).toBe(false);
    // 30 秒内命中缓存
    await nodes.overview();
    expect(fetch.mock.calls.length).toBe(urls.length);
  });

  it('远程操作只接受 tailnet 里的节点，经对方 7879 执行', async () => {
    const fetch = fakeFetch((url, init) => {
      expect(url).toBe('http://100.64.0.2:7879/manage/v1/tailnet/relay');
      expect(init?.headers).toEqual({ 'Content-Type': 'application/json' });
      expect(JSON.parse(String(init?.body))).toEqual({ enabled: true });
      return Response.json({ relayPort: 41642 });
    });
    const nodes = new TailnetNodes({ readStatus: async () => status, fetch });
    await expect(nodes.rename('8.8.8.8', 'x')).rejects.toThrow('tailnet 里没有这个节点');
    await expect(nodes.rename('100.64.0.2', 'bad name')).rejects.toThrow('名称只能用');
    const r = await nodes.relay('100.64.0.2', true);
    expect(r.relayPort).toBe(41642);
    expect(r.node.name).toBe('win');
  });

  it('对方连不上时报 unreachable，老版本 404 提示升级', async () => {
    const down = new TailnetNodes({ readStatus: async () => status, fetch: fakeFetch(() => { throw new TypeError('fetch failed'); }) });
    await expect(down.restart('100.64.0.2')).rejects.toMatchObject({ unreachable: true });
    const old = new TailnetNodes({ readStatus: async () => status, fetch: fakeFetch(() => Response.json({ error: '未找到' }, { status: 404 })) });
    const err = await old.restart('100.64.0.2').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ManageCallError);
    expect((err as ManageCallError).message).toContain('版本太旧');
  });

  it('读不到本机状态时返回 error 而不是抛错', async () => {
    const nodes = new TailnetNodes({ readStatus: async () => { throw new Error('找不到 tailscale 命令行'); } });
    expect((await nodes.overview()).error).toBe('找不到 tailscale 命令行');
  });
});

describe('relay grant', () => {
  const policy = `{
  // 注释
  "grants": [
    {"src": ["*"], "dst": ["*"], "ip": ["*"]},
  ],
}`;

  it('在 grants 里加一行带标记的 grant，重复添加不变', () => {
    const next = addRelayGrant(policy, '100.64.0.2');
    expect(next).toContain(`"dst": ["100.64.0.2"], "app": {"tailscale.com/cap/relay": []}}, ${RELAY_MARK}`);
    expect(next).toContain('// 注释');
    expect(addRelayGrant(next, '100.64.0.2')).toBe(next);
    expect(removeRelayGrant(next, '100.64.0.2')).toBe(policy);
  });

  it('没有 grants 时新建，移除只删自己那一行', () => {
    const acls = `{\n  "acls": [{"action": "accept", "src": ["*"], "dst": ["*:*"]}],\n}`;
    const next = addRelayGrant(acls, '100.64.0.9');
    expect(next).toMatch(/"grants": \[\n {4}\{"src"/);
    const both = addRelayGrant(next, '100.64.0.8');
    const removed = removeRelayGrant(both, '100.64.0.9');
    expect(removed).toContain('100.64.0.8');
    expect(removed).not.toContain('100.64.0.9');
    expect(removed).toContain('"acls"');
  });
});

describe('TailnetAdmin', () => {
  const tab = (url: string, responder: (js: string) => { status: number; text: string }): TabRunner =>
    (async (_u: string, fn: (t: BackgroundTab) => Promise<unknown>) =>
      fn({
        url: async () => url,
        evaluate: async (js: string) => responder(js),
        responses: async () => [],
        waitForResponse: async () => null,
        status: () => 200,
      } as BackgroundTab)) as TabRunner;

  it('跳到登录页或 403 时视为未登录', async () => {
    expect((await new TailnetAdmin(tab('https://login.tailscale.com/login?next_url=x', () => ({ status: 200, text: '' }))).state()).loggedIn).toBe(false);
    const forbidden = tab('https://login.tailscale.com/admin/machines', () => ({ status: 403, text: '{"status":"error","error":"forbidden - not logged in"}' }));
    expect((await new TailnetAdmin(forbidden).state()).loggedIn).toBe(false);
    await expect(new TailnetAdmin(forbidden).rename('1', 'x')).rejects.toBeInstanceOf(AdminNotLoggedIn);
  });

  it('机器列表兼容不同外壳和字段名', () => {
    const list = parseMachines(
      JSON.stringify({ status: 'ok', data: { machines: [{ id: 'm1', nodeId: 'nWin', name: 'win.tail1234.ts.net', addresses: ['100.64.0.2'], os: 'windows', connectedToControl: true, keyExpiryDisabled: true, lastSeen: '0001-01-01T00:00:00Z' }, { bad: 1 }] } }),
    );
    expect(list).toEqual([
      { id: 'm1', nodeId: 'nWin', name: 'win', addresses: ['100.64.0.2'], os: 'windows', clientVersion: '', lastSeen: null, online: true, keyExpiryDisabled: true, expires: null },
    ]);
    expect(parseMachines('[{"ID":"m2","hostname":"x"}]')[0]?.name).toBe('x');
  });

  it('批量删除遇到第一个失败就停', async () => {
    const seen: string[] = [];
    const admin = new TailnetAdmin(
      tab('https://login.tailscale.com/admin/machines', (js) => {
        const id = /machines\/([^"/]+)/.exec(js)?.[1] ?? '';
        seen.push(id);
        return id === 'b' ? { status: 500, text: '{"status":"error","error":"boom"}' } : { status: 200, text: '{}' };
      }),
    );
    expect(await admin.deleteMachines(['a', 'b', 'c'])).toEqual({ done: ['a'], failed: { id: 'b', error: 'boom' } });
    expect(seen).toEqual(['a', 'b']);
  });

  it('GitOps 拒绝写策略时给出明确提示', async () => {
    const admin = new TailnetAdmin(
      tab('https://login.tailscale.com/admin/machines', (js) =>
        js.includes('"GET"') ? { status: 200, text: JSON.stringify({ status: 'ok', data: { acl: '{\n}' } }) } : { status: 409, text: '{"status":"error","error":"policy file is managed externally (GitOps)"}' },
      ),
    );
    await expect(admin.setRelayGrant('100.64.0.2', true)).rejects.toThrow('GitOps');
  });
});
