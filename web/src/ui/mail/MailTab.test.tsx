// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../core/api';
import { setVaultUnlockToken } from '../../core/vault/unlockToken';
import type { HubTabContext } from '../vault/hub/VaultHub';
import type { MailClient } from './mailClient';
import { MailTab } from './MailTab';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const host = document.createElement('div');
function setup() {
  root = createRoot(host);
  const item = { id: 'a:1:1', accountId: 'a', subject: '附件邮件', seen: true, date: Date.now() };
  const client = {
    accounts: async () => [{ id: 'a', email: 'test@example.org' }],
    presets: async () => [],
    settings: async () => ({}),
    subscribe: () => () => {},
    list: vi.fn(async () => ({ items: [item], total: 1, errors: [], unread: {}, counts: { filtered: 17 }, archivedCount: 9 })),
    message: vi.fn(async (id: string) => ({ ...item, id, text: '正文', to: [], cc: [], attachments: [
      { index: 3, filename: 'image.png', contentType: 'image/png', size: 5 },
      { index: 7, filename: 'file.pdf', contentType: 'application/pdf', size: 8 },
    ] })),
    attachment: api.mailAttachment,
    digests: async () => [],
    digest: vi.fn(async (id: string) => {
      if (id === 'missing') throw new Error(id);
      return { id, title: '昨日整理', createdAt: Date.now(), entries: [] };
    }),
    batch: vi.fn(async () => ({ matched: 1 })),
  };
  const ctx = {
    panes: (list: ReactNode, detail: ReactNode) => <>{list}{detail}</>,
    consumeTarget: vi.fn(), closeDrawer: vi.fn(), registerActions: vi.fn(),
  };
  const render = (seq: number, target: { messageId?: string; digestId?: string } = {}, locked = false, generation = 0) =>
    act(async () => {
      root.render(<MailTab ctx={{ ...ctx, gate: { locked, generation }, target: { tab: 'mail', seq, ...target } } as unknown as HubTabContext}
        client={client as unknown as MailClient} />);
    });
  return { client, render };
}

afterEach(() => {
  act(() => root.unmount());
  setVaultUnlockToken('');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('保险箱邮件', () => {
  it('附件只用解锁头，切换和上锁释放 URL，丢弃迟到结果', async () => {
    const { render, client } = setup();
    setVaultUnlockToken('private-token');
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response('file'));
    vi.stubGlobal('fetch', fetch);
    const create = vi.fn(() => 'blob:test');
    const revoke = vi.fn();
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL = create;
      static revokeObjectURL = revoke;
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe('file.pdf');
      expect(this.href).toBe('blob:test');
    });
    await render(1, { messageId: 'a:1:1' });
    expect(host.querySelector('img')?.src).toBe('blob:test');
    await act(async () => host.querySelector<HTMLButtonElement>('[title^="下载 file"]')!.click());
    expect(click).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/mail/messages/a%3A1%3A1/attachments/3', '/api/mail/messages/a%3A1%3A1/attachments/7?download=1',
    ]);
    for (const [, init] of fetch.mock.calls) expect(init.headers).toMatchObject({ 'x-cosyee-vault-unlock': 'private-token' });
    await render(2, { messageId: 'other' });
    expect(revoke).toHaveBeenCalledTimes(2);
    await render(3, { messageId: 'other' });
    expect(client.message).toHaveBeenCalledTimes(3);
    expect(host.textContent).toContain('正文');
    await render(4, {}, true, 1);
    expect(host.innerHTML).toBe('');
    expect(revoke).toHaveBeenCalledTimes(4);
    let finish!: (response: Response) => void;
    fetch.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
    await render(5, { messageId: 'late' }, false, 1);
    await render(6, {}, false, 2);
    await act(async () => finish(new Response('late')));
    expect(create).toHaveBeenCalledTimes(4);
    expect(host.textContent).not.toContain('正文');
  });

  it('已过滤、归档数量和三类清理预览', async () => {
    const { client, render } = setup();
    await render(1);
    expect(host.textContent).toContain('归档9');
    const filtered = host.querySelector<HTMLButtonElement>('[aria-label="分类"] .cz-mail-nav-row:last-child button')!;
    expect(filtered.textContent).toBe('已过滤17');
    await act(async () => filtered.click());
    expect(client.list).toHaveBeenLastCalledWith(expect.objectContaining({ category: 'filtered' }));
    const clean = host.querySelectorAll<HTMLButtonElement>('[aria-label^="一键清理"]');
    expect(clean).toHaveLength(3);
    for (const [i, button] of Array.from(clean).entries()) {
      await act(async () => button.click());
      expect(client.batch).toHaveBeenLastCalledWith(expect.objectContaining({
        dryRun: true, filter: expect.objectContaining({ category: ['code', 'subscription', 'filtered'][i] }),
      }));
    }
  });

  it('整理深链按 seq 重新打开，失效条目显示错误', async () => {
    const { client, render } = setup();
    await render(1, { digestId: 'daily' });
    expect(host.textContent).toContain('昨日整理');
    await render(2, { digestId: 'daily' });
    expect(client.digest).toHaveBeenCalledTimes(2);
    await render(3, { digestId: 'missing' });
    expect(host.textContent).toContain('读取整理失败');
    expect(client.digest).toHaveBeenLastCalledWith('missing');
  });
});
