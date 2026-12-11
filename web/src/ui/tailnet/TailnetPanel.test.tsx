// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { RemoteCheck, TailnetAuthKey, TailnetCredInfo, TailnetDevice, TailnetDeviceList } from '@cosyee/shared';
import TailnetPanel, {
  type TailnetPanelClient,
  expiringLabel,
  filterDevices,
  offlineText,
  parseTags,
  staleDevices,
} from './TailnetPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
function unmount() {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
}

function mount(el: React.ReactElement) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(el));
}
const flush = async () => {
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
  });
};
const buttons = () => [...document.body.querySelectorAll('button')];
const clickButton = async (match: string | RegExp) => {
  const b = buttons().find((x) => {
    const t = (x.textContent ?? '').trim();
    const label = x.getAttribute('aria-label') ?? '';
    return typeof match === 'string' ? t.includes(match) || label.includes(match) : match.test(t) || match.test(label);
  });
  if (!b) throw new Error(`没有按钮：${String(match)}`);
  await act(async () => {
    b.click();
  });
  await flush();
};
const setInputValue = async (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
};

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const NOW = Date.parse('2026-12-02T00:00:00Z');

const dev = (o: Partial<TailnetDevice>): TailnetDevice => ({
  id: 'd1',
  nodeId: 'n1',
  name: 'device',
  dnsName: 'device.tail1a2b3.ts.net',
  hostName: 'device',
  addresses: ['100.64.0.1'],
  os: 'Linux',
  self: false,
  online: true,
  lastSeen: null,
  clientVersion: '1.80.2',
  updateAvailable: false,
  keyExpiry: null,
  keyExpiryDisabled: false,
  expired: false,
  tags: [],
  cosyee: null,
  ...o,
});

const devicesFixture: TailnetDevice[] = [
  dev({ id: 'd-self', nodeId: 'n-self', name: 'dane-pc', hostName: 'dane-pc', dnsName: 'dane-pc.tail1a2b3.ts.net', addresses: ['100.127.11.101'], os: 'Windows', self: true, online: true }),
  dev({ id: 'd-home', nodeId: 'n-home', name: 'home-server', hostName: 'home-server', dnsName: 'home-server.tail1a2b3.ts.net', addresses: ['100.106.9.14'], os: 'Linux', online: true, clientVersion: '1.76.1', updateAvailable: true }),
  dev({ id: 'd-mac', nodeId: 'n-mac', name: 'danedemacbook-pro', hostName: 'danedemacbook-pro', dnsName: 'danedemacbook-pro.tail1a2b3.ts.net', addresses: ['100.108.140.0'], os: 'macOS', online: true, keyExpiry: '2026-12-08T00:00:00Z' }),
  dev({ id: 'd-old', nodeId: 'n-old', name: 'old-laptop', hostName: 'old-laptop', dnsName: 'old-laptop.tail1a2b3.ts.net', addresses: ['100.64.8.2'], os: 'Windows', online: false, lastSeen: '2026-10-20T00:00:00Z' }),
  dev({ id: 'd-rpi', nodeId: 'n-rpi', name: 'rpi', hostName: 'rpi', dnsName: 'rpi.tail1a2b3.ts.net', addresses: ['100.99.1.1'], os: 'Linux', online: false, lastSeen: '2026-11-29T00:00:00Z' }),
];

const credConfigured: TailnetCredInfo = { configured: true, clientIdHint: 'k123…', tags: ['tag:cosyee'] };
const credEmpty: TailnetCredInfo = { configured: false, clientIdHint: '', tags: ['tag:cosyee'] };

const managedList: TailnetDeviceList = { managed: true, tailnet: 'tail1a2b3.ts.net', devices: devicesFixture };
const localList: TailnetDeviceList = {
  managed: false,
  tailnet: 'tail1a2b3.ts.net',
  devices: devicesFixture.map((d) => ({ ...d, updateAvailable: null, keyExpiryDisabled: null })),
};

function stubFetch(handler: (url: string, init?: RequestInit) => { status?: number; body: unknown } | unknown) {
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    const res = handler(String(url), init);
    if (res && typeof res === 'object' && 'body' in res) {
      const r = res as { status?: number; body: unknown };
      const status = r.status ?? 200;
      return { ok: status >= 200 && status < 300, status, json: async () => r.body };
    }
    return { ok: true, status: 200, json: async () => res };
  });
  vi.stubGlobal('fetch', f);
  return f;
}

