// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { makeVaultMemoMock } from '../../../dev/vaultMemoMock';
import { VaultPanel } from './VaultPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../../../core/api', async (orig) => ({
  ...(await orig<typeof import('../../../core/api')>()),
  socket: { on: () => () => undefined, onReconnect: () => () => undefined },
}));

let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

async function mount(tab: 'login' | 'note' = 'login') {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const client = makeVaultMemoMock('ready');
  await act(async () => {
    root!.render(<VaultPanel open onClose={() => undefined} client={client} initialTab={tab} disableOutsideClose />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  return client;
}

const rows = () => [...document.querySelectorAll<HTMLLIElement>('.cz-vault-item')];

it('账号页不列出带验证码的条目', async () => {
  await mount('login');
  const ids = rows().map((li) => li.dataset.id);
  expect(ids.length).toBeGreaterThan(0);
  expect(ids).not.toContain('e-gh');
  expect(ids).not.toContain('e-cf');
});

it('点行展开详情，再点收起；同一时间只展开一行', async () => {
  await mount('login');
  const [first, second] = rows();
  await act(async () => first!.querySelector<HTMLButtonElement>('.cz-vault-item__toggle')!.click());
  expect(first!.hasAttribute('data-open')).toBe(true);
  expect(first!.querySelector('.cz-vault-detail')).not.toBeNull();

  await act(async () => second!.querySelector<HTMLButtonElement>('.cz-vault-item__toggle')!.click());
  expect(rows().filter((li) => li.hasAttribute('data-open'))).toHaveLength(1);
  expect(rows()[1]!.hasAttribute('data-open')).toBe(true);

  await act(async () => rows()[1]!.querySelector<HTMLButtonElement>('.cz-vault-item__toggle')!.click());
  expect(rows().some((li) => li.hasAttribute('data-open'))).toBe(false);
});

it('行尾书签切换置顶并重排，不展开详情', async () => {
  await mount();
  const row = rows()[1]!;
  const pin = row.querySelector<HTMLButtonElement>('.cz-vault-item__pin')!;
  expect(pin.getAttribute('aria-label')).toBe('置顶');
  await act(async () => pin.click());
  expect(rows()[0]).toBe(row);
  expect(row.hasAttribute('data-pinned')).toBe(true);
  expect(row.querySelector('.cz-vault-item__pinmark')).not.toBeNull();
  expect(row.hasAttribute('data-open')).toBe(false);
  expect(pin.getAttribute('aria-label')).toBe('取消置顶');
  await act(async () => pin.click());
  expect(row.hasAttribute('data-pinned')).toBe(false);
  expect(rows()[1]).toBe(row);
});

it('行内复制用户名不会触发展开', async () => {
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  await mount('login');
  const copy = document.querySelector<HTMLButtonElement>('.cz-vault-copy[aria-label^="复制用户名"]')!;
  expect(copy).not.toBeNull();
  await act(async () => copy.click());
  expect(rows().some((li) => li.hasAttribute('data-open'))).toBe(false);
});
