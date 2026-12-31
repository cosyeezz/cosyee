// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { TailnetDevice } from '@cosyee/shared';
import ServerMenu from './ServerMenu';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
});
const flush = async () => {
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
};

const device = (id: string, name: string, ip: string, online = true) =>
  ({
    id,
    name,
    nodeId: 'n-' + id,
    dnsName: name + '.ts.net',
    hostName: name,
    addresses: [ip],
    online,
    os: 'Windows',
    self: false,
    cosyee: null,
    keyExpiryDisabled: false,
  }) as TailnetDevice;
const devices = [
  device('me', 'dane-pc', '100.1.1.1'),
  device('home', 'home-server', '100.2.2.2'),
  device('mac', 'dane-mac', '100.3.3.3'),
];
const servers = devices.map((d) => ({ id: d.id, name: d.name, url: `http://${d.addresses[0]}:7878` }));

type Props = ComponentProps<typeof ServerMenu>;
async function mount(
  over: Partial<NonNullable<Props['client']>> = {},
  setup: Props['onRemoteSetup'] | null = vi.fn(),
  extra: { direct?: Props['direct']; reach?: Props['reach']; goServer?: (url: string) => void } = {},
) {
  const onRemoteSetup = setup ?? undefined;
  const client = {
    tailnetDevices: async () => ({ devices, managed: true }),
    tailnetCred: async () => ({ configured: true }),
    collabPeers: async () => ({ self: 'dane-pc', peers: [] }),
    localNetwork: async () => ({ peers: devices.map((d) => ({ id: d.nodeId, path: 'direct' })) }),
    remoteCheck: vi.fn(async () => ({ ready: true })),
    remoteConnect: vi.fn(async () => ({ ok: true, message: '已打开远程桌面连接 home-server' })),
    ...over,
  } as unknown as NonNullable<Props['client']>;
  const onClose = vi.fn();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() =>
    root!.render(
      <ServerMenu
        onClose={onClose}
        onRemoteSetup={onRemoteSetup}
        client={client}
        shell={{
          __cosyeeServers: JSON.stringify(servers),
          __cosyeePeers: [{ me: true, ips: ['100.1.1.1'] }],
          __cosyeeGoServer: extra.goServer,
        }}
        direct={extra.direct}
        reach={extra.reach}
        origin="http://100.2.2.2:7878"
        bridge
        initial={{ touch: false }}
      />,
    ),
  );
  await flush();
  return { client, onClose };
}
const remoteButtons = () =>
  [...document.body.querySelectorAll('button')].filter((b) => b.getAttribute('aria-label')?.startsWith('远程连接 '));

describe('本机直连优化', () => {
  it('只为中继对端查任务，重新展开继续观察，取消传任务 id，允许重试', async () => {
    const peer = '100.2.2.2';
    const job = { id: 'task', phase: 'ai' as const, message: '尝试其他路径', peer, steps: ['探测'], updatedAt: 1 };
    const direct = vi.fn<NonNullable<Props['direct']>>()
      .mockResolvedValueOnce({ job: null }).mockResolvedValueOnce({ job }).mockResolvedValueOnce({ job })
      .mockResolvedValueOnce({ job: { ...job, phase: 'cancelled' } })
      .mockResolvedValueOnce({ job: { ...job, phase: 'failed', message: '无法打洞' } })
      .mockResolvedValueOnce({ job: { ...job, phase: 'done', saved: true, beforeMs: 398, afterMs: 5 } });
    await mount({ localNetwork: async () => ({ peers: [{ id: 'n-home', path: 'peer-relay' }, { id: 'n-mac', path: 'direct' }] }) as never }, null, { direct });
    const click = async (selector: string) => act(async () => host!.querySelector<HTMLButtonElement>(selector)!.click());
    const more = '[aria-label="home-server 的地址"]';
    await click('[aria-label="dane-mac 的地址"]');
    expect(direct).not.toHaveBeenCalled();
    await click(more);
    expect(direct).toHaveBeenCalledWith(peer, undefined, undefined);
    expect(host!.textContent).toContain('未恢复时由 AI 接手');
    await click('.smd-direct button');
    expect(direct).toHaveBeenLastCalledWith(peer, 'start', undefined);
    await click(more);
    await click(more);
    expect(host!.textContent).toContain('AI 已接手');
    await click('.smd-direct button');
    expect(direct).toHaveBeenLastCalledWith(peer, 'cancel', 'task');
    expect(host!.textContent).toContain('重试');
    await click('.smd-direct button');
    expect(host!.textContent).toContain('无法打洞');
    await click('.smd-direct button');
    expect(host!.textContent).toContain('398 ms → 5 ms');
    expect(host!.textContent).toContain('已保存到我的直连经验');
    expect(host!.querySelector('.smd-direct button')).toBeNull();
  });
});

