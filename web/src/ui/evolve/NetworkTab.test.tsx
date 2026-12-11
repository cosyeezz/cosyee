// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { NetworkStatus } from '@cosyee/shared';
import { NetworkTab } from './NetworkTab';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
function mount(el: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(el));
}
const flush = async () => { await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); }); };

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  vi.unstubAllGlobals();
});

const base = {
  name: 'x', hostName: 'x', os: 'linux', online: true, active: true, curAddr: '', relay: 'volc-gz', peerRelay: '',
  lastHandshake: null, lastSeen: null, rxBytes: 0, txBytes: 0, keyExpiry: null, expired: false, endpoints: [], relayRounds: 0,
};
const status: NetworkStatus = {
  available: true, cli: 'tailscale', at: 1, watchedAt: null, watching: false, optimizing: [], keepAlive: true, keepAliveSetting: true, proxyExits: ['192.255.136.61'], proxyProcs: ['verge-mihomo'],
  self: { name: 'mbp', dns: 'mbp.ts.net', ip: '100.64.0.1', os: 'macOS', version: '1.102.3-t', backendState: 'Running', addrs: ['1.1.1.1:41641'], derp: 'volc-gz' },
  peers: [
    { ...base, id: 'a', name: 'home-server', dns: 'home-server.ts.net', ip: '100.64.0.2', path: 'direct', curAddr: '183.15.4.230:41641',
      diagnosis: { verdict: 'direct_wan', title: '已直连（公网）', detail: '', advice: [], scope: 'none' } },
    { ...base, id: 'b', name: 'far', dns: 'far.ts.net', ip: '100.64.0.3', path: 'derp', flips: 4, pathSince: 1,
      diagnosis: { verdict: 'local_udp_proxied', title: '本机 UDP 可能被代理接管', detail: 'd', advice: ['改本机'], scope: 'local', persistent: true } },
  ],
};

function stub(handler: (url: string, init?: RequestInit) => unknown) {
  const f = vi.fn(async (url: string, init?: RequestInit) => ({ ok: true, status: 200, json: async () => handler(String(url), init) }));
  vi.stubGlobal('fetch', f);
  return f;
}

