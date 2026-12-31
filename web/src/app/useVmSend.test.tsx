import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { VmInstanceView } from '@cosyee/shared';
import { Composer, type ComposerHandle } from '../ui/composer/Composer';
import { listVms, vmAction } from '../ui/manage/vmApi';
import { useVmSend } from './useVmSend';

vi.mock('../ui/manage/vmApi', () => ({ listVms: vi.fn(), vmAction: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const send = vi.fn(), flash = vi.fn(), editor = createRef<ComposerHandle>();
let root: Root;
const vm = (id: string, type: string, manuallyStopped = true, accountId = 'same') => ({
  id, name: `机器${id}`, accounts: [{ type, accountId }], manuallyStopped,
} as VmInstanceView);
function View({ account }: { account?: string }) {
  const gate = useVmSend('session', 'codex', account, flash);
  return <><Composer ref={editor} prepareTask={gate.prepareTask} onSend={send} running={false} onInterrupt={() => {}}
    pick={async () => ({ items: [], supportsMixed: false })} supportsMixed={false} previewInfo={async () => { throw Error(); }}
    previewRawUrl={() => ''} slashCommands={[]} skills={[]} config={{ model: 'm', effort: 'medium' }} onConfigChange={() => {}} />
    {gate.dialog}</>;
}
async function submit(account: string | undefined = 'same') {
  vi.mocked(listVms).mockResolvedValue([vm('A', 'pi'), vm('B', 'codex', true, 'other'), vm('C', 'codex')]);
  root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(<View account={account} />));
  expect(listVms).not.toHaveBeenCalled();
  act(() => editor.current!.appendText('原任务'));
  await act(async () => { document.querySelector('.cz-composer__editor')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
}
const click = async (text: string) => act(async () => {
  Array.from(document.querySelectorAll('button')).find(b => b.textContent === text)!.click();
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.resetAllMocks();
});

it('只在用户确认后启动类型和账号均匹配的实例，等待启动成功再提交一次原文', async () => {
  await submit();
  expect(listVms).toHaveBeenCalledWith({ type: 'codex', accountId: 'same' });
  expect(document.body.textContent).toContain('虚拟机「机器C」已手动停止');
  expect(vmAction).not.toHaveBeenCalled();
  let finish!: () => void;
  vi.mocked(vmAction).mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
  await click('启动并继续');
  expect(vmAction).toHaveBeenCalledTimes(1);
  expect(vmAction).toHaveBeenCalledWith('C', 'start');
  expect(send).not.toHaveBeenCalled();
  await act(async () => finish());
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith('原任务', []);
});
it.each(['取消', '改绑', '失败', '切换账号'])('%s不代发、不重试，保留输入', async mode => {
  await submit();
  if (mode === '改绑') vi.mocked(listVms).mockResolvedValue([vm('D', 'codex')]);
  if (mode === '失败') vi.mocked(vmAction).mockRejectedValue(Error('启动失败'));
  if (mode === '切换账号') act(() => root.render(<View account="other" />));
  else await click(mode === '取消' ? '取消' : '启动并继续');
  expect(vmAction).toHaveBeenCalledTimes(mode === '失败' ? 1 : 0);
  if (mode === '失败') expect(flash).toHaveBeenCalledWith('启动失败');
  expect(send).not.toHaveBeenCalled();
  expect(document.querySelector('.cz-composer__editor')!.textContent).toBe('原任务');
});
it('本机发送不查询虚拟机', async () => {
  await submit('');
  expect(listVms).not.toHaveBeenCalled();
  expect(send).toHaveBeenCalledTimes(1);
});
it('休眠机由后端按需唤醒，不发启动请求', async () => {
  vi.mocked(listVms).mockResolvedValueOnce([vm('C', 'codex', false)]);
  await submit();
  expect(send).toHaveBeenCalledTimes(1);
  expect(vmAction).not.toHaveBeenCalled();
});