describe('服务器下拉的远程连接图标', () => {
  it('本机不显示，其他在线机器（含当前选中）在「⋯」前面显示', async () => {
    await mount();
    expect(remoteButtons().map((b) => b.getAttribute('aria-label'))).toEqual(['远程连接 dane-mac', '远程连接 home-server']);
    const acts = remoteButtons()[1].parentElement!;
    expect(acts.lastElementChild?.getAttribute('aria-label')).toBe('home-server 的地址');
  });

  it('没有 onRemoteSetup 时不显示', async () => {
    await mount({}, null);
    expect(remoteButtons()).toHaveLength(0);
  });

  it('凭据齐了直接连接并提示，不转面板', async () => {
    const onRemoteSetup = vi.fn();
    const { client, onClose } = await mount({}, onRemoteSetup);
    await act(async () => remoteButtons()[1].click());
    await flush();
    expect(client.remoteConnect).toHaveBeenCalledWith('n-home');
    expect(onRemoteSetup).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('已打开远程桌面连接 home-server');
  });

  it('还缺凭据时关下拉、转到 Tailscale 面板，不连接', async () => {
    const onRemoteSetup = vi.fn();
    const { client, onClose } = await mount({ remoteCheck: vi.fn(async () => ({ ready: false })) as never }, onRemoteSetup);
    await act(async () => remoteButtons()[0].click());
    await flush();
    expect(client.remoteConnect).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
    expect(onRemoteSetup).toHaveBeenCalledWith({ nodeId: 'n-mac', name: 'dane-mac' });
  });

  it('connect 要辅助功能授权时把引导文案交给面板', async () => {
    const onRemoteSetup = vi.fn();
    await mount(
      { remoteConnect: vi.fn(async () => ({ ok: true, message: '需要授权', guide: 'accessibility' })) as never },
      onRemoteSetup,
    );
    await act(async () => remoteButtons()[0].click());
    await flush();
    expect(onRemoteSetup).toHaveBeenCalledWith({ nodeId: 'n-mac', name: 'dane-mac', guide: '需要授权' });
  });
});

describe('服务器下拉的远程桌面会话指标徽标', () => {
  const stats = {
    id: 'RDP-Tcp 0',
    clientIp: '100.1.1.1',
    resolution: '2560x1440',
    fps: 59.6,
    inputFps: 60,
    skipped: { client: 0, network: 0, server: 0 },
    encodeMs: 4,
    frameQuality: 90,
    rttMs: 12,
    bandwidthKbps: 80000,
    lossPct: 0,
    sentKbps: 3000,
    transport: 'udp' as const,
    quality: 'good' as const,
    at: 1,
  };
  const badges = () => [...document.body.querySelectorAll('.rss-meter')];

  it('只在有会话的那一行显示，按 nodeId 匹配，文案为帧率和延迟', async () => {
    await mount({
      remoteOutgoing: vi.fn(async () => ({ sessions: [{ nodeId: 'n-home', name: 'home-server', host: '100.2.2.2', stats }] })) as never,
    });
    expect(badges()).toHaveLength(1);
    expect(badges()[0]!.textContent).toContain('60 fps · 12 ms');
    const acts = remoteButtons().find((b) => b.getAttribute('aria-label') === '远程连接 home-server')!.parentElement!;
    expect(acts.firstElementChild).toBe(badges()[0]);
  });

  it('按 IP 匹配；拿不到指标时仍显示徽标', async () => {
    await mount({
      remoteOutgoing: vi.fn(async () => ({
        sessions: [{ nodeId: null, name: '100.3.3.3', host: '100.3.3.3', stats: null, reason: '对方没有安装 Cosyee，看不到指标' }],
      })) as never,
    });
    expect(badges()).toHaveLength(1);
    const acts = remoteButtons().find((b) => b.getAttribute('aria-label') === '远程连接 dane-mac')!.parentElement!;
    expect(acts.contains(badges()[0]!)).toBe(true);
  });

  it('没有 remoteOutgoing 或没有会话时不显示', async () => {
    await mount();
    expect(badges()).toHaveLength(0);
  });
});

