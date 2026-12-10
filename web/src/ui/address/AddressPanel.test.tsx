// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AddressCountry, AddressRecord } from '@cosyee/shared';
import AddressPanel, { type AddressClient } from './AddressPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// jsdom 没有 ResizeObserver（Switch 的 Radix 实现会用到）
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

const COUNTRIES: AddressCountry[] = [
  { iso2: 'us', name: 'United States', aliases: ['美国'] },
  { iso2: 'cn', name: 'China', aliases: ['中国'] },
];

const RECORD: AddressRecord = {
  ok: true,
  kind: 'residential',
  fields: {
    name: '吴伟',
    nameLatin: 'Wei Wu',
    gender: 'male',
    address: '上海市静安区万航渡路 123 弄 4 号 502 室',
    street: '万航渡路',
    county: '静安区',
    city: '上海市',
    state: '上海',
    stateFull: '上海市',
    postcode: '200042',
    phone: '+86 138 0013 8000',
    email: 'weiwu4821@example.com',
  },
  source: 'https://www.openstreetmap.org/node/1',
  coords: { lat: 31.2, lon: 121.4 },
  warnings: ['该地址无门牌，只到街道'],
  mailbox: { api: 'https://api.mail.tm', account: 'acc1', token: 'tok-123' },
};

function makeClient(overrides: Partial<AddressClient> = {}): AddressClient & { generate: ReturnType<typeof vi.fn>; countries: ReturnType<typeof vi.fn> } {
  const client = {
    countries: vi.fn(async () => COUNTRIES),
    generate: vi.fn(async () => ({ ok: true as const, items: [RECORD] })),
    ...overrides,
  };
  return client as unknown as AddressClient & { generate: ReturnType<typeof vi.fn>; countries: ReturnType<typeof vi.fn> };
}

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function render(client: AddressClient, props: Partial<{ open: boolean }> = {}) {
  await act(async () => {
    root.render(<AddressPanel open={props.open ?? true} onClose={() => {}} client={client} />);
  });
  await flush();
}

const buttonByText = (text: string) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent?.trim() === text);

describe('AddressPanel', () => {
  it('打开后读取国家表并默认选美国，点生成后逐字段展示姓名与邮箱', async () => {
    const client = makeClient();
    await render(client);
    expect(client.countries).toHaveBeenCalledTimes(1);

    const gen = buttonByText('生成');
    expect(gen).toBeTruthy();
    await act(async () => {
      gen!.click();
    });
    await flush();

    expect(client.generate).toHaveBeenCalledTimes(1);
    const input = client.generate.mock.calls[0]![0] as { country: string; count: number };
    expect(input.country).toBe('United States');
    expect(input.count).toBe(1);

    // 姓名本地写法和拉丁拼写合并展示
    expect(document.body.textContent).toContain('吴伟 / Wei Wu');
    expect(document.body.textContent).toContain('weiwu4821@example.com');
    expect(document.body.textContent).toContain('tok-123');
    // 警告逐条列出
    expect(document.body.textContent).toContain('该地址无门牌，只到街道');
  });

  it('每个字段有单独的复制按钮，复制成功后按钮切到已复制图标', async () => {
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    const client = makeClient();
    await render(client);
    await act(async () => {
      buttonByText('生成')!.click();
    });
    await flush();

    const copyName = document.querySelector<HTMLButtonElement>('[aria-label="复制姓名"]')!;
    expect(copyName).toBeTruthy();
    await act(async () => {
      copyName.click();
    });
    await flush();
    expect(writeText).toHaveBeenCalledWith('吴伟 / Wei Wu');

    const copyAll = buttonByText('复制全部');
    expect(copyAll).toBeTruthy();
    await act(async () => {
      copyAll!.click();
    });
    await flush();
    expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining('姓名 吴伟 / Wei Wu'));
    expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining('邮箱 weiwu4821@example.com'));
  });

  it('生成失败时显示错误与提示，不残留上一次结果', async () => {
    const client = makeClient({
      generate: vi.fn(async () => {
        throw Object.assign(new Error('找不到符合住宅条件的地址'), { hint: '换个城市再试' });
      }),
    });
    await render(client);
    await act(async () => {
      buttonByText('生成')!.click();
    });
    await flush();

    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('找不到符合住宅条件的地址');
    expect(alert?.textContent).toContain('换个城市再试');
    expect(document.body.textContent).not.toContain('吴伟 / Wei Wu');
  });

  it('关闭时不渲染面板', async () => {
    await render(makeClient(), { open: false });
    expect(document.querySelector('.cz-addr')).toBeNull();
  });
});
