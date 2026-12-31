// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { api } from '../../core/api';
import { mockLedgerSummary } from '../../dev/ledger-summary-mock';
import { UsagePage } from './UsagePage';

it('页头承载时间范围，预选账号随目标切换且不创建第二层弹窗', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(api, 'ledgerSummary').mockImplementation(async range => mockLedgerSummary(range, Date.now()));
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const current = () => host.querySelector('[role="treeitem"][aria-selected="true"]')?.textContent;
  try {
    await act(async () => root.render(<UsagePage target={{ backend: 'codebuddy', account: 'cb-sky' }} />));
    expect(current()).toContain('Sky');
    expect(host.querySelector('.cz-mc-head [aria-label="统计范围"]')).toBeTruthy();
    expect(host.querySelector('[role="dialog"], .cz-uov__head, [aria-label="关闭"]')).toBeNull();
    await act(async () => root.render(<UsagePage target={{ backend: 'codex', account: 'codex-pro' }} />));
    expect(current()).toContain('主力 Pro');
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
