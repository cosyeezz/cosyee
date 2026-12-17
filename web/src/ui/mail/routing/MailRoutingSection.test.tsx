// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MailRoutingOverview } from '@cosyee/shared';
import type { MailClient } from '../mailClient';
import { MailRoutingSection } from './MailRoutingSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const emptyOverview: MailRoutingOverview = { configured: false, tokenValid: false, domains: [] };
const readyOverview: MailRoutingOverview = {
  configured: true,
  tokenValid: true,
  domains: [{
    zoneId: 'z1', accountId: 'acc', name: 'example.me', enabled: true, status: 'ready', errors: [],
    defaultTo: 'lin@example.org', destinations: [{ email: 'lin@example.org', verified: true }],
    aliases: [{ id: 'r1', prefix: 'alice', address: 'alice@example.me', to: ['lin@example.org'], enabled: true, tag: '' }],
  }],
};

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  document.body.innerHTML = '';
});

function mockClient(overview: MailRoutingOverview) {
  return {
    routingOverview: vi.fn(async () => overview),
    routingSaveToken: vi.fn(async (token: string) => {
      if (token === 'bad') throw new Error('Token 校验失败');
      return readyOverview;
    }),
    routingClearToken: vi.fn(async () => ({ ok: true as const })),
    routingSetDomainDefault: vi.fn(async () => ({ ok: true as const })),
    routingCreateAlias: vi.fn(),
    routingUpdateAlias: vi.fn(),
    routingDeleteAlias: vi.fn(),
  } as unknown as MailClient;
}

const render = async (client: MailClient) => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const data = { accounts: [], navigate: vi.fn(), pickAcct: vi.fn() };
  await act(async () => root!.render(<MailRoutingSection data={data} client={client} />));
  await act(async () => {});
  return { host: host!, data };
};

const type = (el: HTMLInputElement, v: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});

describe('MailRoutingSection', () => {
  it('未配置时展示 Token 权限说明与密码输入框', async () => {
    const client = mockClient(emptyOverview);
    const { host } = await render(client);
    const text = host.textContent ?? '';
    expect(text).toContain('自定义域名邮箱');
    expect(text).toContain('Zone:Read');
    expect(text).toContain('Email Routing:Edit');
    expect(text).toContain('Email Routing Addresses:Edit');
    expect(host.querySelector<HTMLInputElement>('input[type="password"]')).toBeTruthy();
    expect(text).not.toContain('刷新');
    expect(text).toContain('启用保险箱时加密存储');
  });

  it('连接失败内联显示错误；成功切换到域名列表', async () => {
    const client = mockClient(emptyOverview);
    const { host } = await render(client);
    const input = host.querySelector<HTMLInputElement>('input[type="password"]')!;
    const btn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('连接 Cloudflare'))!;
    await type(input, 'bad');
    await act(async () => { btn.click(); });
    await act(async () => {});
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Token 校验失败');

    await type(input, 'good');
    await act(async () => { btn.click(); });
    await act(async () => {});
    expect(client.routingSaveToken).toHaveBeenLastCalledWith('good');
    expect(host.textContent).toContain('example.me');
    expect(host.textContent).toContain('已生效');
    expect(host.querySelector('.cz-domain-card')).toBeTruthy();
    expect(host.querySelector('.cz-alias-card')).toBeTruthy();
    expect(host.querySelector<HTMLInputElement>('input[type="password"]')).toBeNull();
  });

  it('Token 失效时显示错误与重连表单，并可断开连接清除本地 Token', async () => {
    const stale: MailRoutingOverview = {
      configured: true, tokenValid: false, error: 'Cloudflare Token 无效或权限不足：Invalid API Token', domains: [],
    };
    const client = mockClient(stale);
    const freshStates: MailRoutingOverview[] = [stale, emptyOverview];
    (client.routingOverview as ReturnType<typeof vi.fn>).mockImplementation(async () => freshStates.shift() ?? emptyOverview);
    const { host } = await render(client);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Token 无效');
    expect(host.querySelector<HTMLInputElement>('input[type="password"]')).toBeTruthy();
    expect(host.textContent).toContain('重新连接 Cloudflare');
    const disconnect = [...host.querySelectorAll('button')].find((b) => b.textContent === '断开连接')!;
    expect(disconnect).toBeTruthy();
    await act(async () => { disconnect.click(); });
    await act(async () => {});
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === '断开连接')!;
    await act(async () => { confirm.click(); });
    await act(async () => {});
    expect(client.routingClearToken).toHaveBeenCalledOnce();
    expect(client.routingOverview).toHaveBeenCalledTimes(2);
    expect(host.querySelector<HTMLInputElement>('input[type="password"]')).toBeTruthy();
    expect(host.textContent).not.toContain('重新连接 Cloudflare');
    expect(host.textContent).toContain('连接 Cloudflare');
  });

  it('已配置时展示状态、errors 原文与刷新 / 更多菜单', async () => {
    const overview: MailRoutingOverview = {
      ...readyOverview,
      domains: [{ ...readyOverview.domains[0]!, status: 'misconfigured', errors: ['SPF record missing'] }],
    };
    const client = mockClient(overview);
    const { host } = await render(client);
    expect(host.textContent).toContain('配置异常');
    expect(host.textContent).toContain('SPF record missing');
    const refresh = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('刷新'))!;
    await act(async () => { refresh.click(); });
    await act(async () => {});
    expect(client.routingOverview).toHaveBeenCalledTimes(2);
  });
});
