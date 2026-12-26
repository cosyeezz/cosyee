// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AccountLogin, KiroLoginStatus } from '@cosyee/shared';
import { api, ApiError } from '../../core/api';
import { MANAGE_OPEN_EVENT, type ManageTarget } from '../manage/open';
import { AgyAccountDialog } from './AgyAccountDialog';
import { KiroAccountDialog } from './KiroAccountDialog';



(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NEED = '账号已添加，请先到「虚拟机与网络」给它选择网络，再重新登录';
const failed: AccountLogin = { loginId: 'l1', status: 'failed', url: null, accountId: 'new1', error: NEED };
const kiroVm: KiroLoginStatus = { login: null, enabled: true, installed: true, job: null, imports: { kiroIde: false, kiroCli: false }, vm: true };

let root: Root;
let host: HTMLElement;
let opened: ManageTarget[];
const onOpen = (e: Event) => { opened.push((e as CustomEvent<ManageTarget>).detail); };
const flush = async () => { for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); }); };
const show = async (el: ReactElement) => { act(() => root.render(el)); await flush(); };
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const button = (text: string) => [...dialog().querySelectorAll('button')].find(b => b.textContent?.trim() === text);
const click = async (text: string) => {
  const target = button(text);
  expect(target, `按钮「${text}」`).toBeTruthy();
  act(() => target!.click());
  await flush();
};

beforeEach(() => {
  opened = [];
  window.addEventListener(MANAGE_OPEN_EVENT, onOpen);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  window.removeEventListener(MANAGE_OPEN_EVENT, onOpen);
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('添加虚拟机账号', () => {
  const cases = [
    {
      name: 'Agy', type: 'agy',
      spy: () => vi.spyOn(api, 'startAgyLogin'),
      el: (onDone: (id: string | null) => void) => <AgyAccountDialog place="vm" onClose={() => {}} onDone={onDone} onSwitch={() => {}} />,
      begin: () => click('添加账号'),
      again: async () => {},
    },
    {
      name: 'Kiro', type: 'kirocli',
      spy: () => {
        vi.spyOn(api, 'kiroLoginStatus').mockResolvedValue(kiroVm);
        return vi.spyOn(api, 'kiroLogin');
      },
      el: (onDone: (id: string | null) => void) => <KiroAccountDialog place="vm" onClose={() => {}} onDone={onDone} />,
      begin: () => click('添加账号'),
      // Kiro 先回到登录方式选择，再提交
      again: () => click('获取登录链接'),
    },
  ];

  for (const c of cases) {
    it(`${c.name} 先登记账号，再提示选网络；重新登录用同一个账号，不再新建`, async () => {
      const start = c.spy().mockResolvedValueOnce(failed).mockRejectedValueOnce(new ApiError(NEED, 409, {}));
      const onDone = vi.fn();
      await show(c.el(onDone));
      await c.begin();
      expect(onDone).toHaveBeenCalledWith('new1');
      expect(dialog().textContent).toContain('账号已添加，还没有登录');
      await click('重新登录');
      await c.again();
      expect(start).toHaveBeenCalledTimes(2);
      expect(start.mock.calls[0]![0]).toMatchObject({ place: 'vm' });
      expect(start.mock.calls[0]![0]).not.toHaveProperty('accountId');
      expect(start.mock.calls[1]![0]).toMatchObject({ accountId: 'new1' });
      expect(dialog().textContent).toContain('先给它选一个节点或直连');
    });

    it(`${c.name} 点「去选择网络」会关掉登录框，并定位到这个账号`, async () => {
      c.spy().mockResolvedValue(failed);
      await show(c.el(() => {}));
      await c.begin();
      await click('去选择网络');
      await act(async () => { await new Promise(r => setTimeout(r, 400)); });
      expect(opened).toEqual([{ initialTab: 'accounts', initialKind: c.type === 'kirocli' ? 'kiro' : c.type, initialAccount: 'new1' }]);
    });
  }
});