describe('TailnetPanel 工具函数', () => {
  it('计算即将过期与已过期标签', () => {
    expect(expiringLabel(dev({ expired: true }), NOW)).toBe('已过期');
    expect(expiringLabel(dev({ keyExpiry: '2026-12-08T00:00:00Z' }), NOW)).toBe('6 天后过期');
    expect(expiringLabel(dev({ keyExpiry: '2026-12-08T00:00:00Z', keyExpiryDisabled: true }), NOW)).toBeNull();
    expect(expiringLabel(dev({ keyExpiry: '2027-02-01T00:00:00Z' }), NOW)).toBeNull();
  });

  it('筛出离线超过指定天数的非本机设备', () => {
    expect(staleDevices(devicesFixture, 30, NOW).map((d) => d.id)).toEqual(['d-old']);
    expect(staleDevices(devicesFixture, 90, NOW)).toEqual([]);
  });

  it('按芯片条件过滤设备', () => {
    expect(filterDevices(devicesFixture, 'all', NOW)).toHaveLength(5);
    expect(filterDevices(devicesFixture, 'off', NOW).map((d) => d.id)).toEqual(['d-old', 'd-rpi']);
    expect(filterDevices(devicesFixture, 'up', NOW).map((d) => d.id)).toEqual(['d-home']);
    expect(filterDevices(devicesFixture, 'exp', NOW).map((d) => d.id)).toEqual(['d-mac']);
    expect(filterDevices(devicesFixture, 'stale', NOW).map((d) => d.id)).toEqual(['d-old']);
  });

  it('解析标签并自动补 tag: 前缀', () => {
    expect(parseTags('cosyee, tag:server  lab')).toEqual(['tag:cosyee', 'tag:server', 'tag:lab']);
    expect(parseTags('  ')).toEqual([]);
  });

  it('格式化离线时长', () => {
    expect(offlineText('2026-11-29T00:00:00Z', NOW)).toBe('离线 3 天');
    expect(offlineText(null, NOW)).toBe('离线');
  });
});

