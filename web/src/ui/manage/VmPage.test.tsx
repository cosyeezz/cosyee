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
  accounts: [{ type: 'codex', accountId: 'demo', name: '工作账号' }], uses: [{ kind: 'session', id: 'task-7' }], directories: [],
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
  const button = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === text);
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
  calls.length = 0;
  await click('测试机手动停止');
  expect(document.querySelector('[data-vm="b"]')).not.toBeNull();
  expect(calls.some(url => url.includes('vm-cli'))).toBe(true);
  expect(calls.every(url => url.includes('?vmId=b'))).toBe(true);
  expect(document.body.textContent).not.toContain('打开虚拟机内部');
});
it('强删只确认一次，列出任务、账号、凭据与不可恢复后果', async () => {
  const { actions } = await mount();
  await click('删除');
  expect(actions).toEqual([]);
  const confirmation = document.querySelector('[role="alertdialog"]')?.textContent;
  for (const text of ['task-7', '工作账号', 'demo', '隔离凭据', '无法恢复']) expect(confirmation).toContain(text);
  await click('强制删除');
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
  expect(actions).toEqual([{ id: instance.id, action: 'delete', force: true, expected: { accounts: instance.accounts, uses: instance.uses } }]);
});
