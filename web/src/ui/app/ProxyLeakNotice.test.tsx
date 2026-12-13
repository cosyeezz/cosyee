// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { ProxyLeakEvent, ProxyMonitorView, ProxySettings, ServerMsg } from '@cosyee/shared';
import { ProxyLeakNotice, type ProxyLeakNoticeClient } from './ProxyLeakNotice';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  document.querySelectorAll('.cz-topstack').forEach((n) => n.remove());
});

const EV = (id: string, extra: Partial<ProxyLeakEvent> = {}): ProxyLeakEvent => ({
  id, pid: 1, name: 'node.exe', chain: ['node.exe'], remote: '113.108.215.151', remotePort: 443,
  state: 'ESTABLISHED', firstAt: 1, lastAt: 2, count: 1, ...extra,
});

const view = (events: ProxyLeakEvent[], enabled = true): ProxyMonitorView => ({
  enabled, running: true, method: 'poll', platform: 'win32', intervalMs: 2000, lastScanAt: 1, scanMs: 30,
  trackedPids: 3, events, recentCount: events.length,
});

const SETTINGS = { mode: 'system', directCidrs: ['10.0.0.0/8'], directDomains: ['tencent.com'], directBackends: [] } as unknown as ProxySettings;

function makeClient(events: ProxyLeakEvent[], settings: ProxySettings = SETTINGS) {
  let current = view(events);
  let listener: ((m: ServerMsg) => void) | null = null;
  const client: ProxyLeakNoticeClient & { push(m: ServerMsg): void; set(e: ProxyLeakEvent[]): void } = {
    monitor: vi.fn(async () => current),
    settings: vi.fn(async () => settings),
    saveSettings: vi.fn(async (patch: Partial<ProxySettings>) => ({ settings: { ...settings, ...patch } })),
    handle: vi.fn(async (id: string) => { current = view(current.events.filter((e) => e.id !== id)); return current; }),
    subscribe: (l) => { listener = l; return () => { listener = null; }; },
    push: (m) => listener?.(m),
    set: (e) => { current = view(e); },
  };
  return client;
}

async function mount(client: ProxyLeakNoticeClient, props: Partial<Parameters<typeof ProxyLeakNotice>[0]> = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(<ProxyLeakNotice client={client} pollMs={60_000} {...props} />); });
  await act(async () => {});
}

const card = () => document.querySelector('.cz-leaknotice');
const button = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === text) as HTMLButtonElement;

describe('ProxyLeakNotice', () => {
  it('有未处理直连时显示汇总卡，监控关闭或代理关闭时不显示', async () => {
    await mount(makeClient([EV('a', { host: 'codebuddy.cn' }), EV('b')]));
    expect(card()?.textContent).toContain('发现 2 条直连');
    expect(card()?.textContent).toContain('codebuddy.cn');
    act(() => root!.unmount());
    await mount(makeClient([EV('a')], { ...SETTINGS, mode: 'off' } as ProxySettings));
    expect(card()).toBeNull();
  });

  it('加入直连：先保存直连列表再标记已处理', async () => {
    const client = makeClient([EV('a', { host: 'codebuddy.cn' })]);
    const onNotice = vi.fn();
    await mount(client, { onNotice });
    await act(async () => { button('加入直连').click(); });
    expect(client.saveSettings).toHaveBeenCalledWith({ directDomains: ['tencent.com', 'codebuddy.cn'] });
    expect(client.handle).toHaveBeenCalledWith('a', 'direct');
    expect(onNotice).toHaveBeenCalledWith('已把 codebuddy.cn 加进直连列表，不再报警');
    expect(card()).toBeNull();
  });

  it('没有域名时加 IP/32；委派事件改为委派直连', async () => {
    const client = makeClient([EV('a'), EV('b', { backend: 'codebuddy', kind: 'acp' })]);
    await mount(client);
    const adds = [...document.querySelectorAll('button')].filter((b) => b.textContent === '加入直连') as HTMLButtonElement[];
    await act(async () => { adds[0]!.click(); });
    expect(client.saveSettings).toHaveBeenLastCalledWith({ directCidrs: ['10.0.0.0/8', '113.108.215.151/32'] });
    await act(async () => { button('加入直连').click(); });
    expect(client.saveSettings).toHaveBeenLastCalledWith({ directBackends: ['codebuddy'] });
  });

  it('忽略只调处理接口，不改设置', async () => {
    const client = makeClient([EV('a')]);
    await mount(client);
    await act(async () => { button('忽略').click(); });
    expect(client.handle).toHaveBeenCalledWith('a', 'ignore');
    expect(client.saveSettings).not.toHaveBeenCalled();
  });

  it('收起后同样的事件不再弹，新事件推送后重新弹出', async () => {
    const client = makeClient([EV('a')]);
    await mount(client);
    await act(async () => { (document.querySelector('[aria-label="收起直连提醒"]') as HTMLButtonElement).click(); });
    expect(card()).toBeNull();
    client.set([EV('a'), EV('b')]);
    await act(async () => { client.push({ t: 'proxy.leaks', count: 1 }); });
    await act(async () => {});
    expect(card()?.textContent).toContain('发现 2 条直连');
  });

  it('交给 AI 处理把全部事件拼成提示词', async () => {
    const onOptimize = vi.fn();
    await mount(makeClient([EV('a'), EV('b')]), { onOptimize });
    act(() => button('交给 AI 处理').click());
    expect(onOptimize).toHaveBeenCalledTimes(1);
    expect(onOptimize.mock.calls[0]![0]).toContain('绕过网关的直连（2 条）');
  });
});