describe('TailnetPanel', () => {
  it('展示头部统计并通过筛选芯片切换列表', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    stubFetch((url) => (url.includes('/api/tailnet/cred') ? credConfigured : managedList));

    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();

    const text = document.body.textContent!;
    expect(text).toContain('3 / 5 在线');
    expect(text).toContain('tail1a2b3.ts.net');
    expect(text).toContain('有新版');
    expect(text).toContain('6 天后过期');

    await clickButton(/^离线/);
    const offItems = [...document.body.querySelectorAll('.cz-tn-dev__title')].map((x) => x.textContent);
    expect(offItems).toEqual(['old-laptop', 'rpi']);

    await clickButton(/^可升级/);
    const upItems = [...document.body.querySelectorAll('.cz-tn-dev__title')].map((x) => x.textContent);
    expect(upItems).toEqual(['home-server']);

    await clickButton(/^即将过期/);
    const expItems = [...document.body.querySelectorAll('.cz-tn-dev__title')].map((x) => x.textContent);
    expect(expItems).toEqual(['danedemacbook-pro']);

    await clickButton(/^全部/);
    expect(document.body.querySelectorAll('.cz-tn-dev')).toHaveLength(5);
  });

  it('未配置凭据时显示本地列表，仅本机可改名，且顶部可展开填写 OAuth 凭据', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    let configured = false;
    const f = stubFetch((url, init) => {
      if (url.includes('/api/tailnet/cred') && init?.method === 'PUT') {
        configured = true;
        return credConfigured;
      }
      if (url.includes('/api/tailnet/cred')) return configured ? credConfigured : credEmpty;
      return configured ? managedList : localList;
    });

    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();

    // 列表仍展示，但不显示添加设备和底部清理
    expect(document.body.querySelectorAll('.cz-tn-dev')).toHaveLength(5);
    expect(document.body.textContent).not.toContain('添加设备');
    expect(document.body.textContent).not.toContain('离线超过 30 天');

    // 本机菜单有改名，他机菜单没有改名和删除
    await clickButton('更多操作：dane-pc');
    expect(document.body.querySelector('.cz-tn-menu')?.textContent).toContain('改名');
    await clickButton('更多操作：home-server');
    const peerMenu = document.body.querySelector('.cz-tn-menu')?.textContent ?? '';
    expect(peerMenu).not.toContain('改名');
    expect(peerMenu).not.toContain('删除设备');

    // 展开 OAuth 客户端表单并保存
    await clickButton('填入 OAuth 客户端');
    expect(document.body.textContent).toContain('devices:core');
    expect(document.body.textContent).toContain('auth_keys');

    const inputs = [...document.body.querySelectorAll<HTMLInputElement>('.cz-tn-cred input')];
    await setInputValue(inputs[0]!, 'kClient123');
    await setInputValue(inputs[1]!, 'tskey-client-secret');
    await setInputValue(inputs[2]!, 'tag:cosyee, lab');
    await clickButton('保存并验证');

    const saveCall = f.mock.calls.find(([u, init]) => String(u).includes('/api/tailnet/cred') && init?.method === 'PUT')!;
    expect(JSON.parse(String(saveCall[1]!.body))).toEqual({
      clientId: 'kClient123',
      clientSecret: 'tskey-client-secret',
      tags: ['tag:cosyee', 'tag:lab'],
    });
    expect(document.body.textContent).toContain('添加设备');
  });

  it('⋯ 菜单支持行内改名、切换密钥过期与行内删除确认', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const f = stubFetch((url, init) => {
      if (url.includes('/api/tailnet/cred')) return credConfigured;
      if (url.includes('/name') && init?.method === 'POST') return { ok: true };
      if (url.includes('/key-expiry') && init?.method === 'POST') return { ok: true };
      if (url.includes('/api/tailnet/devices/d-home') && init?.method === 'DELETE') return { ok: true };
      return managedList;
    });

    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();

    // 改名
    await clickButton('更多操作：home-server');
    await clickButton('改名');
    const renameInput = document.body.querySelector<HTMLInputElement>('.cz-tn-dev__rename input')!;
    await setInputValue(renameInput, 'home-lab');
    await clickButton('保存');
    const renameCall = f.mock.calls.find(([u]) => String(u).includes('/api/tailnet/devices/d-home/name'))!;
    expect(JSON.parse(String(renameCall[1]!.body))).toEqual({ name: 'home-lab' });

    // 关闭密钥过期
    await clickButton('更多操作：danedemacbook-pro');
    await clickButton('关闭密钥过期');
    const expCall = f.mock.calls.find(([u]) => String(u).includes('/api/tailnet/devices/d-mac/key-expiry'))!;
    expect(JSON.parse(String(expCall[1]!.body))).toEqual({ disabled: true });

    // 删除设备（行内确认）
    await clickButton('更多操作：home-server');
    await clickButton('删除设备');
    const confirmRow = document.body.querySelector('li[role="alertdialog"]');
    expect(confirmRow).not.toBeNull();
    expect(confirmRow!.getAttribute('aria-label')).toBe('删除 home-server');
    expect(confirmRow!.textContent).toContain('home-server');
    expect(f.mock.calls.some(([u, init]) => String(u).includes('/api/tailnet/devices/d-home') && init?.method === 'DELETE')).toBe(false);
    const goBtn = [...confirmRow!.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '删除')!;
    await act(async () => {
      goBtn.click();
    });
    await flush();
    expect(f.mock.calls.some(([u, init]) => String(u).includes('/api/tailnet/devices/d-home') && init?.method === 'DELETE')).toBe(true);
  });

  it('底部「选中清理」进入离线 >30 天筛选并选中 old-laptop，可批量删除', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    let currentDevices = [...devicesFixture];
    const f = stubFetch((url, init) => {
      if (url.includes('/api/tailnet/cred')) return credConfigured;
      if (url.includes('/api/tailnet/devices/d-old') && init?.method === 'DELETE') {
        currentDevices = currentDevices.filter((d) => d.id !== 'd-old');
        return { ok: true };
      }
      return { ...managedList, devices: currentDevices };
    });

    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();

    expect(document.body.textContent).toContain('离线超过 30 天：1 台');
    await clickButton('选中清理');

    // 出现离线 >30 天临时筛选芯片，且仅展示并选中 old-laptop
    const staleCloseBtn = document.body.querySelector<HTMLButtonElement>('.cz-tn-fchip__x');
    expect(staleCloseBtn).not.toBeNull();
    expect(staleCloseBtn!.getAttribute('aria-label')).toBe('退出离线 >30 天筛选');
    const rows = [...document.body.querySelectorAll<HTMLLIElement>('.cz-tn-dev')];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.textContent).toContain('old-laptop');
    expect(rows[0]!.getAttribute('aria-selected')).toBe('true');

    // 点击悬浮栏「删除 1 台」→ 打开确认卡 → 点击确认卡里的「删除 1 台设备」
    await clickButton('删除 1 台');
    const card = document.body.querySelector('[role="alertdialog"][aria-label="批量删除设备"]');
    expect(card).not.toBeNull();
    expect(card!.textContent).toContain('删除 1 台设备？');
    expect(card!.textContent).toContain('old-laptop');

    const confirmBtn = [...card!.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '删除 1 台设备')!;
    await act(async () => {
      confirmBtn.click();
    });
    await flush();

    expect(f.mock.calls.some(([u, init]) => String(u).includes('/api/tailnet/devices/d-old') && init?.method === 'DELETE')).toBe(true);
    expect(f.mock.calls.some(([u]) => String(u).includes('/api/tailnet/devices/prune'))).toBe(false);
    expect(document.body.textContent).toContain('已删除 1 台设备');
    expect(document.body.querySelector('.cz-tn-batch-bar')).toBeNull();
  });

  it('选择模式下本机不可选，且「全选当前」只选当前筛选结果的非本机设备', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    stubFetch((url) => (url.includes('/api/tailnet/cred') ? credConfigured : managedList));

    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();

    await clickButton(/^选择$/);
    expect(document.body.querySelector('.cz-tn-batch-bar')).not.toBeNull();

    // 点击本机行不会选中
    const selfRow = [...document.body.querySelectorAll<HTMLLIElement>('.cz-tn-dev')].find((x) =>
      x.textContent?.includes('dane-pc'),
    )!;
    await act(async () => {
      selfRow.click();
    });
    await flush();
    expect(selfRow.getAttribute('aria-selected')).toBe('false');
    expect(document.body.querySelector('.cz-tn-batch-bar')?.textContent).toContain('已选 0 台');

    // 切到「离线」筛选，点「全选当前 2 台」只选中 2 台离线设备
    await clickButton(/^离线/);
    await clickButton('全选当前 2 台');
    expect(document.body.querySelector('.cz-tn-batch-bar')?.textContent).toContain('已选 2 台');

    // 切回「全部」，点击「全选当前 4 台」应选中全部 4 台非本机设备，本机仍未选中
    await clickButton(/^全部/);
    await clickButton('全选当前 4 台');
    expect(document.body.querySelector('.cz-tn-batch-bar')?.textContent).toContain('已选 4 台');
    const selfRowAfter = [...document.body.querySelectorAll<HTMLLIElement>('.cz-tn-dev')].find((x) =>
      x.textContent?.includes('dane-pc'),
    )!;
    expect(selfRowAfter.getAttribute('aria-selected')).toBe('false');
  });

  it('批量删除部分失败时，失败设备保持选中并显示「已删除 a 台，b 台失败」', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    let currentDevices = [...devicesFixture];
    stubFetch((url, init) => {
      if (url.includes('/api/tailnet/cred')) return credConfigured;
      if (url.includes('/api/tailnet/devices/d-old') && init?.method === 'DELETE') {
        currentDevices = currentDevices.filter((d) => d.id !== 'd-old');
        return { ok: true };
      }
      if (url.includes('/api/tailnet/devices/d-rpi') && init?.method === 'DELETE') {
        return { status: 403, body: { error: '403 无权限' } };
      }
      return { ...managedList, devices: currentDevices };
    });

    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();

    await clickButton(/^选择$/);
    await clickButton(/^离线/);
    await clickButton('全选当前 2 台');
    await clickButton('删除 2 台');

    const card = document.body.querySelector('[role="alertdialog"][aria-label="批量删除设备"]')!;
    const confirmBtn = [...card.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '删除 2 台设备')!;
    await act(async () => {
      confirmBtn.click();
    });
    await flush();

    expect(card.textContent).toContain('已删除 1 台，1 台失败');
    expect(card.textContent).toContain('失败的设备仍保持选中');
    const failChip = card.querySelector('.cz-tn-chips span.is-fail');
    expect(failChip?.textContent).toBe('rpi');
    expect(failChip?.getAttribute('title')).toContain('403 无权限');

    await clickButton('知道了');
    expect(document.body.querySelector('[role="alertdialog"][aria-label="批量删除设备"]')).toBeNull();
    // 仍处于选择模式且 rpi 保持选中
    expect(document.body.querySelector('.cz-tn-batch-bar')?.textContent).toContain('已选 1 台');
    const rpiRow = [...document.body.querySelectorAll<HTMLLIElement>('.cz-tn-dev')].find((x) =>
      x.textContent?.includes('rpi'),
    )!;
    expect(rpiRow.getAttribute('aria-selected')).toBe('true');
  });

  it('批量删除卡打开时 Esc 只关卡不关面板；删除运行中 Esc 不能关卡也不关面板', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    let resolveDel!: () => void;
    const delPromise = new Promise<void>((r) => {
      resolveDel = r;
    });
    const onClose = vi.fn();
    stubFetch((url, init) => {
      if (url.includes('/api/tailnet/cred')) return credConfigured;
      if (url.includes('/api/tailnet/devices/d-old') && init?.method === 'DELETE') {
        return delPromise.then(() => ({ ok: true }));
      }
      return managedList;
    });

    mount(<TailnetPanel open onClose={onClose} />);
    await flush();

    await clickButton('选中清理');
    await clickButton('删除 1 台');
    const getCard = () => document.body.querySelector('[role="alertdialog"][aria-label="批量删除设备"]');
    expect(getCard()).not.toBeNull();

    // 1. 询问阶段按 Esc：只关卡，不关面板，也不退出选择模式
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(getCard()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.body.querySelector('.cz-tn-batch-bar')).not.toBeNull();

    // 2. 运行中按 Esc：不能关卡也不能关面板
    await clickButton('删除 1 台');
    const card = getCard()!;
    const goBtn = [...card.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.trim() === '删除 1 台设备')!;
    await act(async () => {
      goBtn.click();
    });
    expect(getCard()?.textContent).toContain('正在删除');

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(getCard()).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 释放删除请求避免悬空 promise
    resolveDel();
    await flush();
  });

  it('减弱动态下批量删除卡按 Esc 只关卡、不关面板', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const prevMotion = document.documentElement.dataset.motion;
    document.documentElement.dataset.motion = 'reduce';
    try {
      const onClose = vi.fn();
      stubFetch((url) => (url.includes('/api/tailnet/cred') ? credConfigured : managedList));

      mount(<TailnetPanel open onClose={onClose} />);
      await flush();

      await clickButton('选中清理');
      await clickButton('删除 1 台');
      const getCard = () => document.body.querySelector('[role="alertdialog"][aria-label="批量删除设备"]');
      expect(getCard()).not.toBeNull();

      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(getCard()).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      expect(document.body.querySelector('.cz-tn-batch-bar')).not.toBeNull();
    } finally {
      if (prevMotion === undefined) delete document.documentElement.dataset.motion;
      else document.documentElement.dataset.motion = prevMotion;
    }
  });

  it('批量关闭过期逐台调用 key-expiry 接口', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const f = stubFetch((url, init) => {
      if (url.includes('/api/tailnet/cred')) return credConfigured;
      if (url.includes('/key-expiry') && init?.method === 'POST') return { ok: true };
      return managedList;
    });

    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();

    await clickButton(/^选择$/);
    await clickButton(/^离线/);
    await clickButton('全选当前 2 台');
    await clickButton('关闭过期');

    const calls = f.mock.calls.filter(([u, init]) => String(u).includes('/key-expiry') && init?.method === 'POST');
    expect(calls).toHaveLength(2);
    expect(calls.map(([u]) => String(u))).toEqual([
      expect.stringContaining('/api/tailnet/devices/d-old/key-expiry'),
      expect.stringContaining('/api/tailnet/devices/d-rpi/key-expiry'),
    ]);
    for (const [, init] of calls) {
      expect(JSON.parse(String(init!.body))).toEqual({ disabled: true });
    }
    expect(document.body.textContent).toContain('已关闭 2 台的密钥过期');
  });

  it('添加设备生成授权密钥并展示命令与二维码', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const authRes: TailnetAuthKey = {
      id: 'k1',
      key: 'tskey-auth-abc123',
      created: '2026-12-02T00:00:00Z',
      expires: '2026-12-03T00:00:00Z',
      tags: ['tag:cosyee'],
      reusable: false,
      ephemeral: false,
      preauthorized: true,
      command: 'tailscale up --auth-key=tskey-auth-abc123',
    };
    const f = stubFetch((url, init) => {
      if (url.includes('/api/tailnet/cred')) return credConfigured;
      if (url.includes('/api/tailnet/auth-keys') && init?.method === 'POST') return authRes;
      return managedList;
    });

    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();

    await clickButton('添加设备');
    expect(document.body.textContent).toContain('通过 OAuth 生成的密钥必须带标签');
    await clickButton('生成授权密钥');

    const call = f.mock.calls.find(([u, init]) => String(u).includes('/api/tailnet/auth-keys') && init?.method === 'POST')!;
    expect(JSON.parse(String(call[1]!.body))).toEqual({
      tags: ['tag:cosyee'],
      reusable: false,
      preauthorized: true,
    });
    expect(document.body.textContent).toContain('tailscale up --auth-key=tskey-auth-abc123');
    expect(document.body.querySelector('.cz-tn-qr img')?.getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
  });

  it('接口报错统一在顶部一行显示', async () => {
    stubFetch((url) => {
      if (url.includes('/api/tailnet/cred')) return credConfigured;
      return { status: 500, body: { error: 'OAuth token 校验失败' } };
    });

    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();

    const alerts = document.body.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.textContent).toContain('OAuth token 校验失败');
  });

  it('未配置且有回调时显示「让 AI 配置」，点击发新会话并关闭面板且不展开表单', async () => {
    stubFetch((url) => (url.includes('/api/tailnet/cred') ? credEmpty : localList));
    const onClose = vi.fn();
    const onStartInNewSession = vi.fn();

    mount(<TailnetPanel open onClose={onClose} onStartInNewSession={onStartInNewSession} />);
    await flush();

    expect(buttons().some((b) => b.textContent?.trim() === '让 AI 配置')).toBe(true);

    await clickButton('让 AI 配置');
    expect(onStartInNewSession).toHaveBeenCalledTimes(1);
    expect(onStartInNewSession.mock.calls[0]![0]).toMatch(/^\/cosyee:toolkit\b/);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('form.cz-tn-cred')).toBeNull();

    // 展开表单时说明文案包含「让 AI 配置」提示
    await clickButton('填入 OAuth 客户端');
    expect(document.body.querySelector('.cz-tn-cred__hint')?.textContent).toContain('让 AI 配置');
  });

  it('无回调或已配置时不显示「让 AI 配置」按钮', async () => {
    stubFetch((url) => (url.includes('/api/tailnet/cred') ? credEmpty : localList));
    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();
    expect(buttons().some((b) => b.textContent?.trim() === '让 AI 配置')).toBe(false);
    await clickButton('填入 OAuth 客户端');
    expect(document.body.querySelector('.cz-tn-cred__hint')?.textContent).not.toContain('让 AI 配置');

    act(() => root?.unmount());
    host?.remove();
    root = host = null;

    stubFetch((url) => (url.includes('/api/tailnet/cred') ? credConfigured : managedList));
    mount(<TailnetPanel open onClose={vi.fn()} onStartInNewSession={vi.fn()} />);
    await flush();
    expect(buttons().some((b) => b.textContent?.trim() === '让 AI 配置')).toBe(false);
  });

  it('未配置时每 4 秒轮询凭据，发现已配置后自动刷新并停止轮询', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    let configured = false;
    const f = stubFetch((url) => {
      if (url.includes('/api/tailnet/cred')) return configured ? credConfigured : credEmpty;
      return configured ? managedList : localList;
    });
    const credCalls = () => f.mock.calls.filter(([u]) => String(u).includes('/api/tailnet/cred')).length;

    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();
    expect(credCalls()).toBe(1);
    expect(document.body.textContent).not.toContain('添加设备');

    // 第一次 4s 轮询：仍未配置
    await act(async () => {
      vi.advanceTimersByTime(4_000);
    });
    await flush();
    expect(credCalls()).toBe(2);
    expect(document.body.textContent).not.toContain('添加设备');

    // 外部（AI 会话）写入凭据后，下一次 4s 轮询感知并触发 load(true)
    configured = true;
    await act(async () => {
      vi.advanceTimersByTime(4_000);
    });
    await flush();
    expect(document.body.textContent).toContain('添加设备');
    expect(f.mock.calls.some(([u]) => String(u).includes('/api/tailnet/devices') && String(u).includes('force=1'))).toBe(true);

    // 停止轮询：再过 12s 不再发起凭据请求
    const afterConfigured = credCalls();
    await act(async () => {
      vi.advanceTimersByTime(12_000);
    });
    await flush();
    expect(credCalls()).toBe(afterConfigured);
  });

  it('面板关闭或已配置时不轮询凭据', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const f = stubFetch((url) => (url.includes('/api/tailnet/cred') ? credEmpty : localList));
    const credCalls = () => f.mock.calls.filter(([u]) => String(u).includes('/api/tailnet/cred')).length;

    mount(<TailnetPanel open={false} onClose={vi.fn()} />);
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(12_000);
    });
    await flush();
    expect(credCalls()).toBe(0);

    act(() => root?.unmount());
    host?.remove();
    root = host = null;

    const f2 = stubFetch((url) => (url.includes('/api/tailnet/cred') ? credConfigured : managedList));
    const credCalls2 = () => f2.mock.calls.filter(([u]) => String(u).includes('/api/tailnet/cred')).length;
    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();
    expect(credCalls2()).toBe(1);
    await act(async () => {
      vi.advanceTimersByTime(12_000);
    });
    await flush();
    expect(credCalls2()).toBe(1);
  });

  it('控制器 starting 时 connectingSecs=9 不显示登录链接，connectingSecs=10 显示链接与打开登录按钮', async () => {
    const authUrl = 'https://login.tailscale.com/a/abc123';
    stubFetch((url) => {
      if (url.includes('/api/tailnet/cred')) return credEmpty;
      return {
        ...localList,
        controller: { state: 'starting', connectingSecs: 9, authUrl, error: null },
      };
    });

    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();
    expect(document.body.querySelector('a[href]')).toBeNull();
    expect(document.body.textContent).not.toContain(authUrl);
    expect(document.body.textContent).not.toContain('打开登录');

    unmount();

    stubFetch((url) => {
      if (url.includes('/api/tailnet/cred')) return credEmpty;
      return {
        ...localList,
        controller: { state: 'starting', connectingSecs: 10, authUrl, error: null },
      };
    });

    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();
    expect(document.body.textContent).toContain(authUrl);
    const link = document.body.querySelector<HTMLAnchorElement>('a[href]');
    expect(link).not.toBeNull();
    expect(link!.textContent?.trim()).toBe('打开登录');
    expect(link!.getAttribute('href')).toBe(authUrl);
    expect(link!.getAttribute('target')).toBe('_blank');
    expect(link!.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('控制器 needs_login 且 authUrl 非空时显示登录链接，authUrl 为 null 时不显示空链接', async () => {
    const authUrl = 'https://login.tailscale.com/a/needs999';
    stubFetch((url) => {
      if (url.includes('/api/tailnet/cred')) return credConfigured;
      return {
        ...managedList,
        controller: { state: 'needs_login', connectingSecs: null, authUrl, error: null },
      };
    });

    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();
    expect(document.body.textContent).toContain(authUrl);
    const link = document.body.querySelector<HTMLAnchorElement>('a[href]');
    expect(link?.getAttribute('href')).toBe(authUrl);
    expect(link?.textContent?.trim()).toBe('打开登录');

    unmount();

    stubFetch((url) => {
      if (url.includes('/api/tailnet/cred')) return credConfigured;
      return {
        ...managedList,
        controller: { state: 'needs_login', connectingSecs: null, authUrl: null, error: null },
      };
    });

    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();
    expect(document.body.querySelector('a[href]')).toBeNull();
    expect(document.body.textContent).not.toContain('打开登录');

    unmount();

    stubFetch((url) => {
      if (url.includes('/api/tailnet/cred')) return credConfigured;
      return {
        ...managedList,
        controller: { state: 'starting', connectingSecs: 15, authUrl: null, error: null },
      };
    });

    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();
    expect(document.body.querySelector('a[href]')).toBeNull();
    expect(document.body.textContent).not.toContain('打开登录');
  });

  it('控制器 running 时不显示登录链接', async () => {
    const authUrl = 'https://login.tailscale.com/a/stale';
    stubFetch((url) => {
      if (url.includes('/api/tailnet/cred')) return credConfigured;
      return {
        ...managedList,
        controller: { state: 'running', connectingSecs: 12, authUrl, error: null },
      };
    });

    mount(<TailnetPanel open onClose={vi.fn()} />);
    await flush();
    expect(document.body.querySelector('a[href]')).toBeNull();
    expect(document.body.textContent).not.toContain(authUrl);
    expect(document.body.textContent).not.toContain('打开登录');
  });

  describe('远程连接', () => {
    const makeRemoteCheck = (o: Partial<RemoteCheck> = {}): RemoteCheck => ({
      nodeId: 'n-home',
      name: 'home-server',
      host: '100.106.9.14',
      dnsName: 'home-server.tail1a2b3.ts.net',
      targetOs: 'Windows',
      online: true,
      local: true,
      method: 'rdp',
      port: 3389,
      portOpen: true,
      client: { name: '远程桌面连接', installed: true, version: null, latest: null, source: 'system' },
      credential: { needed: true, username: true, password: true, saved: false, savedUser: null },
      ready: false,
      issues: [],
      notes: [],
      rdpDownload: true,
      hostStatus: null,
      job: null,
      ...o,
    });

    const makeMockClient = (overrides: Partial<TailnetPanelClient> = {}): TailnetPanelClient => ({
      tailnetCred: vi.fn(async () => credConfigured),
      tailnetSaveCred: vi.fn(async () => credConfigured),
      tailnetClearCred: vi.fn(async () => ({ ok: true as const })),
      tailnetDevices: vi.fn(async () => managedList),
      tailnetDeleteDevice: vi.fn(async () => ({ ok: true as const })),
      tailnetRenameDevice: vi.fn(async () => ({ ok: true as const })),
      tailnetSetKeyExpiry: vi.fn(async () => ({ ok: true as const })),
      tailnetPruneDevices: vi.fn(async (days: number) => ({ days, deleted: [], failed: [] })),
      tailnetCreateAuthKey: vi.fn(async () => {
        throw new Error('unused');
      }),
      remoteCheck: vi.fn(async () => makeRemoteCheck()),
      remoteSaveCredential: vi.fn(async () => ({ ok: true as const, message: '已保存' })),
      remoteForgetCredential: vi.fn(async () => ({ ok: true as const, message: '已忘记' })),
      remoteConnect: vi.fn(async () => ({ ok: true as const, message: '已拉起远程桌面' })),
      remoteAction: vi.fn(async () => ({ ok: true as const, message: '已开始安装' })),
      remoteRdpUrl: (nodeId: string) => `/api/remote/${encodeURIComponent(nodeId)}/rdp`,
      ...overrides,
    });

    it('设备行 ⋯ 菜单首项显示「远程连接」（含本机），未提供 remoteCheck 时不显示', async () => {
      const client = makeMockClient();
      mount(<TailnetPanel open onClose={vi.fn()} client={client} />);
      await flush();

      await clickButton('更多操作：home-server');
      const items = [...document.body.querySelectorAll('.cz-tn-menu [role="menuitem"]')].map((x) =>
        (x.textContent ?? '').trim(),
      );
      expect(items[0]).toBe('远程连接');

      await clickButton('更多操作：dane-pc');
      const selfItems = [...document.body.querySelectorAll('.cz-tn-menu [role="menuitem"]')].map((x) =>
        (x.textContent ?? '').trim(),
      );
      expect(selfItems[0]).toBe('远程连接');

      unmount();

      const noRemoteClient = makeMockClient({ remoteCheck: undefined });
      mount(<TailnetPanel open onClose={vi.fn()} client={noRemoteClient} />);
      await flush();
      await clickButton('更多操作：home-server');
      expect(document.body.querySelector('.cz-tn-menu')?.textContent).not.toContain('远程连接');
    });

    it('remoteRequest 打开对应机器的远程连接卡片；带 guide 时直接显示授权引导、不再 check', async () => {
      const remoteCheck = vi.fn(async () => makeRemoteCheck({ ready: false }));
      const client = makeMockClient({ remoteCheck });
      mount(<TailnetPanel open onClose={vi.fn()} client={client} remoteRequest={{ nodeId: 'nX', name: 'box' }} />);
      await flush();
      expect(remoteCheck).toHaveBeenCalledWith('nX');
      expect(document.body.querySelector('section[aria-label="远程连接 box"]')).not.toBeNull();
      unmount();

      const check2 = vi.fn(async () => makeRemoteCheck({ ready: false }));
      mount(
        <TailnetPanel
          open
          onClose={vi.fn()}
          client={makeMockClient({ remoteCheck: check2 })}
          remoteRequest={{ nodeId: 'nY', name: 'mac', guide: '需要辅助功能权限' }}
        />,
      );
      await flush();
      expect(check2).not.toHaveBeenCalled();
      expect(document.body.querySelector('section[aria-label="辅助功能授权 mac"]')?.textContent).toContain('需要辅助功能权限');
    });

    it('check 返回 ready=true 时直接调 remoteConnect 并提示，不显示表单卡片', async () => {
      const remoteCheck = vi.fn(async () =>
        makeRemoteCheck({
          ready: true,
          credential: { needed: true, username: true, password: true, saved: true, savedUser: 'dane' },
        }),
      );
      const remoteConnect = vi.fn(async () => ({ ok: true as const, message: '已拉起远程桌面' }));
      const client = makeMockClient({ remoteCheck, remoteConnect });

      mount(<TailnetPanel open onClose={vi.fn()} client={client} />);
      await flush();

      await clickButton('更多操作：home-server');
      await clickButton('远程连接');

      expect(remoteCheck).toHaveBeenCalledWith('n-home');
      expect(remoteConnect).toHaveBeenCalledWith('n-home');
      expect(document.body.querySelector('section[aria-label^="远程连接"]')).toBeNull();
      expect(document.body.textContent).toContain('已拉起远程桌面');
    });

    it('未保存凭据时显示账号+密码表单，提交后依次 remoteSaveCredential → check → remoteConnect', async () => {
      const order: string[] = [];
      let saved = false;
      const remoteCheck = vi.fn(async () => {
        order.push('check');
        return makeRemoteCheck({
          ready: saved,
          credential: { needed: true, username: true, password: true, saved, savedUser: saved ? 'admin' : null },
          issues: saved ? [] : [{ code: 'credential-missing', text: '尚未保存登录凭据' }],
        });
      });
      const remoteSaveCredential = vi.fn(async (_nodeId: string, _input: { username: string; password?: string }) => {
        order.push('save');
        saved = true;
        return { ok: true as const, message: '已保存' };
      });
      const remoteConnect = vi.fn(async () => {
        order.push('connect');
        return { ok: true as const, message: '连接成功' };
      });
      const client = makeMockClient({ remoteCheck, remoteSaveCredential, remoteConnect });

      mount(<TailnetPanel open onClose={vi.fn()} client={client} />);
      await flush();

      await clickButton('更多操作：home-server');
      await clickButton('远程连接');

      const card = document.body.querySelector('section[aria-label="远程连接 home-server"]');
      expect(card).not.toBeNull();
      expect(card!.textContent).toContain('远程连接 · home-server');
      const inputs = [...card!.querySelectorAll<HTMLInputElement>('input')];
      expect(inputs).toHaveLength(2);
      expect(inputs[1]!.type).toBe('password');
      expect(inputs[1]!.getAttribute('autocomplete')).toBe('new-password');

      await setInputValue(inputs[0]!, 'admin');
      await setInputValue(inputs[1]!, 'secret123');
      await clickButton('保存并连接');

      expect(remoteSaveCredential).toHaveBeenCalledWith('n-home', { username: 'admin', password: 'secret123' });
      expect(remoteConnect).toHaveBeenCalledWith('n-home');
      expect(order).toEqual(['check', 'save', 'check', 'connect']);
      expect(document.body.textContent).toContain('连接成功');
    });

    it('local=false 时不显示连接按钮和表单，显示 issues 文本、复制地址与下载 .rdp', async () => {
      const remoteCheck = vi.fn(async () =>
        makeRemoteCheck({
          local: false,
          ready: false,
          rdpDownload: true,
          issues: [{ code: 'not-local', text: '非本机访问，无法直接拉起客户端' }],
        }),
      );
      const client = makeMockClient({ remoteCheck });

      mount(<TailnetPanel open onClose={vi.fn()} client={client} />);
      await flush();

      await clickButton('更多操作：home-server');
      await clickButton('远程连接');

      const card = document.body.querySelector('section[aria-label="远程连接 home-server"]')!;
      expect(card).not.toBeNull();
      expect(card.textContent).toContain('非本机访问，无法直接拉起客户端');
      expect(card.querySelector('form')).toBeNull();
      const cardBtns = [...card.querySelectorAll('button')].map((b) => (b.textContent ?? '').trim());
      expect(cardBtns).not.toContain('连接');
      expect(cardBtns).toContain('复制地址');
      const rdpLink = card.querySelector<HTMLAnchorElement>('a[download]');
      expect(rdpLink).not.toBeNull();
      expect(rdpLink!.textContent?.trim()).toBe('下载 .rdp');
      expect(rdpLink!.getAttribute('href')).toBe('/api/remote/n-home/rdp');
    });

    it('issue 带 action 时点击按钮调用 remoteAction 并重新 check', async () => {
      const remoteCheck = vi.fn(async () =>
        makeRemoteCheck({
          ready: false,
          client: { name: 'RustDesk', installed: false, version: null, latest: '1.4.0', source: null },
          credential: { needed: false, username: false, password: false, saved: false, savedUser: null },
          issues: [{ code: 'client-missing', text: '本机未安装 RustDesk', action: 'install-client' }],
        }),
      );
      const remoteAction = vi.fn(async () => ({ ok: true as const, message: '正在安装 RustDesk' }));
      const client = makeMockClient({ remoteCheck, remoteAction });

      mount(<TailnetPanel open onClose={vi.fn()} client={client} />);
      await flush();

      await clickButton('更多操作：home-server');
      await clickButton('远程连接');
      await clickButton('安装 RustDesk');

      expect(remoteAction).toHaveBeenCalledWith('n-home', 'install-client');
      expect(remoteCheck).toHaveBeenCalledTimes(2);
    });

    it('本机 Windows 被控端显示流畅度优化徽标，点「开启流畅度优化」调用 tune-host', async () => {
      const item = (key: string, value: number | null, want: number) => ({ key, label: key, value, want, ok: value === want });
      const remoteCheck = vi.fn(async () =>
        makeRemoteCheck({
          hostStatus: {
            native: { name: '远程桌面', enabled: true, port: 3389 },
            rustdesk: null,
            tuning: {
              items: [item('DWMFRAMEINTERVAL', null, 15), item('ImageQuality', 2, 2)],
              ok: false,
              pendingReboot: false,
            },
          },
          issues: [{ code: 'host-tuning', text: '远程桌面没有开启流畅度优化', action: 'tune-host' }],
        }),
      );
      const remoteAction = vi.fn(async () => ({ ok: true as const, message: '正在写入' }));
      const client = makeMockClient({ remoteCheck, remoteAction });
      mount(<TailnetPanel open onClose={vi.fn()} client={client} remoteRequest={{ nodeId: 'n-home', name: 'home-server' }} />);
      await flush();
      const row = document.body.querySelector('[aria-label="远程桌面流畅度优化"]')!;
      expect(row).not.toBeNull();
      const badges = [...row.querySelectorAll('.ui-badge')];
      expect(badges).toHaveLength(2);
      expect(badges[0]!.classList.contains('ui-badge--ok')).toBe(false);
      expect(badges[0]!.getAttribute('title')).toBe('DWMFRAMEINTERVAL：当前 未设置，推荐 15');
      expect(badges[1]!.classList.contains('ui-badge--ok')).toBe(true);
      await clickButton('开启流畅度优化');
      await flush();
      expect(remoteAction).toHaveBeenCalledWith('n-home', 'tune-host');
    });
  });
});
