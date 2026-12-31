// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isRemoteHost, reqRemote } from '../../core/api';
import { UpstreamMerge } from './UpstreamMerge';

vi.mock('../../core/api', () => ({ isRemoteHost: vi.fn(), reqRemote: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const request = vi.mocked(reqRemote);
const file = 'demo/a & b.md';
const data = { revision: '1', base: 'old', user: 'mine', next: 'new', suggestion: { kind: 'merged', text: 'both' } };
const merged = vi.fn();
let host: HTMLElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.resetAllMocks();
});
const show = () => act(async () => { root.render(<UpstreamMerge files={[file]} onMerged={merged} />); });
const click = (label: string) => act(async () => {
  Array.from(host.querySelectorAll('button')).find(b => b.textContent === label)!.click();
});

it('只在展开时读取三方，核对后显式确认才自动提交，不传正文', async () => {
  request.mockResolvedValueOnce(data).mockResolvedValueOnce({ ok: true });
  await show();
  expect(request).not.toHaveBeenCalled();
  await click('比较并合并');
  expect(request).toHaveBeenCalledWith('GET', `/api/evolve/merge-preview?file=${encodeURIComponent(file)}`);
  expect(Array.from(host.querySelectorAll('pre'), el => el.textContent)).toEqual(['old', 'mine', 'new', 'both']);
  await click('核对写入结果');
  await click('返回比较');
  await click('核对写入结果');
  expect(request).toHaveBeenCalledTimes(1);
  await click('确认写入');
  expect(request).toHaveBeenLastCalledWith('POST', '/api/evolve/merge', { file, revision: '1', mode: 'auto' });
  expect(merged).toHaveBeenCalledTimes(1);
});

it('冲突手动稿在 409 和重读失败后保留，以新版本再次确认，不自动重试写入', async () => {
  request.mockResolvedValueOnce({ ...data, base: null, suggestion: { kind: 'pending', reason: 'no-base' } })
    .mockRejectedValueOnce({ status: 409 }).mockRejectedValueOnce(new Error('读取失败'))
    .mockResolvedValueOnce({ ...data, revision: '2', user: 'changed' }).mockResolvedValueOnce({ ok: true });
  await show();
  await click('比较并合并');
  const editor = () => host.querySelector('textarea')!;
  expect(editor().value).toBe('mine');
  const content = '手动稿\n';
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(editor(), content);
    editor().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click('核对写入结果');
  await click('确认写入');
  expect(editor().value).toBe(content);
  expect(host.textContent).not.toContain('核对写入结果');
  await click('重新读取');
  expect(host.textContent).toContain('changed');
  expect(editor().value).toBe(content);
  expect(request).toHaveBeenCalledTimes(4);
  expect(merged).not.toHaveBeenCalled();
  await click('核对写入结果');
  await click('确认写入');
  expect(request).toHaveBeenLastCalledWith('POST', '/api/evolve/merge', { file, revision: '2', mode: 'manual', content });
  expect(merged).toHaveBeenCalledOnce();
});

it('远程仅提示，不经桥读取本机文件', async () => {
  vi.mocked(isRemoteHost).mockReturnValue(true);
  await show();
  expect(host.querySelector('button')).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it('预览拒绝时不可写入', async () => {
  request.mockRejectedValueOnce(Object.assign(new Error('拒绝访问'), { status: 403 }));
  await show();
  await click('比较并合并');
  expect(host.textContent).toContain('拒绝访问');
  expect(host.textContent).not.toContain('核对写入结果');
});
