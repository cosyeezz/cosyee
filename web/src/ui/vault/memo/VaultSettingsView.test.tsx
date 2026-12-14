// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { DEFAULT_VAULT_SETTINGS } from '@cosyee/shared';
import { VaultSettingsView, type VaultSettingsViewProps } from './VaultSettingsView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../../context/useRouteModelSources', () => ({
  useRouteModelSources: () => ({
    accounts: [{ group: 'pi', id: 'pi-1', label: 'Pi' }],
    defaultAccounts: {},
  }),
}));

it('图片整理只列出 Pi，选中后仅保存图片路线', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const saveSettings = vi.fn(async () => DEFAULT_VAULT_SETTINGS);
  const client = { saveSettings, unlockStatus: async () => null } as unknown as VaultSettingsViewProps['client'];
  try {
    await act(async () => root.render(
      <VaultSettingsView gate={{ masterSet: false, unlocked: true, lockNow: vi.fn(), refresh: vi.fn() }} client={client} settings={DEFAULT_VAULT_SETTINGS} onSettings={vi.fn()} onBack={vi.fn()} onToast={vi.fn()} />,
    ));
    expect(host.querySelectorAll('[title="自动（Haiku，省额度）"]')).toHaveLength(2);
    const pick = host.querySelector<HTMLButtonElement>('[aria-label="图片整理账号类型：自动（Pi 默认账号）"]');
    await act(async () => pick!.click());
    const entries = document.querySelectorAll<HTMLElement>('[role^="menuitem"]');
    expect(entries).toHaveLength(2);
    expect(entries[0]?.textContent).toContain('自动（Pi 默认账号）');
    expect(entries[0]?.textContent).not.toContain('Haiku');
    await act(async () => entries[1]!.click());
    expect(saveSettings).toHaveBeenCalledWith({
      ai: { organize: { imageRoute: { backend: 'pi', group: 'pi', model: null, effort: null } } },
    });
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});