describe('NetworkTab', () => {

  it('Windows 显示绕开代理 TUN 开关与自动回退提示，DERP 节点列出中继候选', async () => {
    const st: NetworkStatus = {
      ...status,
      self: { ...status.self!, bypassTun: false },
      bypassAutoOff: { at: 2, reason: '开启绕开代理 TUN 时 UDP 探测失败' },
      netcheck: { udp: true, portMapping: [], at: 1 },
      peers: [
        status.peers[0]!,
        { ...status.peers[1]!, diagnosis: { ...status.peers[1]!.diagnosis, relayCandidates: [
          { id: 'a', name: 'home-server', ip: '100.64.0.2', curAddr: '183.15.4.230:41641', os: 'windows', mode: 'managed', grantText: 'G-A' },
          { id: 'c', name: 'hs-hn', ip: '100.64.0.9', curAddr: '1.2.3.4:41641', os: 'linux', mode: 'manual',
            command: 'tailscale set --relay-server-port=41642', hint: '放行 UDP 41642', grantText: 'G-C' },
        ] } },
      ],
    };
    const f = stub((url) => (url.endsWith('/relay') ? { ok: true, relayPort: 41642, grant: 'no_permission', grantText: 'G-A' } : st));
    const onNotice = vi.fn();
    mount(<NetworkTab active kick={0} onNotice={onNotice} onFix={vi.fn()} />);
    await flush();
    let text = host!.textContent!;
    expect(text).toContain('绕开代理 TUN');
    expect(text).toContain('已自动关闭');
    expect(text).toContain('UDP 探测失败');
    expect(text).toContain('路由器端口映射：无');
    const row = [...host!.querySelectorAll<HTMLButtonElement>('.cz-evolve-peer__main')].find((b) => b.textContent!.includes('far'))!;
    await act(async () => { row.click(); });
    text = host!.textContent!;
    expect(text).toContain('tailscale set --relay-server-port=41642');
    expect(text).toContain('G-C');
    expect(text).not.toContain('G-A');
    const on = [...host!.querySelectorAll('button')].find((b) => b.textContent === '开启中继')!;
    await act(async () => { on.click(); });
    await flush();
    const call = f.mock.calls.find(([u]) => String(u).endsWith('/relay'))!;
    expect(JSON.parse(String(call[1]!.body))).toEqual({ target: '100.64.0.2', enabled: true });
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('policy_file'));
    expect(host!.textContent).toContain('G-A');
  });

  it('非 Windows（bypassTun 为空）不显示绕开开关', async () => {
    stub(() => status);
    mount(<NetworkTab active kick={0} onNotice={vi.fn()} onFix={vi.fn()} />);
    await flush();
    expect(host!.textContent).not.toContain('绕开代理 TUN');
  });
  it('列出节点路径与结论，本机问题可交给模型修复', async () => {
    stub((url) => (url.endsWith('/fix') ? { text: '修复提示' } : status));
    const onFix = vi.fn();
    mount(<NetworkTab active kick={0} onNotice={vi.fn()} onFix={onFix} />);
    await flush();
    const text = host!.textContent!;
    expect(text).toContain('home-server');
    expect(text).toContain('直连');
    expect(text).toContain('DERP 中继');
    expect(text).toContain('持续中继');
    expect(text).toContain('verge-mihomo');
    expect(text).toContain('切换 4 次');
    expect(text).toContain('保活中');
    const btn = [...host!.querySelectorAll('button')].find((b) => b.textContent === '交给模型修复')!;
    await act(async () => { btn.click(); });
    await flush();
    expect(onFix).toHaveBeenCalledWith('修复提示');
  });

  it('只有未直连的节点有「优化」按钮，点后带 peer id 发请求', async () => {
    const f = stub(() => status);
    const onNotice = vi.fn();
    mount(<NetworkTab active kick={0} onNotice={onNotice} onFix={vi.fn()} />);
    await flush();
    const opts = [...host!.querySelectorAll('button')].filter((b) => b.textContent === '优化');
    expect(opts).toHaveLength(1);
    await act(async () => { opts[0]!.click(); });
    await flush();
    const call = f.mock.calls.find(([u]) => String(u).endsWith('/optimize'))!;
    expect(JSON.parse(String(call[1]!.body))).toEqual({ peer: 'b' });
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('far 仍未直连'));
  });

  it('保活开关发送设置', async () => {
    const f = stub(() => status);
    const onNotice = vi.fn();
    mount(<NetworkTab active kick={0} onNotice={onNotice} onFix={vi.fn()} />);
    await flush();
    const sw = host!.querySelector('[aria-label="直连保活"]') as HTMLButtonElement;
    expect(sw.getAttribute('aria-checked')).toBe('true');
    await act(async () => { sw.click(); });
    await flush();
    const call = f.mock.calls.find(([u, i]) => String(u).endsWith('/settings') && String(i?.body).includes('keepAlive'))!;
    expect(JSON.parse(String(call[1]!.body))).toEqual({ keepAlive: false });
    expect(onNotice).toHaveBeenCalledWith('已关闭直连保活');
  });

  it('本机没有 tailscale 时显示原因', async () => {
    stub(() => ({ ...status, available: false, self: null, peers: [], reason: '本机 Tailscale 没有登录' }));
    mount(<NetworkTab active kick={0} onNotice={vi.fn()} onFix={vi.fn()} />);
    await flush();
    expect(host!.textContent).toContain('本机 Tailscale 没有登录');
  });

  it('闲置节点有上次探测时显示上次结果与端点；无记录且探测中显示探测中', async () => {
    const idleStatus: NetworkStatus = {
      ...status,
      optimizing: ['idle2'],
      peers: [
        {
          ...base, id: 'idle1', name: 'mac-mini', dns: 'mac-mini.ts.net', ip: '100.64.0.4', path: 'idle',
          lastProbe: { path: 'direct', endpoint: '183.15.4.230:41641', at: Date.parse('2026-12-02T00:00:00Z') },
          diagnosis: { verdict: 'idle', title: '闲置 · 上次直连（15 分钟前）', detail: '上次探测为直连', advice: [], scope: 'none' },
        },
        {
          ...base, id: 'idle2', name: 'nas', dns: 'nas.ts.net', ip: '100.64.0.5', path: 'idle',
          diagnosis: { verdict: 'idle', title: '闲置 · 探测中…', detail: '正在后台探测', advice: [], scope: 'none' },
        },
      ],
    };
    stub(() => idleStatus);
    mount(<NetworkTab active kick={0} onNotice={vi.fn()} onFix={vi.fn()} />);
    await flush();
    const text = host!.textContent!;
    expect(text).toContain('上次 183.15.4.230:41641');
    expect(text).toContain('闲置 · 上次直连（15 分钟前）');
    expect(text).toContain('闲置 · 探测中…');
    expect(text).not.toContain('闲置未测');
  });
});
