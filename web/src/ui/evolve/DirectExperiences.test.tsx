// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DirectExperiences } from './DirectExperiences';
import { directRequest, experienceRequest, type ExperienceRequest } from '../../core/direct';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('个人经验区分待复核，按 id 停启与删除，清空需要确认', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const item = { id: 'x', peer: '100.64.0.1', title: '探测', manual: true, enabled: true, updatedAt: 1, successes: 1, failures: 0 };
  const request = vi.fn<ExperienceRequest>(async action => ({ items: action === 'clear' ? [] : [{ ...item, enabled: action !== 'disable' }] }));
  const click = (text: string) => act(async () => Array.from(host.querySelectorAll('button')).find(b => b.textContent === text)!.click());
  try {
    await act(async () => root.render(<DirectExperiences kick={0} request={request} />));
    expect(host.textContent).toContain('待复核 · 仅供参考');
    await click('停用');
    expect(request).toHaveBeenLastCalledWith('disable', 'x');
    await click('启用');
    expect(request).toHaveBeenLastCalledWith('enable', 'x');
    await click('删除');
    await click('取消');
    expect(request).toHaveBeenCalledTimes(3);
    await click('删除');
    await click('确认删除');
    expect(request).toHaveBeenLastCalledWith('delete', 'x');
    await click('清空');
    expect(request).toHaveBeenCalledTimes(4);
    await click('确认清空');
    expect(request).toHaveBeenLastCalledWith('clear', undefined);
    expect(host.textContent).toContain('暂无经验');
  } finally { act(() => root.unmount()); }
});

it('远程页面仅允许通过本机桥查询单一 peer 和操作经验，桥拒绝时不回退页面服务', async () => {
  const peer = '100.64.0.2';
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  vi.stubGlobal('location', new URL(`http://${peer}:7878/`));
  try {
    await expect(directRequest(peer, 'start')).rejects.toThrow('本机');
    const request = vi.fn().mockResolvedValue({ status: 200, body: '{"job":null}' });
    window.__cosyeeLocalRemote = { request };
    await directRequest(peer);
    await directRequest(peer, 'cancel', 'task');
    await experienceRequest('disable', 'rule');
    expect(request.mock.calls).toEqual([
      ['GET', `/api/tailnet/direct?peer=${peer}`, undefined],
      ['POST', '/api/tailnet/direct', JSON.stringify({ peer, action: 'cancel', id: 'task' })],
      ['POST', '/api/tailnet/direct/experience', JSON.stringify({ action: 'disable', id: 'rule' })],
    ]);
    request.mockRejectedValueOnce(new Error('unsupported'));
    await expect(directRequest(peer)).rejects.toThrow('切回本机');
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    delete window.__cosyeeLocalRemote;
    vi.unstubAllGlobals();
  }
});

it('预览不请求真实任务或个人经验', async () => {
  history.replaceState(null, '', '?dev=server-menu');
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  try {
    await expect(directRequest('100.64.0.1', 'start')).rejects.toThrow('本机');
    await expect(experienceRequest('clear')).rejects.toThrow('本机');
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
    history.replaceState(null, '', '/');
  }
});
