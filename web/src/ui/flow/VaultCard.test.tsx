// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { VaultCard } from '@cosyee/shared';
import { VaultCardView } from './VaultCard';
import { makeVaultMemoMock } from '../../dev/vaultMemoMock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const card: VaultCard = {
  id: 'c1', kind: 'secret', itemId: 'i1', title: 'Cloudflare', tags: [], types: ['login'],
  keys: ['login.password'], action: 'updated', state: 'pending', at: 1,
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  document.body.innerHTML = '';
  root = null;
});

function setInput(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

describe('VaultCardView secret', () => {
  it('锁定时先弹解锁框，解锁后重试提交，值只交给 replySecret', async () => {
    const mock = makeVaultMemoMock('locked');
    const reply = vi.spyOn(mock, 'replySecret');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<VaultCardView card={card} client={mock} sessionId="s1" onOpen={() => {}} />));

    const input = host.querySelector('input[type=password]') as HTMLInputElement;
    act(() => setInput(input, 'p@ss'));
    act(() => (host!.querySelector('form') as HTMLFormElement).requestSubmit());
    await flush();
    expect(reply).toHaveBeenCalledTimes(1);

    const dialogInput = document.querySelector('[role=dialog] input[type=password]') as HTMLInputElement;
    expect(dialogInput).toBeTruthy();
    act(() => setInput(dialogInput, '1234'));
    act(() => dialogInput.closest('form')?.requestSubmit() ?? dialogInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    await flush();
    await flush();
    expect(reply).toHaveBeenCalledTimes(2);
    expect(reply).toHaveBeenLastCalledWith('s1', 'c1', { 'login.password': 'p@ss' });
    expect(document.querySelector('[role=dialog]')).toBeNull();
  });

  it('不填了：提交 null', async () => {
    const mock = makeVaultMemoMock('ready');
    const reply = vi.spyOn(mock, 'replySecret');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => root!.render(<VaultCardView card={card} client={mock} sessionId="s1" onOpen={() => {}} />));
    const cancel = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('不填了'))!;
    act(() => cancel.click());
    await flush();
    expect(reply).toHaveBeenCalledWith('s1', 'c1', null);
  });
});
