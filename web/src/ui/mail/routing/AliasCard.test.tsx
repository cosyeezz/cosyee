// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MailAccount, MailRoutingAlias, MailRoutingDomain } from '@cosyee/shared';
import { AliasCard } from './AliasCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const copy = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../../../core/browser', () => ({ copyText: copy }));

const domain: MailRoutingDomain = {
  zoneId: 'z1', accountId: 'acc', name: 'example.me', enabled: true, status: 'ready', errors: [],
  defaultTo: 'lin.personal@gmail.com',
  destinations: [{ email: 'lin.personal@gmail.com', verified: true }, { email: 'lin.demo@outlook.com', verified: true }],
  aliases: [],
};
const alias: MailRoutingAlias = {
  id: 'r1', prefix: 'alice.chen', address: 'alice.chen@example.me', to: ['lin.personal@gmail.com'], enabled: true, tag: '购物',
};
const accounts = [
  { id: 'a1', label: '个人', email: 'Lin.Personal@gmail.com' },
  { id: 'a2', label: 'Outlook', email: 'lin.demo@outlook.com' },
] as MailAccount[];

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  document.body.innerHTML = '';
  copy.mockClear();
});

function render(props: Partial<Parameters<typeof AliasCard>[0]> = {}) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const data = {
    accounts,
    navigate: vi.fn(),
    pickAcct: vi.fn(),
    ...(props.data ?? {}),
  };
  act(() => root!.render(
    <AliasCard
      domain={props.domain ?? domain}
      alias={props.alias ?? alias}
      data={data}
      onUpdate={props.onUpdate ?? vi.fn(async () => alias)}
      onDelete={props.onDelete ?? vi.fn(async () => {})}
    />,
  ));
  return { data, host: host! };
}

const buttonByText = (el: ParentNode, text: string) =>
  [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes(text))!;

describe('AliasCard', () => {
  it('显示标题、地址、转发目标与标签', () => {
    const { host } = render();
    const card = host.querySelector('.cz-alias-card')!;
    expect(card.querySelector('.cz-alias-card__title')!.textContent).toBe('购物');
    expect(card.textContent).toContain('alice.chen@example.me');
    expect(card.textContent).toContain('转发至 lin.personal@gmail.com');
    expect(card.textContent).toContain('启用');
  });

  it('无标签时标题用前缀；停用时显示停用', () => {
    const { host } = render({ alias: { ...alias, tag: '', enabled: false } });
    const card = host.querySelector('.cz-alias-card')!;
    expect(card.querySelector('.cz-alias-card__title')!.textContent).toBe('alice.chen');
    expect(card.textContent).toContain('停用');
  });

  it('账号复制地址，转发至复制目的邮箱', async () => {
    const { host } = render();
    await act(async () => buttonByText(host, '账号').click());
    expect(copy).toHaveBeenCalledWith('alice.chen@example.me');
    await act(async () => buttonByText(host, '转发至').click());
    expect(copy).toHaveBeenCalledWith('lin.personal@gmail.com');
  });

  it('打开收件箱：匹配接收邮箱后跳转并选中账号', () => {
    const { host, data } = render();
    const btn = buttonByText(host, '打开收件箱');
    expect(btn.disabled).toBe(false);
    act(() => btn.click());
    expect(data.navigate).toHaveBeenCalledWith('inbox');
    expect(data.pickAcct).toHaveBeenCalledWith('a1');
  });

  it('接收邮箱未配置时置灰并提示', () => {
    const { host, data } = render({ alias: { ...alias, to: ['nobody@example.org'] } });
    const btn = buttonByText(host, '打开收件箱');
    expect(btn.disabled).toBe(true);
    expect(btn.title).toBe('接收邮箱尚未在 Cosyee 邮件中配置');
    act(() => btn.click());
    expect(data.navigate).not.toHaveBeenCalled();
  });

  it('域名异常时显示警示', () => {
    const { host } = render({ domain: { ...domain, status: 'misconfigured', errors: ['SPF 缺失'] } });
    expect(host.textContent).toContain('域名异常');
  });

  it('多个转发目标时编辑弹窗提示只保留所填目标', async () => {
    const multi = { ...alias, to: ['lin.personal@gmail.com', 'lin.demo@outlook.com'] };
    const { host } = render({ alias: multi });
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="别名操作"]')!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
    });
    const edit = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent === '编辑标签 / 转发目标')!;
    await act(async () => { edit.click(); });
    await act(async () => {});
    const dlg = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dlg.textContent).toContain('当前有多个转发目标');
    expect(dlg.textContent).toContain('只保留所填目标');
  });

  it('更多菜单可停用 / 启用 / 删除确认', async () => {
    const onUpdate = vi.fn(async () => ({ ...alias, enabled: false }));
    const onDelete = vi.fn(async () => {});
    const { host } = render({ onUpdate, onDelete });
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="别名操作"]')!;
    const openMenu = async () => {
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
      });
    };
    const item = (text: string) => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) => i.textContent === text);
    const pick = async (text: string) => {
      await openMenu();
      const el = item(text);
      expect(el, `菜单里没有「${text}」`).toBeTruthy();
      await act(async () => { el!.click(); });
      await act(async () => {});
    };
    await pick('停用');
    expect(onUpdate).toHaveBeenCalledWith({ enabled: false });
    // 删除走确认弹窗
    await pick('删除');
    const dlg = document.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(dlg?.textContent).toContain('alice.chen@example.me');
    const confirm = [...dlg!.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '删除')!;
    await act(async () => { confirm.click(); });
    await act(async () => {});
    expect(onDelete).toHaveBeenCalled();
  });
});