describe('服务器下拉的行首、延迟与选中', () => {
  const lats = () => [...document.body.querySelectorAll('.smd-lat')].map((e) => e.textContent);

  it('本机行首写直连；远程机器行尾显示探测延迟；选中行有光带、没有对勾', async () => {
    await mount({
      localNetwork: async () => ({
        peers: devices.map((d, i) => ({
          id: d.nodeId,
          path: 'direct',
          probe: { at: Date.now(), kind: 'direct', via: '', latencyMs: [1, 12, 3.1][i] },
        })),
      }),
    } as never);
    expect([...document.body.querySelectorAll('.smd-lead')].map((e) => e.textContent)).not.toContain('本机');
    // 本机不显示延迟，按名称排序：dane-mac、home-server
    expect(lats()).toEqual(['3.1 ms', '12 ms']);
    const cur = document.body.querySelector('.smd-row.is-cur')!;
    expect(cur.querySelector('.smd-beam')).not.toBeNull();
    expect(document.body.querySelector('.smd-row__ck')).toBeNull();
  });

  it('没有探测结果的机器打开后补测一次', async () => {
    const localNetworkProbe = vi.fn(async (id: string) => ({ peers: [{ id, probe: { at: Date.now(), kind: 'derp', via: '', latencyMs: 186 } }] }));
    await mount({ localNetworkProbe } as never);
    await flush();
    expect(localNetworkProbe.mock.calls.map((c) => c[0]).sort()).toEqual(['n-home', 'n-mac']);
    expect(lats()).toEqual(['186 ms', '186 ms']);
    expect(document.body.querySelector('.smd-lat.is-slow')).not.toBeNull();
  });
});

describe('服务器下拉的切换与探活', () => {
  const mainOf = (name: string) =>
    [...document.body.querySelectorAll<HTMLButtonElement>('.smd-row__main')].find(
      (b) => b.querySelector('.smd-row__name')?.textContent === name,
    )!;
  const deferred = () => {
    let resolve!: (v: boolean) => void;
    const promise = new Promise<boolean>((r) => (resolve = r));
    return { promise, resolve };
  };

  it('7879 没响应的已保存机器行可点，置灰并带提示', async () => {
    await mount();
    const mac = mainOf('dane-mac');
    expect(mac.getAttribute('aria-disabled')).toBe('false');
    expect(mac.title).toBe('Cosyee 服务未响应，可能无法打开');
    expect(mac.closest('.smd-row')!.classList.contains('is-dev')).toBe(true);
  });

  it('探活通了关下拉并跳转', async () => {
    const reach = vi.fn(async () => true);
    const goServer = vi.fn();
    const { onClose } = await mount({}, vi.fn(), { reach, goServer });
    await act(async () => mainOf('dane-mac').click());
    await flush();
    expect(reach).toHaveBeenCalledWith('http://100.3.3.3:7878');
    expect(onClose).toHaveBeenCalled();
    expect(goServer).toHaveBeenCalledWith('http://100.3.3.3:7878');
  });

  it('探活中行显示忙碌态，重复点击忽略；不通时下拉不关，提示「仍然打开」', async () => {
    const d = deferred();
    const reach = vi.fn(() => d.promise);
    const goServer = vi.fn();
    const { onClose } = await mount({}, vi.fn(), { reach, goServer });
    await act(async () => mainOf('dane-mac').click());
    const row = mainOf('dane-mac').closest('.smd-row')!;
    expect(row.classList.contains('is-busy')).toBe(true);
    expect(mainOf('dane-mac').getAttribute('aria-busy')).toBe('true');
    expect(row.textContent).toContain('检查中…');
    await act(async () => mainOf('dane-mac').click());
    await act(async () => mainOf('dane-pc').click());
    expect(reach).toHaveBeenCalledTimes(1);

    await act(async () => d.resolve(false));
    await flush();
    expect(row.classList.contains('is-busy')).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(goServer).not.toHaveBeenCalled();
    const toast = document.body.querySelector('.smd-toast')!;
    expect(toast.textContent).toContain('连不上 dane-mac');
    const anyway = [...toast.querySelectorAll('button')].find((b) => b.textContent === '仍然打开')!;
    await act(async () => anyway.click());
    expect(onClose).toHaveBeenCalled();
    expect(goServer).toHaveBeenCalledWith('http://100.3.3.3:7878');
    expect(document.body.querySelector('.smd-toast')).toBeNull();
  });

  it('当前选中行点了不探活也不跳', async () => {
    const reach = vi.fn(async () => true);
    const goServer = vi.fn();
    await mount({}, vi.fn(), { reach, goServer });
    await act(async () => mainOf('home-server').click());
    await flush();
    expect(reach).not.toHaveBeenCalled();
    expect(goServer).not.toHaveBeenCalled();
  });

  it('默认探活用 no-cors fetch，网络错误算不通', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const goServer = vi.fn();
      await mount({}, vi.fn(), { goServer });
      await act(async () => mainOf('dane-mac').click());
      await flush();
      expect(fetchMock).toHaveBeenCalledWith('http://100.3.3.3:7878', expect.objectContaining({ mode: 'no-cors' }));
      expect(goServer).not.toHaveBeenCalled();
      expect(document.body.querySelector('.smd-toast')?.textContent).toContain('连不上 dane-mac');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
