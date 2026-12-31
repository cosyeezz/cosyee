// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LINES_ROUTES } from '@cosyee/shared';
import { createMockManageClient } from '../../dev/manage/mock';
import { linesMock } from '../../dev/manage/linesMock';
import { ManageDialog } from './ManageDialog';
import { NodeIcon } from './NodeIcon';

let host: HTMLElement;
let root: Root;
const calls: { path: string; body: any }[] = [];
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  calls.length = 0;
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
async function mount(scene = '') {
  const reply = linesMock(scene);
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    calls.push({ path, body: JSON.parse(String(init?.body ?? '{}')) });
    return reply(path, init);
  });
  await act(async () => root.render(<ManageDialog initialTab="nodes" client={createMockManageClient('default')} onClose={() => {}} />));
}
const click = (text: string) => act(async () => {
  [...document.querySelectorAll<HTMLElement>('button,[role="menuitem"]')].find(el => el.textContent?.trim() === text || el.getAttribute('aria-label') === text)!.click();
});

it('添加同时预览分享链接和订阅，应用带相同版本和令牌', async () => {
  await mount();
  await click('添加节点');
  const box = document.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'ss://demo\nhttps://example.test/sub');
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('添加');
  const [preview, apply] = calls.slice(-2);
  expect(preview.path).toBe(LINES_ROUTES.preview);
  expect(preview.body).toMatchObject({ version: 1, changes: [{ op: 'node.add' }, { op: 'subscription.add' }] });
  expect(apply).toEqual({ path: LINES_ROUTES.apply, body: { ...preview.body, token: 'preview' } });
  expect(document.querySelector('[title="KR"]')).toBeTruthy();
});

it('版本冲突不自动重试，以新版本重新预览', async () => {
  await mount('conflict');
  await click('更新订阅');
  expect(document.body.textContent).toContain('已刷新');
  expect(calls.at(-1)?.path).toBe(LINES_ROUTES.preview);
  await click('更新订阅');
  expect(calls.at(-1)?.body.version).toBe(2);
});

it('显示到期和失效状态，在用线路先列账号再强制删除', async () => {
  await mount();
  expect(document.querySelector('time.is-soon')?.getAttribute('title')).toBeTruthy();
  expect(document.body.textContent).toContain('订阅里已没有');
  await act(async () => { document.querySelector('.cz-lines-row button')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  await click('删除');
  expect(document.body.textContent).toContain('工作账号 · 开发环境');
  expect(calls.at(-1)?.path).toBe(LINES_ROUTES.view);
  await click('确认删除');
  expect(calls.at(-1)?.body.changes).toEqual([{ op: 'node.remove', id: '1', force: true }]);
});

it('名称识别取 region，实测国家优先，未知地区用地球', async () => {
  const node = { id: '1', name: 'DE', protocol: 'ss', source: 'manual', state: 'ok', region: 'DE' } as const;
  await act(async () => root.render(<NodeIcon node={node} />));
  expect(host.querySelector('[title="DE"]')).toBeTruthy();
  await act(async () => root.render(<NodeIcon node={{ ...node, exit: { ip: '', country: 'TW', checkedAt: 1 } }} />));
  expect(host.querySelector('[title="TW"]')).toBeTruthy();
  await act(async () => root.render(<NodeIcon node={{ ...node, region: 'ZZ' }} />));
  expect(host.querySelector('.ntc-flag--globe')).toBeTruthy();
});
