// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MailRoutingDomain } from '@cosyee/shared';
import { AliasCreateDialog } from './AliasCreateDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const domain: MailRoutingDomain = {
  zoneId: 'z1', accountId: 'acc', name: 'example.me', enabled: true, status: 'ready', errors: [],
  defaultTo: 'lin.personal@gmail.com',
  destinations: [{ email: 'lin.personal@gmail.com', verified: true }, { email: 'pending@example.org', verified: false }],
  aliases: [{ id: 'r1', prefix: 'alice', address: 'alice@example.me', to: ['lin.personal@gmail.com'], enabled: true, tag: '' }],
};

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = host = null;
  document.body.innerHTML = '';
});

const type = (el: HTMLInputElement, v: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});

function render(onCreate = vi.fn(async () => ({}))) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const onClose = vi.fn();
  act(() => root!.render(<AliasCreateDialog domain={domain} onClose={onClose} onCreate={onCreate} />));
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
  const inputs = () => [...dialog().querySelectorAll<HTMLInputElement>('input')];
  const submit = () => [...dialog().querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === '创建')!;
  return { onClose, onCreate, dialog, inputs, submit };
}

describe('AliasCreateDialog', () => {
  it('默认转发至域名 defaultTo，实时预览前缀@域名', async () => {
    const { inputs, dialog } = render();
    // 第一个是前缀框，最后一个是转发至
    const all = inputs();
    expect(all[all.length - 1]!.value).toBe('lin.personal@gmail.com');
    await type(all[0]!, 'Bob');
    expect(dialog().querySelector('.cz-routing-preview__addr')!.textContent).toBe('bob@example.me');
    expect(dialog().textContent).toContain('@example.me');
  });

  it('前缀非法或为保留名时前端校验拦截', async () => {
    const { inputs, submit, onCreate, dialog } = render();
    await type(inputs()[0]!, 'admin');
    await act(async () => submit().click());
    expect(dialog().querySelector('[role="alert"]')!.textContent).toContain('保留');
    expect(onCreate).not.toHaveBeenCalled();

    await type(inputs()[0]!, '-bad');
    await act(async () => submit().click());
    expect(dialog().querySelector('[role="alert"]')!.textContent).toContain('前缀只能包含');
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('转发邮箱非法时拦截', async () => {
    const { inputs, submit, onCreate, dialog } = render();
    await type(inputs()[0]!, 'bob');
    await type(inputs().at(-1)!, 'not-an-email');
    await act(async () => submit().click());
    expect(dialog().querySelector('[role="alert"]')!.textContent).toContain('有效的转发邮箱');
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('合法提交创建并关闭；服务端错误内联展示', async () => {
    const onCreate = vi.fn(async () => { throw new Error('已向 x 发送验证邮件，请先完成验证后再创建'); });
    const { inputs, submit, onClose, dialog } = render(onCreate);
    await type(inputs()[0]!, 'Bob');
    await type(inputs()[1]!, '购物');
    await act(async () => submit().click());
    expect(onCreate).toHaveBeenCalledWith({ prefix: 'bob', to: 'lin.personal@gmail.com', tag: '购物' });
    expect(onClose).not.toHaveBeenCalled();
    expect(dialog().querySelector('[role="alert"]')!.textContent).toContain('请先完成验证');
  });

  it('创建成功关闭并清空', async () => {
    const onCreate = vi.fn(async () => ({ ok: true }));
    const { inputs, submit, onClose } = render(onCreate);
    await type(inputs()[0]!, 'bob');
    await act(async () => submit().click());
    expect(onCreate).toHaveBeenCalledWith({ prefix: 'bob', to: 'lin.personal@gmail.com' });
    expect(onClose).toHaveBeenCalled();
  });

  it('生成按钮填入可用的人名前缀且避开已有前缀', async () => {
    const { inputs, dialog } = render();
    const gen = [...dialog().querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('生成'))!;
    await act(async () => gen.click());
    const v = inputs()[0]!.value;
    expect(v).toMatch(/^[a-z]+(\.[a-z]+)?$/);
    expect(v).not.toBe('alice');
    expect(dialog().querySelector('.cz-routing-preview__addr')!.textContent).toBe(`${v}@example.me`);
  });
});
