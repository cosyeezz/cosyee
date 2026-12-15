// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { makeVaultMemoMock } from '../../../dev/vaultMemoMock';
import { useMemoTab, type MemoData } from './useMemoTab';
import { VaultHub } from '../hub/VaultHub';
import { MemoTab } from './VaultPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../../../core/api', async (orig) => ({
  ...(await orig<typeof import('../../../core/api')>()),
  socket: { on: () => () => undefined, onReconnect: () => () => undefined },
}));

const gate = { locked: false, generation: 0, withUnlock: <T,>(fn: () => Promise<T>) => fn() };
vi.mock('../hub/useVaultGate', () => ({ useVaultGate: () => gate }));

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
    root!.render(<VaultHub open mode="dock" onClose={() => undefined}
      target={{ tab: tab === 'login' ? 'account' : tab, seq: 1 }}
      renderTab={(_, ctx) => <MemoTab ctx={ctx} client={client} />} />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
  return client;
}

const rows = () => [...document.querySelectorAll<HTMLLIElement>('.vh-memo-row')];

it('账号页不列出带验证码的条目', async () => {
  await mount('login');
  const ids = rows().map((li) => li.dataset.id);
  expect(ids.length).toBeGreaterThan(0);
  expect(ids).not.toContain('e-gh');
  expect(ids).not.toContain('e-cf');
});

it('选中行只替换右侧详情', async () => {
  await mount();
  const [first, second] = rows();
  expect(first.classList.contains('is-sel')).toBe(true);
  await act(async () => second.querySelector('button')!.click());
  expect(rows().filter(li => li.classList.contains('is-sel'))).toEqual([second]);
  expect(second.querySelector('h2')).toBeNull();
  expect(document.querySelector('.vh-detail h2')?.textContent).toBe(second.querySelector('.vh-row__title')?.textContent);
});

it('备忘行尾书签切换置顶并重排，不改变选择', async () => {
  await mount('note');
  const row = rows()[1]!;
  const pin = row.querySelector<HTMLButtonElement>('[aria-label="置顶"]')!;
  expect(pin.getAttribute('aria-label')).toBe('置顶');
  await act(async () => pin.click());
  expect(rows()[0]).toBe(row);
  expect(row.hasAttribute('data-pinned')).toBe(true);
  expect(row.querySelector('.vh-row__title svg')).not.toBeNull();
  expect(row.classList.contains('is-sel')).toBe(false);
  expect(pin.getAttribute('aria-label')).toBe('取消置顶');
  await act(async () => pin.click());
  expect(row.hasAttribute('data-pinned')).toBe(false);
  expect(rows()[1]).toBe(row);
});

it('账号列表项只保留名称与置顶标识，详情标题旁提供分组操作菜单', async () => {
  await mount('login');
  const first = rows()[0]!;
  expect(first.querySelector('.vh-row__sub')).toBeNull();
  expect(first.querySelector('.vh-row__end')).toBeNull();
  expect(document.querySelector('.vh-dhead__actions')).toBeNull();
  expect(document.querySelector('.vh-dhead__title-row [aria-label="分组操作"]')).not.toBeNull();
});

it('useMemoTab 等待加载、按 seq 定位，忽略错误类型并在上锁后丢弃旧请求', async () => {
  const client = makeVaultMemoMock('ready');
  const items = await client.listItems({ type: 'login' });
  let finish!: (result: typeof items) => void;
  const list = vi.spyOn(client, 'listItems').mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const consumeTarget = vi.fn();
  let data!: MemoData;
  function Probe({ seq, itemId, locked, active }: { seq: number; itemId: string; locked: boolean; active: boolean }) {
    data = useMemoTab({ active, type: 'login', client, target: { tab: 'account', seq, itemId }, consumeTarget,
      gate: { ...gate, locked, generation: Number(locked) }, onToast: vi.fn() });
    return null;
  }
  root = createRoot(document.createElement('div'));
  const render = (seq: number, itemId: string, locked = false, active = true) =>
    act(async () => root!.render(<Probe {...{ seq, itemId, locked, active }} />));
  await render(1, 'login-2', false, false);
  expect(list).not.toHaveBeenCalled();
  await render(1, 'login-2');
  expect(consumeTarget).not.toHaveBeenCalled();
  await act(async () => finish(items));
  expect(data.selected?.id).toBe('login-2');
  await render(2, 'e-gh');
  expect(data.selected?.id).toBe('login-2');
  await render(3, 'login-1');
  expect(data.selected?.id).toBe('login-1');
  expect(consumeTarget).toHaveBeenCalledTimes(3);
  await act(async () => { void data.store.refresh(); });
  await render(3, 'login-1', true);
  await act(async () => finish(items));
  expect(data.shown).toEqual([]);
  expect(data.selected).toBeNull();
  expect(data.settings).toBeNull();
});

it('账号分组调整顺序后重开仍按手动顺序，置顶保持在前', async () => {
  await mount();
  try {
    const ids = () => rows().map(row => row.dataset.id);
    const before = ids();
    const handles = document.querySelectorAll<HTMLButtonElement>('.vh-group-order [data-sortable-handle]');
    const moveDown = (i: number) => act(async () => {
      handles[i].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    await moveDown(0);
    expect(ids()).toEqual(before);
    await moveDown(1);
    const next = [before[0], before[2], before[1], ...before.slice(3)];
    expect(ids()).toEqual(next);
    act(() => root?.unmount());
    await mount();
    expect(ids()).toEqual(next);
  } finally {
    localStorage.removeItem('vault-account.manual');
    localStorage.removeItem('vault-account.order');
  }
});
