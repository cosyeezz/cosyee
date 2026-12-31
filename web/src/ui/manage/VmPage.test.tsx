import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { VM_INSTANCES_ROUTE, type VmInstanceView } from '@cosyee/shared';
import { createMockManageClient } from '../../dev/manage/mock';
import { VmPage } from './VmPage';
import { vmServices } from './vmServices';

vi.mock('../evolve/topology/NetworkTopology', () => ({ NetworkTopology: ({ vmId }: { vmId: string }) => <div data-vm={vmId} /> }));
const instance: VmInstanceView = {
  id: 'a/b', name: '开发机', distro: 'Linux', status: { kind: 'wsl2', state: 'running' }, manuallyStopped: false,
  accounts: [{ type: 'codex', accountId: 'demo', name: '工作账号' }, { type: 'codex', accountId: 'unnamed-2', name: '' }], uses: [{ kind: 'session', id: 'task-7' }], directories: [],
};
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
async function mount() {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const calls: string[] = [];
  const actions: unknown[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push(url);
    if (url === VM_INSTANCES_ROUTE) {
      if (init?.body) actions.push(JSON.parse(String(init.body)));
      return Response.json([instance, { ...instance, id: 'b', name: '测试机', manuallyStopped: true, status: { kind: 'wsl2', state: 'stopped', version: '1' } }]);
    }
    return Response.json(url.includes('vm-policy') ? { resident: false, idleMinutes: 10, activeUses: 0 } : { state: 'missing' });
  });
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root!.render(<VmPage accounts={[]} env={{ vm: instance.status, nodes: [], subscriptions: [] }}
    client={createMockManageClient()} busyKeys={new Set()} runTask={(_key, task) => task()} />));
  return { calls, actions };
}
async function click(text: string) {
  const button = [...document.querySelectorAll<HTMLElement>('button, [role="menuitem"]')].find(b => b.textContent?.trim() === text);
  expect(button, text).toBeDefined();
  await act(async () => { button!.click(); await new Promise(resolve => setTimeout(resolve, 30)); });
}
it('切换机器时重建拓扑，CLI 和策略的读写不回落到默认机器', async () => {
  const { calls } = await mount();
  const service = vmServices(instance.id);
  await service.saveVmPolicy({ resident: true, idleMinutes: 10 });
  await service.vmCli('codex', 'POST');
  expect(calls).toContain('/api/vm-policy?vmId=a%2Fb');
  expect(calls).toContain('/api/vm-cli?vmId=a%2Fb&type=codex');
  await click('拓扑');
  const original = document.querySelector('[data-vm="a/b"]')!;
  expect(original).not.toBeNull();
  await click('概览');
  calls.length = 0;
  await click('测试机手动停止');
  expect(document.body.textContent).toContain('启动虚拟机后可查看版本和安装。');
  expect(calls.some(url => url.includes('vm-cli'))).toBe(false);
  expect(calls).toContain('/api/vm-policy?vmId=b');
  expect(calls.every(url => url.includes('?vmId=b'))).toBe(true);
  await click('拓扑');
  expect(original.isConnected).toBe(false);
  expect(document.querySelector('[data-vm="b"]')).not.toBeNull();
  expect(document.body.textContent).not.toContain('打开虚拟机内部');
});
it('强删只确认一次，列出任务、账号、凭据与不可恢复后果', async () => {
  const { actions } = await mount();
  await act(async () => { document.querySelector('[aria-label="更多操作"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  await click('删除');
  expect(actions).toEqual([]);
  const dialog = document.querySelector('[role="alertdialog"]')!;
  expect([...dialog.querySelectorAll('button')].map(b => b.textContent)).toEqual(expect.arrayContaining(['取消', '确认删除']));
  const confirmation = dialog.textContent;
  for (const text of ['会中断 1 个正在进行的任务。', '以下 2 个账号会一起删除：', '工作账号', 'unnamed-2', '虚拟机里的登录信息和文件无法恢复。']) expect(confirmation).toContain(text);
  expect(confirmation).not.toMatch(/task-7|demo/);
  await click('确认删除');
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
  expect(actions).toEqual([{ id: instance.id, action: 'delete', force: true, expected: { accounts: instance.accounts, uses: instance.uses } }]);
});
