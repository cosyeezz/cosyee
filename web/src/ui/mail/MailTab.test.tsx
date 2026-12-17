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
    subscribe: vi.fn<MailClient['subscribe']>(() => () => {}),
    sync: vi.fn<MailClient['sync']>(),
    retriage: vi.fn(async () => ({ ok: true })),
    list: vi.fn(async () => ({ items: [item], total: 1, errors: [], unread: {}, counts: { filtered: 17 }, archivedCount: 9 })),
    message: vi.fn<MailClient['message']>(async (id) => ({ ...item, id, from: null, html: '', text: '正文', to: [], cc: [], attachments: [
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
  const primary = () => ctx.registerActions.mock.calls.at(-1)![0].primary;
  const pushSync = () => act(async () => {
    client.subscribe.mock.calls.at(-1)![0]({ t: 'mail.synced', accountId: 'a', added: 0 });
  });
  return { client, render, primary, pushSync, item };
}

afterEach(() => {
  act(() => root.unmount());
  setVaultUnlockToken('');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('阅读区验证码', () => {
  const target = { messageId: 'a:1:1' };
  const codes = [{ value: 'TEST-CODE' }];
  const ai = { category: 'code' as const, codes, summary: '', facts: [], importance: 0 };
  const reader = () => host.querySelector('.cz-mail-reader');
  const tile = () => reader()?.querySelector('.cz-mail-code');

  it('推送只补当前详情的验证码，不自动打开或重复读取正文', async () => {
    const { client, render, pushSync, item } = setup();
    await render(1);
    await pushSync();
    expect(client.message).not.toHaveBeenCalled();
    await render(2, target);
    expect(tile()).toBeNull();
    const data = await client.list.mock.results[0].value;
    client.list.mockResolvedValue({ ...data, items: [{ ...item, localCodes: codes, ai }] });
    await pushSync();
    await pushSync();
    expect(tile()?.textContent).toContain('TEST-CODE');
    expect(reader()?.textContent).toContain('本地识别');
    expect(reader()?.textContent).toContain('正文');
    expect(reader()?.querySelector('[title^="下载 file"]')).toBeTruthy();
    expect(client.message).toHaveBeenCalledOnce();
    await render(3, { messageId: 'other' });
    await pushSync();
    expect(tile()).toBeNull();
    expect(client.message).toHaveBeenCalledTimes(2);
  });

  it('详情迟到仍能补码，上锁前的列表响应不能写入新会话', async () => {
    const { client, render, pushSync, item } = setup();
    const read = client.message.getMockImplementation()!;
    let finish!: () => void;
    client.message.mockImplementationOnce(id => new Promise(resolve => { finish = () => resolve(read(id)); }));
    await render(1, target);
    const data = await client.list.mock.results[0].value;
    const updated = { ...data, items: [{ ...item, ai }] };
    client.list.mockResolvedValueOnce(updated);
    await pushSync();
    await act(async () => finish());
    expect(tile()?.textContent).toContain('TEST-CODE');
    let late!: () => void;
    client.list.mockImplementationOnce(() => new Promise(resolve => { late = () => resolve(updated); }));
    await pushSync();
    await render(2, {}, true, 1);
    expect(host.innerHTML).toBe('');
    await render(3, target, false, 2);
    await act(async () => late());
    expect(reader()?.textContent).toContain('正文');
    expect(tile()).toBeNull();
  });

  it('切走再打开同一邮件后丢弃旧的重整响应', async () => {
    const { client, render, pushSync, item } = setup();
    const detail = await client.message.getMockImplementation()!(item.id);
    client.message.mockResolvedValueOnce({ ...detail, aiError: '失败' });
    await render(1, target);
    await act(async () => reader()!.querySelector<HTMLButtonElement>('.cz-mail-ai__fail button')!.click());
    let late!: () => void;
    client.message.mockImplementationOnce(() => new Promise(resolve => {
      late = () => resolve({ ...detail, ai: { ...ai, summary: '旧结果' } });
    }));
    await pushSync();
    await render(2, { messageId: 'other' });
    await render(3, target);
    await act(async () => late());
    expect(reader()?.textContent).not.toContain('旧结果');
    expect(tile()).toBeNull();
  });

  it('本地验证码不结束重新整理，详情结果返回后保留验证码和正文', async () => {
    const { client, render, pushSync, item } = setup();
    const detail = await client.message.getMockImplementation()!(item.id);
    client.message.mockResolvedValueOnce({ ...detail, aiError: '失败' });
    await render(1, target);
    const data = await client.list.mock.results[0].value;
    client.list.mockResolvedValue({ ...data, items: [{ ...item, ai, localCodes: codes }] });
    await act(async () => reader()!.querySelector<HTMLButtonElement>('.cz-mail-ai__fail button')!.click());
    await pushSync();
    expect(reader()?.textContent).toContain('正在重新整理');
    expect(tile()?.textContent).toContain('TEST-CODE');
    client.message.mockResolvedValueOnce({ ...detail, ai: { ...ai, codes: [], summary: '整理完成' } });
    await pushSync();
    expect(reader()?.textContent).toContain('整理完成');
    expect(reader()?.textContent).toContain('正文');
    expect(tile()?.textContent).toContain('TEST-CODE');
    await pushSync();
    expect(client.message).toHaveBeenCalledTimes(3);
  });
});

describe('手动收信', () => {
  it('聚合收信按当前筛选等待最新列表，推送不提前结束等待', async () => {
    const { client, render, primary } = setup();
    let complete!: () => void;
    client.sync.mockImplementation(() => new Promise(resolve => {
      complete = () => resolve({ ok: true, results: [
        { accountId: 'a', added: 1 }, { accountId: 'b', added: 0, error: '连接失败' },
      ] });
    }));
    await render(1);
    const push = () => client.subscribe.mock.calls.at(-1)![0]({ t: 'mail.synced', accountId: 'other', added: 0 });
    const start = primary();
    await act(async () => { void start(); void start(); push(); });
    expect(client.sync).toHaveBeenCalledOnce();
    expect(client.sync).toHaveBeenCalledWith(undefined, expect.any(AbortSignal));
    expect(primary()).toBeUndefined();
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="分类"] .cz-mail-nav-row:last-child button')!.click());
    const data = await client.list.mock.results[0].value;
    let late!: () => void;
    let latest!: () => void;
    client.list.mockImplementationOnce(() => new Promise(resolve => { late = () => resolve({ ...data, items: [] }); }))
      .mockImplementationOnce(() => new Promise(resolve => { latest = () => resolve(data); }));
    await act(async () => complete());
    expect(client.list).toHaveBeenLastCalledWith(expect.objectContaining({ category: 'filtered' }));
    await act(async () => push());
    expect(primary()).toBeUndefined();
    await act(async () => latest());
    expect(primary()).toBeTypeOf('function');
    await act(async () => late());
    expect(host.textContent).toContain('附件邮件');
    expect(host.textContent).toContain('部分收信失败（1/2）：连接失败');
    expect(client.list).toHaveBeenCalledTimes(5);
  });

  it('超时后允许重试，迟到的旧结果不影响下一轮', async () => {
    const { client, render, primary } = setup();
    await render(1);
    vi.useFakeTimers();
    try {
      let late!: () => void;
      client.sync.mockImplementationOnce(() => new Promise(resolve => {
        late = () => resolve({ ok: true, results: [{ accountId: 'a', added: 0 }] });
      }));
      await act(async () => { void primary()(); });
      await act(async () => { vi.advanceTimersByTime(30_000); });
      expect(client.sync.mock.calls[0][1]?.aborted).toBe(true);
      expect(host.textContent).toContain('收信超时');
      client.sync.mockRejectedValueOnce(new Error('服务不可用'));
      await act(async () => primary()());
      await act(async () => late());
      expect(host.textContent).toContain('收信失败：服务不可用');
      expect(client.list).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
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
