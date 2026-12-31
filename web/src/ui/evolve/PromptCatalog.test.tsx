// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isRemoteHost, reqRemote } from '../../core/api';
import { PromptCatalog } from './PromptCatalog';
import { PromptTab } from './PromptTab';

vi.mock('../../core/api', () => ({
  isRemoteHost: vi.fn(), reqRemote: vi.fn(),
  api: {
    evolveIssues: async () => ({ issues: [] }), evolveChanges: async () => ({ changes: [] }),
    evolvePromptMain: async () => ({ view: 'main', segments: [], tools: [
      { name: 'Search', description: '查找文件', target: 'delegate:tools', parameters: [
        { name: 'query', description: '检索内容', required: true },
        { name: 'scope', description: '检索范围', required: false },
      ] },
      { name: 'List', description: '列出文件' },
    ] }),
  },
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const request = vi.mocked(reqRemote);
const entry = { key: 'hint', at: 'tool.result', audience: 'main', event: 'after-search', text: '{{tool:Search}}', editable: false, order: 20 };
const units = [
  { id: 'delegate', version: 3, entries: [entry, { ...entry, key: 'base', at: 'system', mode: 'ultra', order: 10, text: '<strong>模板</strong>' }] },
  { id: 'memory', version: 1, entries: [{ ...entry, at: 'system' }] },
];
let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.resetAllMocks();
});
const mount = () => act(() => root.render(<PromptCatalog />));
const click = async (text: string) => act(async () => {
  Array.from(host.querySelectorAll('button')).find((button) => button.textContent?.includes(text))!.click();
});
function search(value: string) {
  const input = host.querySelector('input')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('仅首次展开读取，按顺序显示只读出厂模板与触发信息', async () => {
  request.mockResolvedValue({ units });
  mount();
  expect(request).not.toHaveBeenCalled();
  await click('能力目录');
  expect(request).toHaveBeenCalledWith('GET', '/api/evolve/prompt-catalog');
  expect(host.querySelector('pre')).toBeNull();
  await click('delegate');
  expect(Array.from(host.querySelectorAll('pre'), (el) => el.textContent)).toEqual(['<strong>模板</strong>', entry.text]);
  expect(host.querySelector('strong, textarea, [contenteditable]')).toBeNull();
  for (const value of ['只读', '不代表当前会话实际发送', 'v3', '顺序 20', '受众：主会话 · main', '仅 Ultra', '触发条件：after-search', '出口：tool.result']) {
    expect(host.textContent).toContain(value);
  }
  await click('能力目录');
  await click('能力目录');
  expect(request).toHaveBeenCalledTimes(1);
});

it('按能力或出口查找，出口匹配时仅显示对应模板', async () => {
  request.mockResolvedValue({ units });
  mount();
  await click('能力目录');
  search(' DELEGATE ');
  expect(host.textContent).not.toContain('memory');
  await click('delegate');
  search('RESULT');
  expect(host.querySelectorAll('pre')).toHaveLength(1);
  expect(host.textContent).toContain(entry.text);
  search('系统段');
  expect(host.textContent).toContain('memory');
  expect(host.textContent).not.toContain(entry.text);
  search('none');
  expect(host.textContent).toContain('没有匹配');
  search('');
  expect(host.textContent).toContain('memory');
  expect(request).toHaveBeenCalledTimes(1);
});

it('请求失败和异常数据可重试，空目录单独提示', async () => {
  request.mockRejectedValueOnce(new Error('未连接')).mockResolvedValueOnce({ units: [{}] }).mockResolvedValueOnce({ units: [] });
  mount();
  await click('能力目录');
  expect(host.textContent).toContain('未连接');
  await click('重试');
  expect(host.textContent).toContain('目录格式不对');
  await click('重试');
  expect(host.textContent).toContain('暂无能力定义');
});

it('主会话工具的声明参数与可编辑正文分离，仅标注静态必填', async () => {
  request.mockResolvedValue({ global: 'standard', override: null, effective: 'standard' });
  await act(async () => { root.render(<PromptTab section="main" summary={null} rev={0} kick={0}
    onNotice={vi.fn()} onJump={vi.fn()} onStart={vi.fn()} onSection={vi.fn()} />); });
  expect(host.querySelector('.cz-catalog')).not.toBeNull();
  const tool = host.querySelector('[data-key="tool:Search"]')!;
  act(() => tool.querySelector('button')!.click());
  expect(tool.querySelector('pre')?.textContent).toBe('查找文件');
  expect(tool.textContent).toContain('静态 Schema');
  expect(tool.textContent).toContain('特定条件下必填');
  expect(Array.from(tool.querySelectorAll('dt'), (el) => el.textContent)).toEqual(['query · 必填', 'scope']);
  expect(Array.from(tool.querySelectorAll('dd'), (el) => el.textContent)).toEqual(['检索内容', '检索范围']);
  const list = host.querySelector('[data-key="tool:List"]')!;
  act(() => list.querySelector('button')!.click());
  expect(list.querySelector('dl')).toBeNull();
});

it('远端不渲染也不请求', () => {
  vi.mocked(isRemoteHost).mockReturnValue(true);
  mount();
  expect(host.childElementCount).toBe(0);
  expect(request).not.toHaveBeenCalled();
});
